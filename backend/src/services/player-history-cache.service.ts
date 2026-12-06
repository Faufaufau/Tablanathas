import { pool, query, withFreshPool } from "../db.js";
import type { QueryResultRow } from "pg";
import { buildPlayerHistoriesForTurn } from "../repositories/dashboard.repository.js";
import { canProcessWorkerHistoryQueue, setWorkerHistoryQueuePending } from "../worker-context.js";

// À incrémenter si la forme ou les formules des points historiques changent,
// indépendamment des révisions de données suivies par PostgreSQL.
const HISTORY_CALCULATION_VERSION = "player-history-v2";
const HISTORY_QUEUE_LOCK_KEY = "tablanathas-player-history-cache-worker-v1";
const MAX_ATTEMPTS = 5;
const CACHE_INSERT_CHUNK_SIZE = 100;
const MAX_TURNS_PER_RUN = 12;
const LOCAL_HISTORY_WORKER_WINDOW_MS = 18_000;
const LOCAL_HISTORY_WORKER_ERROR_RETRY_MS = 15_000;
const LOCAL_HISTORY_WORKER_YIELD_MS = 250;

// En Node (backend npm run dev / backend start), il n'existe pas de Cron
// Cloudflare pour reprendre une file qui dépasse une fenêtre d'exécution.
// Ce consommateur à la demande enchaîne donc les fenêtres tant qu'il reste
// du travail, puis s'endort complètement. Il ne fait aucun polling DB à vide.
let localHistoryWorkerPromise: Promise<void> | null = null;
let localHistoryWorkerTimer: ReturnType<typeof setTimeout> | null = null;
let localHistoryWorkerWakeAt: number | null = null;

function scheduleLocalHistoryWorker(delayMs = 0): void {
  if (process.env.WORKER_RUNTIME === "cloudflare") return;

  const requestedWakeAt = Date.now() + Math.max(0, delayMs);
  if (localHistoryWorkerPromise) {
    // Une demande interactive arrivée pendant un lot peut avancer le réveil
    // prévu, sans lancer un deuxième consommateur concurrent.
    localHistoryWorkerWakeAt = localHistoryWorkerWakeAt === null
      ? requestedWakeAt
      : Math.min(localHistoryWorkerWakeAt, requestedWakeAt);
    return;
  }

  if (localHistoryWorkerTimer && localHistoryWorkerWakeAt !== null
      && localHistoryWorkerWakeAt <= requestedWakeAt) {
    return;
  }
  if (localHistoryWorkerTimer) clearTimeout(localHistoryWorkerTimer);

  localHistoryWorkerWakeAt = requestedWakeAt;
  localHistoryWorkerTimer = setTimeout(() => {
    localHistoryWorkerTimer = null;
    localHistoryWorkerWakeAt = null;
    startLocalHistoryWorker();
  }, Math.max(0, requestedWakeAt - Date.now()));
  // Le serveur HTTP maintient déjà le processus ouvert. Un timer de reprise
  // ne doit pas empêcher un arrêt propre si le serveur est fermé.
  (localHistoryWorkerTimer as unknown as { unref?: () => void }).unref?.();
}

function startLocalHistoryWorker(): void {
  if (process.env.WORKER_RUNTIME === "cloudflare") return;
  if (localHistoryWorkerPromise) {
    // Un nouveau job peut arriver juste après que le lot courant a vérifié
    // une file vide. Demander un dernier passage évite de perdre ce réveil.
    localHistoryWorkerWakeAt = localHistoryWorkerWakeAt === null
      ? Date.now()
      : Math.min(localHistoryWorkerWakeAt, Date.now());
    return;
  }
  if (localHistoryWorkerTimer) {
    clearTimeout(localHistoryWorkerTimer);
    localHistoryWorkerTimer = null;
  }
  localHistoryWorkerWakeAt = null;

  console.info("[Historique] Consommateur local réveillé.");
  const task = withFreshPool(async () => {
    const startedAt = Date.now();
    let hasPending = true;
    let nextWakeAt: number | null = null;
    let lockBusy = false;

    while (hasPending && Date.now() - startedAt < LOCAL_HISTORY_WORKER_WINDOW_MS) {
      if (!(await canProcessWorkerHistoryQueue())) {
        scheduleLocalHistoryWorker(5_000);
        return;
      }

      const remainingMs = LOCAL_HISTORY_WORKER_WINDOW_MS - (Date.now() - startedAt);
      if (remainingMs < 1_000) break;

      const result = await processPlayerHistoryCacheQueue({
        maxJobs: MAX_TURNS_PER_RUN,
        maxDurationMs: Math.min(16_000, remainingMs),
      });
      hasPending = result.hasPending;
      nextWakeAt = result.nextWakeAt;
      lockBusy = result.lockBusy;
      if (result.processed === 0) break;
    }

    if (hasPending) {
      const delayMs = lockBusy
        ? (nextWakeAt === null ? 5_000 : Math.max(1_000, nextWakeAt - Date.now()))
        : (nextWakeAt === null
          ? LOCAL_HISTORY_WORKER_YIELD_MS
          : Math.max(LOCAL_HISTORY_WORKER_YIELD_MS, nextWakeAt - Date.now()));
      console.info(`[Historique] File locale non vide ; prochaine reprise dans ${Math.ceil(delayMs / 1000)} s.`);
      scheduleLocalHistoryWorker(delayMs);
    } else {
      console.info("[Historique] File locale vide ; consommateur en veille.");
    }
  });

  localHistoryWorkerPromise = task
    .catch((error) => {
      console.error("[Historique] Le consommateur local a échoué ; nouvelle tentative programmée.", error);
      scheduleLocalHistoryWorker(LOCAL_HISTORY_WORKER_ERROR_RETRY_MS);
    })
    .finally(() => {
      localHistoryWorkerPromise = null;
      // Une demande arrivée pendant la fermeture du lot a pu demander un
      // réveil plus proche que le prochain délai prévu.
      if (localHistoryWorkerWakeAt !== null && localHistoryWorkerTimer === null) {
        scheduleLocalHistoryWorker(Math.max(0, localHistoryWorkerWakeAt - Date.now()));
      }
    });
}

export type HistoryCachePriority = "interactive" | "prefetch";

type HistoryScenarioContext = {
  user_id: string;
  scenario_id: string;
  game_id: string;
  revision: string;
  latest_game_turn: number | null;
  dirty_from_game_turn: number | null;
  dirty_revision: number;
};

type HistoryQueueJob = {
  user_id: string;
  scenario_id: string;
  game_id: string;
  revision: string;
  priority: number;
  attempt_count: number;
  last_processed_game_turn: number | null;
  purge_from_game_turn: number | null;
  purge_all_cache: boolean;
  target_dirty_revision: number;
};

export type CachedHistoryResult =
  | { status: "ready"; points: Record<string, unknown>[] }
  | { status: "pending"; retry_after_ms: number; should_schedule: boolean }
  | { status: "failed"; message: string; attempts: number };

export type HistoryQueueScheduleResult = { pending: boolean; nextWakeAt: number | null };

async function getScenarioContext(
  userId: string,
  requestedScenarioId?: string,
  queryExecutor: typeof query = query,
): Promise<HistoryScenarioContext> {
  const rows = await queryExecutor<HistoryScenarioContext>(
    `WITH selected_game AS MATERIALIZED (
       SELECT COALESCE(
         (SELECT game_id FROM public.anathas_game_state WHERE singleton = true),
         (SELECT game_id FROM public.games ORDER BY game_id LIMIT 1)
       ) AS game_id
     )
     SELECT s.user_id::text,
            s.scenario_id::text,
            s.game_id::text,
            concat_ws(':',
              $3::text,
              COALESCE(game_revision.revision, 1)::text,
              COALESCE(scenario_revision.revision, 1)::text
            ) AS revision,
            game_revision.latest_completed_game_turn AS latest_game_turn,
            game_revision.dirty_from_game_turn,
            COALESCE(game_revision.dirty_revision, 0)::double precision AS dirty_revision
     FROM public.user_scenarios s
     CROSS JOIN selected_game
     LEFT JOIN public.player_history_game_revisions game_revision
       ON game_revision.game_id = s.game_id
     LEFT JOIN public.user_player_history_revisions scenario_revision
       ON scenario_revision.scenario_id = s.scenario_id
     WHERE s.user_id = $1
       AND (($2::bigint IS NULL AND s.game_id = selected_game.game_id)
         OR ($2::bigint IS NOT NULL AND s.scenario_id = $2::bigint))
     ORDER BY s.is_default DESC, s.scenario_name
     LIMIT 1`,
    [userId, requestedScenarioId ?? null, HISTORY_CALCULATION_VERSION],
  );
  const context = rows[0];
  if (!context) {
    throw Object.assign(new Error("Scénario introuvable pour cet utilisateur."), {
      statusCode: requestedScenarioId ? 403 : 404,
    });
  }
  return context;
}

async function enqueueScenarioJob(
  context: HistoryScenarioContext,
  priority: number,
  forceRetry = false,
): Promise<{ shouldSchedule: boolean; hasPending: boolean }> {
  const existingRows = await query<{
    revision: string;
    status: string;
    priority: number;
    available_at: Date | string;
    last_processed_game_turn: number | null;
    purge_from_game_turn: number | null;
    purge_all_cache: boolean;
    target_dirty_revision: number;
  }>(
    `SELECT revision, status, priority, available_at,
            last_processed_game_turn, purge_from_game_turn, purge_all_cache, target_dirty_revision
     FROM public.user_player_history_jobs
     WHERE user_id = $1 AND scenario_id = $2
     LIMIT 1`,
    [context.user_id, context.scenario_id],
  );
  const existing = existingRows[0];
  const revisionChanged = Boolean(existing && existing.revision !== context.revision);
  const failedRetryDue = existing?.status === "failed" && forceRetry;
  const dirtyChanged = Boolean(existing)
    && !revisionChanged
    && context.dirty_revision > Number(existing.target_dirty_revision ?? 0);
  const cursor = revisionChanged ? null : existing?.last_processed_game_turn ?? null;
  const behindLatest = context.latest_game_turn !== null
    && (cursor === null || cursor < context.latest_game_turn);
  const needsAppend = existing?.status === "completed" && behindLatest;
  const shouldSchedule = !existing
    || revisionChanged
    || dirtyChanged
    || failedRetryDue
    || ((existing.status === "pending" || existing.status === "processing")
      && priority < Number(existing.priority))
    || needsAppend;
  const hasPending = !existing
    || revisionChanged
    || dirtyChanged
    || existing.status === "pending"
    || existing.status === "processing"
    || failedRetryDue
    || needsAppend;

  // Ne pas faire d'UPSERT sur un cache déjà valide ou une tâche déjà en cours
  // à la même priorité : on évite une écriture Neon à chaque ouverture de page.
  if (!shouldSchedule) {
    return { shouldSchedule: false, hasPending };
  }

  const priorityPromotion = Boolean(existing)
    && (existing!.status === "pending" || existing!.status === "processing")
    && priority < Number(existing!.priority);
  const needsRequeueWork = !existing || revisionChanged || dirtyChanged || failedRetryDue || needsAppend;
  if (priorityPromotion && !needsRequeueWork) {
    await query(
      `UPDATE public.user_player_history_jobs
       SET priority = LEAST(priority, $3), status = 'pending',
           available_at = now(), locked_at = NULL, created_at = now(), updated_at = now()
       WHERE user_id = $1 AND scenario_id = $2 AND revision = $4
         AND status IN ('pending', 'processing')`,
      [context.user_id, context.scenario_id, priority, context.revision],
    );
    return { shouldSchedule: true, hasPending: true };
  }

  let nextCursor = cursor;
  let purgeFrom: number | null = revisionChanged ? null : existing?.purge_from_game_turn ?? null;
  let purgeAllCache = !existing || revisionChanged || Boolean(existing.purge_all_cache);
  let targetDirtyRevision = revisionChanged ? context.dirty_revision : Number(existing?.target_dirty_revision ?? 0);
  if (dirtyChanged && context.dirty_from_game_turn !== null) {
    targetDirtyRevision = context.dirty_revision;
    if (cursor !== null && cursor >= context.dirty_from_game_turn) {
      const previousTurns = await query<{ previous_turn: number | null }>(
        `SELECT MAX(game_turn)::integer AS previous_turn
         FROM public.player_turn_state
         WHERE game_id = $1 AND game_turn < $2`,
        [context.game_id, context.dirty_from_game_turn],
      );
      nextCursor = previousTurns[0]?.previous_turn ?? null;
      purgeFrom = context.dirty_from_game_turn;
    } else {
      // Cache initial ou curseur antérieur au tour modifié : on continue sans
      // effacer ni sauter les tours qui n'ont pas encore été calculés.
      purgeFrom = null;
    }
  } else if (dirtyChanged) {
    targetDirtyRevision = context.dirty_revision;
  } else if (revisionChanged) {
    nextCursor = null;
    purgeFrom = null;
  }

  await query(
    `INSERT INTO public.user_player_history_jobs (
       user_id, scenario_id, game_id, revision, priority, status,
       attempt_count, available_at, created_at, updated_at,
       last_processed_game_turn, purge_from_game_turn, purge_all_cache, target_dirty_revision
     ) VALUES ($1, $2, $3, $4, $5, 'pending', 0, now(), now(), now(), $6, $7, $8, $9)
     ON CONFLICT (user_id, scenario_id)
     DO UPDATE SET
       game_id = EXCLUDED.game_id,
       revision = EXCLUDED.revision,
       priority = CASE
         WHEN public.user_player_history_jobs.revision = EXCLUDED.revision
           THEN LEAST(public.user_player_history_jobs.priority, EXCLUDED.priority)
         ELSE EXCLUDED.priority
       END,
       status = 'pending',
       attempt_count = 0,
       last_processed_game_turn = CASE
         WHEN public.user_player_history_jobs.revision <> EXCLUDED.revision
           OR public.user_player_history_jobs.purge_from_game_turn IS DISTINCT FROM EXCLUDED.purge_from_game_turn
           OR (NOT public.user_player_history_jobs.purge_all_cache AND EXCLUDED.purge_all_cache)
         THEN EXCLUDED.last_processed_game_turn
         ELSE GREATEST(public.user_player_history_jobs.last_processed_game_turn, EXCLUDED.last_processed_game_turn)
       END,
       purge_from_game_turn = CASE
         WHEN public.user_player_history_jobs.revision <> EXCLUDED.revision
           THEN EXCLUDED.purge_from_game_turn
         WHEN public.user_player_history_jobs.purge_from_game_turn IS NULL THEN EXCLUDED.purge_from_game_turn
         WHEN EXCLUDED.purge_from_game_turn IS NULL THEN public.user_player_history_jobs.purge_from_game_turn
         ELSE LEAST(public.user_player_history_jobs.purge_from_game_turn, EXCLUDED.purge_from_game_turn)
       END,
       purge_all_cache = public.user_player_history_jobs.purge_all_cache OR EXCLUDED.purge_all_cache,
       target_dirty_revision = CASE
         WHEN public.user_player_history_jobs.revision <> EXCLUDED.revision THEN EXCLUDED.target_dirty_revision
         ELSE GREATEST(public.user_player_history_jobs.target_dirty_revision, EXCLUDED.target_dirty_revision)
       END,
       available_at = now(),
       locked_at = NULL,
       last_error = NULL,
       completed_at = NULL,
       created_at = CASE
         WHEN public.user_player_history_jobs.revision <> EXCLUDED.revision
           OR EXCLUDED.priority < public.user_player_history_jobs.priority
         THEN now() ELSE public.user_player_history_jobs.created_at END,
       updated_at = now()`,
    [
      context.user_id,
      context.scenario_id,
      context.game_id,
      context.revision,
      priority,
      nextCursor,
      purgeFrom,
      purgeAllCache,
      targetDirtyRevision,
    ],
  );
  return { shouldSchedule: true, hasPending: true };
}

async function getQueueState(
  queryExecutor: typeof query = query,
): Promise<{ hasPending: boolean; nextWakeAt: number | null }> {
  const rows = await queryExecutor<{ has_pending: boolean; next_wake_at: Date | string | null }>(
    `SELECT EXISTS (
       SELECT 1 FROM public.user_player_history_jobs
       WHERE status IN ('pending', 'processing')
     ) AS has_pending,
     MIN(
       CASE
         WHEN status = 'pending' THEN GREATEST(available_at, now())
         WHEN status = 'processing' THEN COALESCE(locked_at + interval '3 minutes', now())
       END
     ) FILTER (WHERE status IN ('pending', 'processing')) AS next_wake_at
     FROM public.user_player_history_jobs`,
  );
  const row = rows[0];
  const nextWakeAt = row?.next_wake_at ? new Date(row.next_wake_at).getTime() : null;
  return { hasPending: Boolean(row?.has_pending), nextWakeAt: Number.isFinite(nextWakeAt) ? nextWakeAt : null };
}

/**
 * Appelé après le chargement du dashboard (priorité basse) ou à l'ouverture de Détails
 * (priorité haute). La tâche est persistée dans PostgreSQL avant d'être lancée.
 */
export async function schedulePlayerHistoryCacheWorker(
  userId: string,
  scenarioId: string | undefined,
  priority: HistoryCachePriority,
  forceRetry = false,
): Promise<HistoryQueueScheduleResult> {
  // Persister la tâche et son marqueur KV AVANT d'envoyer la réponse HTTP.
  // Un callback res.finish peut perdre le contexte AsyncLocalStorage du Worker
  // Node et empêcher waitUntil/KV d'être associés à la requête.
  let queueWorkPersisted = false;
  try {
    const context = await getScenarioContext(userId, scenarioId);
    const queued = await enqueueScenarioJob(context, priority === "interactive" ? 0 : 10, forceRetry);
    queueWorkPersisted = queued.hasPending;

    if (!queued.shouldSchedule) {
      if (!queued.hasPending) return { pending: false, nextWakeAt: null };
      const queueState = await getQueueState();
      await setWorkerHistoryQueuePending(queueState.hasPending, queueState.nextWakeAt ?? undefined);
      // En Node local, une tâche peut être encore pending après la limite de
      // 18 s d'une précédente fenêtre. Même sans nouvel UPSERT, il faut réveiller
      // le consommateur ; sinon le polling frontend ne ferait que relire le cache.
      if (queueState.hasPending && process.env.WORKER_RUNTIME !== "cloudflare") {
        const delayMs = queueState.nextWakeAt === null
          ? 0
          : Math.max(0, queueState.nextWakeAt - Date.now());
        scheduleLocalHistoryWorker(delayMs);
      }
      return { pending: queueState.hasPending, nextWakeAt: queueState.nextWakeAt };
    }

    await setWorkerHistoryQueuePending(true);
    console.info(`[Historique] Scénario ${context.scenario_id} mis en file (priorité ${priority === "interactive" ? "haute" : "basse"}).`);

    // Une capture Anathas garde la priorité. Le marqueur est déjà posé : le
    // Cron existant reprendra le travail dès que la capture sera terminée.
    if (!(await canProcessWorkerHistoryQueue())) return { pending: true, nextWakeAt: null };

    // Dans Cloudflare, le Worker externe possède le vrai ExecutionContext et
    // démarre le consommateur avec son propre ctx.waitUntil après la réponse.
    // Éviter ici un second consommateur basé sur AsyncLocalStorage : le pont
    // Node/Cloudflare ne garantit pas sa propagation dans tous les cas.
    if (process.env.WORKER_RUNTIME !== "cloudflare") {
      startLocalHistoryWorker();
    }
    return { pending: queueWorkPersisted, nextWakeAt: null };
  } catch (error) {
    console.error("[Historique] Impossible de préparer la file de calcul.", error);
    if (queueWorkPersisted) {
      try { await setWorkerHistoryQueuePending(true); } catch { /* Le Worker HTTP transmettra aussi un marqueur de reprise. */ }
    }
    return { pending: queueWorkPersisted, nextWakeAt: null };
  }
}

export async function getCachedPlayerHistory(
  userId: string,
  playerId: number,
  scenarioId?: string,
): Promise<CachedHistoryResult> {
  // Contexte, état de la file et points en cache sont lus dans une seule requête.
  // Les pages qui attendent un calcul évitent ainsi deux allers-retours Neon par poll.
  const rows = await query<HistoryScenarioContext & {
    job_status: string | null;
    job_priority: number | null;
    job_revision: string | null;
    job_available_at: Date | string | null;
    job_updated_at: Date | string | null;
    job_locked_at: Date | string | null;
    job_last_processed_game_turn: number | null;
    job_target_dirty_revision: number | null;
    job_attempt_count: number | null;
    job_last_error: string | null;
    points: Record<string, unknown>[] | null;
  }>(
    `WITH selected_game AS MATERIALIZED (
       SELECT COALESCE(
         (SELECT game_id FROM public.anathas_game_state WHERE singleton = true),
         (SELECT game_id FROM public.games ORDER BY game_id LIMIT 1)
       ) AS game_id
     ), context AS MATERIALIZED (
       SELECT s.user_id::text AS user_id,
              s.scenario_id::text AS scenario_id,
              s.game_id::text AS game_id,
              concat_ws(':',
                $3::text,
                COALESCE(game_revision.revision, 1)::text,
                COALESCE(scenario_revision.revision, 1)::text
              ) AS revision,
              game_revision.latest_completed_game_turn AS latest_game_turn,
              game_revision.dirty_from_game_turn,
              COALESCE(game_revision.dirty_revision, 0)::double precision AS dirty_revision
       FROM public.user_scenarios s
       CROSS JOIN selected_game
       LEFT JOIN public.player_history_game_revisions game_revision
         ON game_revision.game_id = s.game_id
       LEFT JOIN public.user_player_history_revisions scenario_revision
         ON scenario_revision.scenario_id = s.scenario_id
       WHERE s.user_id = $1
         AND (($2::bigint IS NULL AND s.game_id = selected_game.game_id)
           OR ($2::bigint IS NOT NULL AND s.scenario_id = $2::bigint))
       ORDER BY s.is_default DESC, s.scenario_name
       LIMIT 1
     )
     SELECT context.*,
            job.status AS job_status,
            job.priority AS job_priority,
            job.revision AS job_revision,
            job.available_at AS job_available_at,
            job.updated_at AS job_updated_at,
            job.locked_at AS job_locked_at,
            job.last_processed_game_turn AS job_last_processed_game_turn,
            job.target_dirty_revision AS job_target_dirty_revision,
            job.attempt_count AS job_attempt_count,
            job.last_error AS job_last_error,
            COALESCE(history.points, '[]'::jsonb) AS points
     FROM context
     LEFT JOIN public.user_player_history_jobs job
       ON job.user_id = context.user_id::bigint
      AND job.scenario_id = context.scenario_id::bigint
      AND job.revision = context.revision
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(cache.point ORDER BY cache.game_turn) AS points
       FROM public.user_player_history_cache_points cache
       WHERE job.status = 'completed'
         AND (context.latest_game_turn IS NULL OR (
           job.last_processed_game_turn IS NOT NULL
           AND job.last_processed_game_turn >= context.latest_game_turn
         ))
         AND job.target_dirty_revision >= context.dirty_revision
         AND context.dirty_from_game_turn IS NULL
         AND cache.user_id = context.user_id::bigint
         AND cache.scenario_id = context.scenario_id::bigint
         AND cache.game_id = context.game_id::bigint
         AND cache.player_id = $4
         AND cache.revision = context.revision
     ) history ON true
     LIMIT 1`,
    [userId, scenarioId ?? null, HISTORY_CALCULATION_VERSION, playerId],
  );

  const row = rows[0];
  if (!row) {
    throw Object.assign(new Error("Scénario introuvable pour cet utilisateur."), {
      statusCode: scenarioId ? 403 : 404,
    });
  }
  const context: HistoryScenarioContext = {
    user_id: row.user_id,
    scenario_id: row.scenario_id,
    game_id: row.game_id,
    revision: row.revision,
    latest_game_turn: row.latest_game_turn,
    dirty_from_game_turn: row.dirty_from_game_turn,
    dirty_revision: row.dirty_revision,
  };
  const existing = row.job_status ? {
    status: row.job_status,
    priority: row.job_priority ?? 10,
    revision: row.job_revision ?? context.revision,
    available_at: row.job_available_at ?? new Date(0),
    updated_at: row.job_updated_at ?? new Date(0),
    locked_at: row.job_locked_at,
    last_processed_game_turn: row.job_last_processed_game_turn,
    target_dirty_revision: row.job_target_dirty_revision ?? 0,
    attempt_count: row.job_attempt_count ?? 0,
    last_error: row.job_last_error,
    points: row.points ?? [],
  } : undefined;

  const upToDate = Boolean(existing)
    && existing!.status === "completed"
    && (context.latest_game_turn === null
      || (existing!.last_processed_game_turn !== null
        && existing!.last_processed_game_turn >= context.latest_game_turn))
    && Number(existing!.target_dirty_revision ?? 0) >= context.dirty_revision
    && context.dirty_from_game_turn === null;
  if (upToDate) {
    return { status: "ready", points: existing?.points ?? [] };
  }

  if (existing?.status === "failed") {
    return {
      status: "failed",
      message: "Le pré-calcul de l'historique a échoué après plusieurs tentatives. Tu peux relancer le calcul.",
      attempts: Number(existing.attempt_count ?? 0),
    };
  }
  const updatedAtMs = existing ? new Date(existing.updated_at).getTime() : 0;
  const lockedAtMs = existing?.locked_at ? new Date(existing.locked_at).getTime() : 0;
  const stalePending = existing?.status === "pending" && Date.now() - updatedAtMs > 30_000;
  const staleProcessing = existing?.status === "processing"
    && (!lockedAtMs || Date.now() - lockedAtMs > 180_000);
  const shouldSchedule = !existing
    || ((existing.status === "pending" || existing.status === "processing")
      && Number(existing.priority) > 0)
    || stalePending
    || staleProcessing
    || existing.status === "completed"
    || context.dirty_revision > Number(existing?.target_dirty_revision ?? 0);
  const availableAtMs = existing ? new Date(existing.available_at).getTime() : 0;
  const retryAfter = availableAtMs > Date.now()
    ? Math.max(6_000, Math.min(60_000, availableAtMs - Date.now()))
    : existing?.status === "processing" ? 8_000
      : existing?.status === "pending" ? 10_000 : 5_000;
  return { status: "pending", retry_after_ms: retryAfter, should_schedule: shouldSchedule };
}

async function persistPlayerHistoryTurn(
  job: HistoryQueueJob,
  gameTurn: number,
  pointsByPlayer: Map<string, Record<string, any>>,
  queryExecutor: typeof query = query,
): Promise<number> {
  const entries = Array.from(pointsByPlayer.entries());
  for (let offset = 0; offset < entries.length; offset += CACHE_INSERT_CHUNK_SIZE) {
    const chunk = entries.slice(offset, offset + CACHE_INSERT_CHUNK_SIZE).map(([playerId, point]) => ({
      player_id: playerId,
      point,
    }));
    await queryExecutor(
      `INSERT INTO public.user_player_history_cache_points (
         user_id, scenario_id, game_id, player_id, revision, game_turn, point, computed_at
       )
       SELECT $1, $2, $3, source.player_id, $5, $6, source.point, now()
       FROM jsonb_to_recordset($4::jsonb) AS source(player_id bigint, point jsonb)
       ON CONFLICT (user_id, scenario_id, game_id, player_id, revision, game_turn)
       DO UPDATE SET point = EXCLUDED.point, computed_at = now()`,
      [job.user_id, job.scenario_id, job.game_id, JSON.stringify(chunk), job.revision, gameTurn],
    );
  }
  return entries.length;
}

export async function processPlayerHistoryCacheQueue(options: {
  maxJobs?: number;
  maxDurationMs?: number;
} = {}): Promise<{ processed: number; hasPending: boolean; nextWakeAt: number | null; lockBusy: boolean }> {
  // maxJobs représente ici le nombre maximal de tours traités, pas le nombre
  // de scénarios : chaque transaction ne calcule qu'un seul tour.
  const maxJobs = Math.max(1, Math.min(MAX_TURNS_PER_RUN, Math.floor(options.maxJobs ?? 1)));
  const maxDurationMs = Math.max(1_000, Math.min(22_000, Math.floor(options.maxDurationMs ?? 8_000)));
  const startedAt = Date.now();
  const lockClient = await pool.connect();
  let processed = 0;

  const executeRows: typeof query = async <T extends QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> => {
    const result = await lockClient.query<T>(text, values);
    return result.rows;
  };

  try {
    while (processed < maxJobs && Date.now() - startedAt < maxDurationMs) {
      // Une capture peut démarrer pendant un lot HTTP. On termine le tour
      // transactionnel courant, puis on laisse Anathas reprendre la priorité.
      if (!(await canProcessWorkerHistoryQueue())) break;
      let job: HistoryQueueJob | undefined;
      let transactionStarted = false;
      try {
        await lockClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        transactionStarted = true;
        // Une requête de calcul anormalement lente ne doit pas immobiliser Neon
        // ni dépasser la durée de vie de waitUntil dans le Worker.
        await lockClient.query("SET LOCAL statement_timeout = '20s'");
        const lockResult = await lockClient.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked",
          [HISTORY_QUEUE_LOCK_KEY],
        );
        if (!lockResult.rows[0]?.locked) {
          await lockClient.query("ROLLBACK");
          transactionStarted = false;
          const queueState = await getQueueState(executeRows);
          return { processed, ...queueState, lockBusy: true };
        }

        // Un traitement interrompu est récupéré sans effacer le curseur du dernier tour validé.
        await lockClient.query(
          `UPDATE public.user_player_history_jobs
           SET status = 'pending', locked_at = NULL, available_at = now(), updated_at = now()
           WHERE status = 'processing' AND locked_at < now() - interval '3 minutes'`,
        );

        const selected = await lockClient.query<HistoryQueueJob>(
          `SELECT user_id::text, scenario_id::text, game_id::text, revision,
                  priority, attempt_count, last_processed_game_turn,
                  purge_from_game_turn, purge_all_cache, target_dirty_revision
           FROM public.user_player_history_jobs
           WHERE status = 'pending' AND available_at <= now()
           ORDER BY priority ASC, created_at ASC, scenario_id ASC
           FOR UPDATE SKIP LOCKED
           LIMIT 1`,
        );
        job = selected.rows[0];
        if (!job) {
          await lockClient.query("COMMIT");
          transactionStarted = false;
          break;
        }

        await lockClient.query(
          `UPDATE public.user_player_history_jobs
           SET status = 'processing', locked_at = now(), updated_at = now()
           WHERE user_id = $1 AND scenario_id = $2 AND revision = $3`,
          [job.user_id, job.scenario_id, job.revision],
        );

        const currentContext = await getScenarioContext(job.user_id, job.scenario_id, executeRows);
        if (currentContext.revision !== job.revision) {
          await lockClient.query(
            `DELETE FROM public.user_player_history_cache_points
             WHERE user_id = $1 AND scenario_id = $2`,
            [job.user_id, job.scenario_id],
          );
          await lockClient.query(
            `UPDATE public.user_player_history_jobs
             SET game_id = $3, revision = $4, status = 'pending', priority = LEAST(priority, $5),
                 last_processed_game_turn = NULL, purge_from_game_turn = NULL, purge_all_cache = false,
                 target_dirty_revision = $6, attempt_count = 0, available_at = now(),
                 locked_at = NULL, last_error = NULL, completed_at = NULL, updated_at = now()
             WHERE user_id = $1 AND scenario_id = $2`,
            [job.user_id, job.scenario_id, currentContext.game_id, currentContext.revision,
             job.priority, currentContext.dirty_revision],
          );
          await lockClient.query("COMMIT");
          transactionStarted = false;
          processed += 1;
          continue;
        }

        if (job.purge_all_cache) {
          await lockClient.query(
            `DELETE FROM public.user_player_history_cache_points
             WHERE user_id = $1 AND scenario_id = $2`,
            [job.user_id, job.scenario_id],
          );
          await lockClient.query(
            `UPDATE public.user_player_history_jobs
             SET last_processed_game_turn = NULL, purge_from_game_turn = NULL,
                 purge_all_cache = false, target_dirty_revision = $3, updated_at = now()
             WHERE user_id = $1 AND scenario_id = $2 AND revision = $4`,
            [job.user_id, job.scenario_id, currentContext.dirty_revision, job.revision],
          );
          job.last_processed_game_turn = null;
          job.purge_from_game_turn = null;
          job.purge_all_cache = false;
          job.target_dirty_revision = currentContext.dirty_revision;
        }

        if (currentContext.dirty_revision > Number(job.target_dirty_revision ?? 0)
            && currentContext.dirty_from_game_turn !== null) {
          const dirtyTurn = currentContext.dirty_from_game_turn;
          const cursorCoversDirtyTurn = job.last_processed_game_turn !== null
            && job.last_processed_game_turn >= dirtyTurn;
          if (cursorCoversDirtyTurn) {
            const previousTurn = await lockClient.query<{ previous_turn: number | null }>(
              `SELECT MAX(game_turn)::integer AS previous_turn
               FROM public.player_turn_state
               WHERE game_id = $1 AND game_turn < $2`,
              [job.game_id, dirtyTurn],
            );
            const restartCursor = previousTurn.rows[0]?.previous_turn ?? null;
            await lockClient.query(
              `DELETE FROM public.user_player_history_cache_points
               WHERE user_id = $1 AND scenario_id = $2 AND game_turn >= $3`,
              [job.user_id, job.scenario_id, dirtyTurn],
            );
            await lockClient.query(
              `UPDATE public.user_player_history_jobs
               SET last_processed_game_turn = $3, purge_from_game_turn = NULL,
                   target_dirty_revision = $4, status = 'pending', locked_at = NULL,
                   available_at = now(), completed_at = NULL, updated_at = now()
               WHERE user_id = $1 AND scenario_id = $2 AND revision = $5`,
              [job.user_id, job.scenario_id, restartCursor, currentContext.dirty_revision, job.revision],
            );
          } else {
            // Le tour modifié n'a pas encore été calculé : conserver les tours sûrs.
            await lockClient.query(
              `UPDATE public.user_player_history_jobs
               SET target_dirty_revision = $3, status = 'pending', locked_at = NULL,
                   available_at = now(), updated_at = now()
               WHERE user_id = $1 AND scenario_id = $2 AND revision = $4`,
              [job.user_id, job.scenario_id, currentContext.dirty_revision, job.revision],
            );
          }
          await lockClient.query("COMMIT");
          transactionStarted = false;
          processed += 1;
          continue;
        }

        if (job.purge_from_game_turn !== null) {
          await lockClient.query(
            `DELETE FROM public.user_player_history_cache_points
             WHERE user_id = $1 AND scenario_id = $2 AND game_turn >= $3`,
            [job.user_id, job.scenario_id, job.purge_from_game_turn],
          );
          await lockClient.query(
            `UPDATE public.user_player_history_jobs
             SET purge_from_game_turn = NULL, updated_at = now()
             WHERE user_id = $1 AND scenario_id = $2 AND revision = $3`,
            [job.user_id, job.scenario_id, job.revision],
          );
          job.purge_from_game_turn = null;
        }

        const nextTurnResult = await lockClient.query<{ next_game_turn: number | null; has_more: boolean }>(
          `WITH next_turn AS (
             SELECT MIN(game_turn)::integer AS next_game_turn
             FROM public.player_turn_state
             WHERE game_id = $1
               AND ($2::integer IS NULL OR game_turn > $2::integer)
           )
           SELECT next_turn.next_game_turn,
                  EXISTS (
                    SELECT 1 FROM public.player_turn_state
                    WHERE game_id = $1 AND game_turn > next_turn.next_game_turn
                  ) AS has_more
           FROM next_turn`,
          [job.game_id, job.last_processed_game_turn],
        );
        const nextGameTurn = nextTurnResult.rows[0]?.next_game_turn ?? null;

        if (nextGameTurn === null) {
          if (job.last_processed_game_turn === null) {
            await lockClient.query(
              `DELETE FROM public.user_player_history_cache_points
               WHERE user_id = $1 AND scenario_id = $2`,
              [job.user_id, job.scenario_id],
            );
          }
          const completedThrough = currentContext.latest_game_turn === null
            ? job.last_processed_game_turn
            : Math.max(job.last_processed_game_turn ?? -1, currentContext.latest_game_turn);
          await lockClient.query(
            `UPDATE public.player_history_game_revisions
             SET dirty_from_game_turn = NULL, updated_at = now()
             WHERE game_id = $1 AND dirty_revision = $2
               AND dirty_from_game_turn IS NOT NULL
               AND dirty_from_game_turn <= COALESCE($3::integer, -1)`,
            [job.game_id, job.target_dirty_revision, completedThrough],
          );
          await lockClient.query(
            `UPDATE public.user_player_history_jobs
             SET last_processed_game_turn = $4,
                 status = 'completed', locked_at = NULL, last_error = NULL,
                 attempt_count = 0, completed_at = now(), updated_at = now()
             WHERE user_id = $1 AND scenario_id = $2 AND revision = $3
               AND status = 'processing'`,
            [job.user_id, job.scenario_id, job.revision, completedThrough],
          );
          await lockClient.query("COMMIT");
          transactionStarted = false;
          processed += 1;

          const afterCommitContext = await getScenarioContext(job.user_id, job.scenario_id);
          const cacheIsBehind = afterCommitContext.revision !== job.revision
            || afterCommitContext.dirty_revision > Number(job.target_dirty_revision ?? 0)
            || (afterCommitContext.latest_game_turn !== null
              && (completedThrough === null || completedThrough < afterCommitContext.latest_game_turn));
          if (cacheIsBehind) {
            const queued = await enqueueScenarioJob(afterCommitContext, job.priority);
            if (queued.hasPending) await setWorkerHistoryQueuePending(true);
          }
          continue;
        }

        const pointsByPlayer = await buildPlayerHistoriesForTurn(
          job.user_id,
          job.scenario_id,
          job.game_id,
          nextGameTurn,
          executeRows,
        );
        const playerCount = await persistPlayerHistoryTurn(job, nextGameTurn, pointsByPlayer, executeRows);
        const hasMoreTurns = Boolean(nextTurnResult.rows[0]?.has_more);
        if (!hasMoreTurns) {
          await lockClient.query(
            `UPDATE public.player_history_game_revisions
             SET dirty_from_game_turn = NULL, updated_at = now()
             WHERE game_id = $1 AND dirty_revision = $2
               AND dirty_from_game_turn IS NOT NULL
               AND dirty_from_game_turn <= $3`,
            [job.game_id, job.target_dirty_revision, nextGameTurn],
          );
        }
        await lockClient.query(
          `UPDATE public.user_player_history_jobs
           SET last_processed_game_turn = $3,
               status = $4,
               locked_at = NULL,
               last_error = NULL,
               attempt_count = 0,
               available_at = now(),
               completed_at = CASE WHEN $4 = 'completed' THEN now() ELSE NULL END,
               updated_at = now()
           WHERE user_id = $1 AND scenario_id = $2 AND revision = $5
             AND status = 'processing'`,
          [job.user_id, job.scenario_id, nextGameTurn, hasMoreTurns ? 'pending' : 'completed', job.revision],
        );
        await lockClient.query("COMMIT");
        transactionStarted = false;
        processed += 1;
        console.info(`[Historique] Scénario ${job.scenario_id} : tour ${nextGameTurn} mis en cache (${playerCount} pays).`);

        // Un snapshot peut être finalisé entre le début et la fin d'un lot.
        // La prochaine révision est remise en file sans invalider les autres scénarios.
        if (!hasMoreTurns) {
          const afterCommitContext = await getScenarioContext(job.user_id, job.scenario_id);
          const cacheIsBehind = afterCommitContext.revision !== job.revision
            || afterCommitContext.dirty_revision > Number(job.target_dirty_revision ?? 0)
            || (afterCommitContext.latest_game_turn !== null
              && nextGameTurn < afterCommitContext.latest_game_turn);
          if (cacheIsBehind) {
            const queued = await enqueueScenarioJob(afterCommitContext, job.priority);
            if (queued.hasPending) await setWorkerHistoryQueuePending(true);
          }
        }
      } catch (error) {
        if (transactionStarted) {
          try { await lockClient.query("ROLLBACK"); } catch { /* La connexion peut déjà être fermée. */ }
          transactionStarted = false;
        }
        if (job) {
          const message = error instanceof Error ? error.message.slice(0, 800) : "Erreur inconnue";
          try {
            // Le rollback rétablit l'état pending. Le curseur protège contre le cas
            // où une autre invocation aurait déjà validé le lot suivant.
            await lockClient.query(
              `UPDATE public.user_player_history_jobs
               SET attempt_count = attempt_count + 1,
                   status = CASE WHEN attempt_count + 1 >= $5 THEN 'failed' ELSE 'pending' END,
                   available_at = now() + make_interval(secs => LEAST(300::numeric, 10 * power(2, LEAST(attempt_count, 4)))::double precision),
                   locked_at = NULL, last_error = $6, updated_at = now()
               WHERE user_id = $1 AND scenario_id = $2 AND revision = $3
                 AND last_processed_game_turn IS NOT DISTINCT FROM $4
                 AND status IN ('pending', 'processing')`,
              [job.user_id, job.scenario_id, job.revision, job.last_processed_game_turn, MAX_ATTEMPTS, message],
            );
          } catch (updateError) {
            console.error("[Historique] Impossible d'enregistrer l'échec de la tâche.", updateError);
          }
          processed += 1;
          console.error(`[Historique] Échec du calcul du tour suivant du scénario ${job.scenario_id}.`, error);
          continue;
        }
        throw error;
      }
    }
  } finally {
    lockClient.release();
  }

  return { processed, ...await getQueueState(), lockBusy: false };
}
