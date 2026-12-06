import { getCurrentDueSlotKey } from "./services/anathas-schedule.js";
import { handleAsNodeRequest } from "cloudflare:node";
import process from "node:process";

type HyperdriveBinding = { connectionString: string };
type AssetsBinding = { fetch(request: Request): Promise<Response> };
type RateLimitBinding = { limit(input: { key: string }): Promise<{ success: boolean }> };
type KvNamespaceBinding = {
  get(key: string, options?: { cacheTtl?: number }): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
};

interface CloudflareEnv {
  HYPERDRIVE: HyperdriveBinding;
  ASSETS: AssetsBinding;
  LOGIN_RATE_LIMITER: RateLimitBinding;
  SCHEDULER_KV: KvNamespaceBinding;
  SESSION_SECRET: string;
  WEB_ORIGIN: string;
  ANATHAS_API_KEY?: string;
  ANATHAS_API_BASE_URL?: string;
  ANATHAS_TIMEZONE?: string;
  ANATHAS_SNAPSHOT_POLL_MS?: string;
  ANATHAS_DEFAULT_AGRICULTURAL_ZONES?: string;
  ANATHAS_DEFAULT_HABITABLE_ZONES?: string;
  ANATHAS_GAME_ID?: string;
  PASSWORD_SERVICE_URL?: string;
  PASSWORD_SERVICE_TOKEN?: string;
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface WorkerScheduledController {
  cron: string;
  scheduledTime: number;
}

// Express est initialisé une seule fois par instance Worker. Les valeurs de
// process.env doivent être posées avant l'import dynamique de app.ts/config.ts.
let apiServerPromise: Promise<void> | null = null;
const API_PORT = 8787;

function applyWorkerEnvironment(env: CloudflareEnv): void {
  // Les modules historiques lisent leur configuration via process.env.
  // Les valeurs Cloudflare sont injectées avant leur import dynamique.
  // Wrangler définit NODE_ENV automatiquement : development avec wrangler dev,
  // production avec wrangler deploy. Ne pas le modifier depuis les bindings.
  process.env.PORT = String(API_PORT);
  process.env.DATABASE_URL = env.HYPERDRIVE.connectionString;
  process.env.PG_POOL_MAX = "5";
  process.env.WORKER_RUNTIME = "cloudflare";
  process.env.SESSION_SECRET = env.SESSION_SECRET;
  process.env.WEB_ORIGIN = env.WEB_ORIGIN;
  process.env.PASSWORD_SERVICE_URL = env.PASSWORD_SERVICE_URL ?? "";
  process.env.PASSWORD_SERVICE_TOKEN = env.PASSWORD_SERVICE_TOKEN ?? "";
  process.env.ANATHAS_API_KEY = env.ANATHAS_API_KEY ?? "";
  process.env.ANATHAS_API_BASE_URL = env.ANATHAS_API_BASE_URL ?? "https://www.anathas.com/api/v2";
  process.env.ANATHAS_TIMEZONE = env.ANATHAS_TIMEZONE ?? "Europe/Paris";
  process.env.ANATHAS_SNAPSHOT_POLL_MS = env.ANATHAS_SNAPSHOT_POLL_MS ?? "30000";
  process.env.ANATHAS_DEFAULT_AGRICULTURAL_ZONES = env.ANATHAS_DEFAULT_AGRICULTURAL_ZONES ?? "0";
  process.env.ANATHAS_DEFAULT_HABITABLE_ZONES = env.ANATHAS_DEFAULT_HABITABLE_ZONES ?? "0";
  if (env.ANATHAS_GAME_ID) process.env.ANATHAS_GAME_ID = env.ANATHAS_GAME_ID;
  else delete process.env.ANATHAS_GAME_ID;
}

async function startApiServer(env: CloudflareEnv): Promise<void> {
  applyWorkerEnvironment(env);
  const { app } = await import("./app.js");
  app.listen(API_PORT);
}

async function ensureApiServer(env: CloudflareEnv): Promise<void> {
  if (!apiServerPromise) {
    apiServerPromise = startApiServer(env);
  }

  try {
    await apiServerPromise;
  } catch (error) {
    // Autorise une nouvelle tentative si l'initialisation du serveur échoue.
    apiServerPromise = null;
    throw error;
  }
}

const SCHEDULER_STATE_KEY = "tablanathas:scheduler-state:v1";
const HISTORY_QUEUE_PENDING_KEY = "tablanathas:player-history-queue-pending:v1";
const SCHEDULER_STATE_TTL_SECONDS = 30 * 24 * 60 * 60;

function historyQueueMarkerValue(pending: boolean, nextWakeAt?: number): string {
  return !pending ? "0"
    : nextWakeAt && nextWakeAt > Date.now() ? String(Math.ceil(nextWakeAt)) : "1";
}

async function writeHistoryQueueMarker(
  kv: KvNamespaceBinding,
  pending: boolean,
  nextWakeAt?: number,
): Promise<void> {
  const value = historyQueueMarkerValue(pending, nextWakeAt);
  // KV gratuit en lectures dans la limite prévue, mais les écritures sont
  // plus contraignantes : ne rien écrire si le marqueur n'a pas changé.
  const current = await kv.get(HISTORY_QUEUE_PENDING_KEY);
  if (current === value) return;
  await kv.put(HISTORY_QUEUE_PENDING_KEY, value, { expirationTtl: SCHEDULER_STATE_TTL_SECONDS });
}

async function canRunHistoryQueueNow(env: CloudflareEnv): Promise<boolean> {
  const now = Date.now();
  const state = await readSchedulerState(env.SCHEDULER_KV, now);
  if (state.capture.active) return false;
  const dueSlotKey = getCurrentDueSlotKey(new Date(now), env.ANATHAS_TIMEZONE ?? "Europe/Paris");
  return !dueSlotKey || state.capture.lastCompletedSlotKey === dueSlotKey;
}
const SESSION_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const GEM_BACKFILL_INTERVAL_MS = 6 * 60 * 60 * 1000;
const GEM_BACKFILL_RECHECK_MS = 24 * 60 * 60 * 1000;

type SchedulerKvState = {
  version: 1;
  capture: {
    active: boolean;
    slotKey: string | null;
    nextWakeAt: number | null;
    lastCompletedSlotKey: string | null;
  };
  maintenance: {
    lastSessionsPurgeAt: number | null;
    nextSessionsPurgeAt: number;
    nextGemBackfillAt: number;
    gemBackfillComplete: boolean;
  };
};

function createInitialSchedulerState(now: number): SchedulerKvState {
  return {
    version: 1,
    capture: {
      active: false,
      slotKey: null,
      nextWakeAt: null,
      lastCompletedSlotKey: null,
    },
    maintenance: {
      lastSessionsPurgeAt: null,
      nextSessionsPurgeAt: now,
      // Le rattrapage historique n'est pas urgent au premier démarrage :
      // il sera repris six heures après le déploiement.
      nextGemBackfillAt: now + GEM_BACKFILL_INTERVAL_MS,
      gemBackfillComplete: false,
    },
  };
}

async function readSchedulerState(kv: KvNamespaceBinding, now: number): Promise<SchedulerKvState> {
  const raw = await kv.get(SCHEDULER_STATE_KEY, { cacheTtl: 30 });
  if (!raw) return createInitialSchedulerState(now);
  try {
    const parsed = JSON.parse(raw) as Partial<SchedulerKvState>;
    if (parsed.version !== 1 || !parsed.capture || !parsed.maintenance) {
      return createInitialSchedulerState(now);
    }
    return parsed as SchedulerKvState;
  } catch {
    console.warn("[Scheduler] État KV illisible ; une réconciliation avec PostgreSQL sera effectuée.");
    return createInitialSchedulerState(now);
  }
}

async function writeSchedulerState(kv: KvNamespaceBinding, state: SchedulerKvState): Promise<void> {
  await kv.put(SCHEDULER_STATE_KEY, JSON.stringify(state), {
    expirationTtl: SCHEDULER_STATE_TTL_SECONDS,
  });
}


function isCaptureActiveForCurrentSlot(state: SchedulerKvState, currentSlotKey: string | null): boolean {
  return state.capture.active && state.capture.slotKey === currentSlotKey;
}

export default {
  async fetch(request: Request, env: CloudflareEnv, ctx: WorkerExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const isApiRequest = url.pathname === "/api" || url.pathname.startsWith("/api/");
    if (!isApiRequest) return env.ASSETS.fetch(request);

    if (url.pathname === "/api/auth/login" && request.method === "POST") {
      const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
      const { success } = await env.LOGIN_RATE_LIMITER.limit({ key: `login:${ip}` });
      if (!success) {
        return Response.json(
          { error: "Trop de tentatives de connexion. Réessaie dans une minute." },
          {
            status: 429,
            headers: {
              "Cache-Control": "no-store",
              "Access-Control-Allow-Origin": env.WEB_ORIGIN,
              "Access-Control-Allow-Credentials": "true",
              Vary: "Origin",
            },
          },
        );
      }
    }

    await ensureApiServer(env);
    const { withFreshPool } = await import("./db.js");
    const { runWithWorkerExecutionContext } = await import("./worker-context.js");

    // API Cloudflare directe et documentée : elle route la requête Worker
    // vers le serveur Node/Express qui écoute sur API_PORT.
    const response = await runWithWorkerExecutionContext({
      waitUntil: (promise) => ctx.waitUntil(promise),
      setHistoryQueuePending: (pending, nextWakeAt) => writeHistoryQueueMarker(env.SCHEDULER_KV, pending, nextWakeAt),
      canProcessHistoryQueue: () => canRunHistoryQueueNow(env),
    }, () => withFreshPool(() => handleAsNodeRequest(API_PORT, request)));

    // Secours explicite au cas où AsyncLocalStorage ne traverse pas le pont
    // Cloudflare Node : le Worker externe écrit directement le marqueur KV.
    // Le Cron existant pourra ainsi reprendre même sans waitUntil côté Express.
    const historyQueueSignal = response.headers.get("X-Tablanathas-History-Queue-Pending");
    // Si le pont Cloudflare/Node ne retransmet pas un en-tête Express, le 202
    // de l'endpoint history reste un signal fiable : il signifie explicitement
    // qu'un historique attend un traitement.
    const historyEndpointPending = response.status === 202 && (
      (request.method === "GET" && /^\/api\/players\/\d+\/history$/.test(url.pathname))
      || (request.method === "POST" && /^\/api\/players\/\d+\/history\/retry$/.test(url.pathname))
    );
    const effectiveHistoryQueueSignal = historyQueueSignal && historyQueueSignal !== "0"
      ? historyQueueSignal
      : historyEndpointPending ? "1" : null;
    if (effectiveHistoryQueueSignal) {
      const nextWakeAt = effectiveHistoryQueueSignal === "1" ? undefined : Number(effectiveHistoryQueueSignal);
      const normalizedWakeAt = Number.isFinite(nextWakeAt) ? nextWakeAt : undefined;
      await writeHistoryQueueMarker(env.SCHEDULER_KV, true, normalizedWakeAt);
      console.info(historyQueueSignal
        ? "[Historique] Signal de reprise transmis au planificateur KV."
        : "[Historique] Demande 202 détectée ; signal de reprise KV reconstruit.");

      // Le traitement est directement attaché au véritable ExecutionContext
      // Cloudflare. Il ne dépend plus de waitUntil transporté par AsyncLocalStorage
      // à travers le pont Node. Le Cron existant reste le mécanisme de reprise.
      const wakeIsDue = normalizedWakeAt === undefined || normalizedWakeAt <= Date.now();
      if (wakeIsDue) {
        const queueTask = (async () => {
          try {
            if (!(await canRunHistoryQueueNow(env))) {
              await writeHistoryQueueMarker(env.SCHEDULER_KV, true, normalizedWakeAt);
              console.info("[Historique] File différée : une capture Anathas est prioritaire.");
              return;
            }

            applyWorkerEnvironment(env);
            const { withFreshPool } = await import("./db.js");
            const { runWithWorkerExecutionContext } = await import("./worker-context.js");
            const { processPlayerHistoryCacheQueue } = await import("./services/player-history-cache.service.js");
            await runWithWorkerExecutionContext({
              waitUntil: (promise) => ctx.waitUntil(promise),
              setHistoryQueuePending: (pending, wakeAt) => writeHistoryQueueMarker(env.SCHEDULER_KV, pending, wakeAt),
              canProcessHistoryQueue: () => canRunHistoryQueueNow(env),
            }, () => withFreshPool(async () => {
              const result = await processPlayerHistoryCacheQueue({ maxJobs: 12, maxDurationMs: 18_000 });
              if (!result.lockBusy) {
                await writeHistoryQueueMarker(env.SCHEDULER_KV, result.hasPending, result.nextWakeAt ?? undefined);
              }
              console.info(`[Historique] Traitement HTTP terminé : ${result.processed} lot(s), file ${result.hasPending ? "encore active" : "vide"}.`);
            }));
          } catch (error) {
            console.error("[Historique] Le traitement immédiat a échoué ; reprise par le Cron.", error);
            await writeHistoryQueueMarker(env.SCHEDULER_KV, true);
          }
        })();
        ctx.waitUntil(queueTask);
      }
    }
    return response;
  },

  async scheduled(controller: WorkerScheduledController, env: CloudflareEnv, _ctx: WorkerExecutionContext): Promise<void> {
    const now = Date.now();
    const timeZone = env.ANATHAS_TIMEZONE ?? "Europe/Paris";
    const currentSlotKey = getCurrentDueSlotKey(new Date(now), timeZone);
    const state = await readSchedulerState(env.SCHEDULER_KV, now);
    let lastPersistedState = JSON.stringify(state);

    // Le Cron reste déclenché chaque minute, mais le Worker ne charge pas le
    // module PostgreSQL tant qu'aucune capture ni maintenance n'est exigible.
    const captureAlreadyActive = isCaptureActiveForCurrentSlot(state, currentSlotKey);
    const slotChangedDuringCapture = state.capture.active && state.capture.slotKey !== currentSlotKey;
    const retryIsDue = state.capture.nextWakeAt === null || state.capture.nextWakeAt <= now;
    const shouldRunCapture = Boolean(currentSlotKey) && (
      slotChangedDuringCapture ||
      (captureAlreadyActive && retryIsDue) ||
      (!state.capture.active && state.capture.lastCompletedSlotKey !== currentSlotKey)
    );

    // Marque le créneau comme actif avant l'accès à Neon. Si une invocation
    // échoue ou est interrompue, le prochain Cron saura qu'il doit reprendre.
    if (shouldRunCapture && (!captureAlreadyActive || state.capture.slotKey !== currentSlotKey)) {
      state.capture = {
        ...state.capture,
        active: true,
        slotKey: currentSlotKey,
        nextWakeAt: null,
      };
      await writeSchedulerState(env.SCHEDULER_KV, state);
      lastPersistedState = JSON.stringify(state);
    }

    const captureActiveBeforeTick = state.capture.active;
    const sessionsPurgeDue = now >= state.maintenance.nextSessionsPurgeAt;
    // Même après un rattrapage complet, un contrôle quotidien permet de détecter
    // de nouveaux tours historiques apparus depuis la dernière vérification.
    const gemBackfillDue = now >= state.maintenance.nextGemBackfillAt;
    const maintenanceDue = !captureActiveBeforeTick && (sessionsPurgeDue || gemBackfillDue);
    // Le Worker ne contacte Neon pour l'historique que si un utilisateur a
    // effectivement créé une tâche. Le Cron existant sert uniquement de reprise.
    const historyQueueMarker = await env.SCHEDULER_KV.get(HISTORY_QUEUE_PENDING_KEY);
    const historyQueueWakeAt = historyQueueMarker && historyQueueMarker !== "0" && historyQueueMarker !== "1"
      ? Number(historyQueueMarker) : Number.NaN;
    const historyQueueMarked = historyQueueMarker === "1"
      || (Number.isFinite(historyQueueWakeAt) && historyQueueWakeAt <= now);
    const historyQueueCanRun = historyQueueMarked && !state.capture.active && !shouldRunCapture;

    if (!shouldRunCapture && !maintenanceDue && !historyQueueCanRun) return;

    applyWorkerEnvironment(env);
    const { withFreshPool, pool } = await import("./db.js");
    try {
      await withFreshPool(async () => {
        if (shouldRunCapture) {
          const { schedulerTick } = await import("./services/anathas-snapshot.service.js");
          const result = await schedulerTick();

          if (result.slotKey && result.status === "completed") {
            state.capture = {
              active: false,
              slotKey: result.slotKey,
              nextWakeAt: null,
              lastCompletedSlotKey: result.slotKey,
            };
            console.info(`[Scheduler] Capture ${result.slotKey} terminée ; retour au mode repos.`);
          } else if (result.slotKey) {
            const retryAt = result.retryAt && result.retryAt > now ? result.retryAt : null;
            const leaseUntil = result.leaseUntil && result.leaseUntil > now ? result.leaseUntil : null;
            state.capture = {
              ...state.capture,
              active: true,
              slotKey: result.slotKey,
              nextWakeAt: retryAt ?? leaseUntil,
            };
          } else {
            state.capture = {
              ...state.capture,
              active: false,
              slotKey: null,
              nextWakeAt: null,
            };
          }
        }

        // Les opérations de maintenance attendent la fin des captures.
        if (!state.capture.active) {
          if (sessionsPurgeDue) {
            try {
              const result = await pool.query("DELETE FROM public.user_sessions WHERE expire < now()::timestamp");
              if ((result.rowCount ?? 0) > 0) {
                console.info(`[Sessions] ${result.rowCount} session(s) expirée(s) supprimée(s).`);
              }
              state.maintenance.lastSessionsPurgeAt = Date.now();
              state.maintenance.nextSessionsPurgeAt = Date.now() + SESSION_CLEANUP_INTERVAL_MS;
            } catch (error) {
              console.error("[Sessions] Impossible de purger les sessions expirées.", error);
              // Évite de réveiller Neon à chaque minute si la maintenance échoue.
              state.maintenance.nextSessionsPurgeAt = Date.now() + 60 * 60 * 1000;
            }
          }

          if (gemBackfillDue) {
            try {
              const { backfillMissingGlobalGemStats } = await import("./services/anathas-gems.service.js");
              const result = await backfillMissingGlobalGemStats();
              const complete = result.remaining === 0 && result.failedTurns.length === 0;
              state.maintenance.gemBackfillComplete = complete;
              state.maintenance.nextGemBackfillAt = Date.now() +
                (complete ? GEM_BACKFILL_RECHECK_MS : GEM_BACKFILL_INTERVAL_MS);
              console.info(`[Anathas stats] Maintenance historique terminée : ${result.archived} ajout(s), ${result.remaining} restant(s).`);
            } catch (error) {
              console.error("[Anathas stats] Impossible d'effectuer le rattrapage historique.", error);
              state.maintenance.nextGemBackfillAt = Date.now() + GEM_BACKFILL_INTERVAL_MS;
            }
          }

          if (historyQueueMarked) {
            try {
              console.info("[Historique] Reprise de la file détectée par le Cron.");
              const { processPlayerHistoryCacheQueue } = await import("./services/player-history-cache.service.js");
              const result = await processPlayerHistoryCacheQueue({ maxJobs: 8, maxDurationMs: 8_000 });
              // Si un autre consommateur détient le verrou, il publiera lui-même
              // le prochain réveil une fois son lot terminé.
              if (!result.lockBusy) {
                await writeHistoryQueueMarker(env.SCHEDULER_KV, result.hasPending, result.nextWakeAt ?? undefined);
              }
            } catch (error) {
              await writeHistoryQueueMarker(env.SCHEDULER_KV, true);
              console.error("[Historique] La reprise planifiée du cache a échoué.", error);
            }
          }
        }
      });
    } catch (error) {
      // En cas de panne Neon, conserver le créneau actif : le Cron réessaiera
      // au prochain passage au lieu de perdre une capture en cours.
      if (shouldRunCapture && currentSlotKey) {
        state.capture = {
          ...state.capture,
          active: true,
          slotKey: currentSlotKey,
          nextWakeAt: null,
        };
      }
      await writeSchedulerState(env.SCHEDULER_KV, state);
      console.error(`[Scheduler] Échec de l'exécution planifiée (${controller.cron}).`, error);
      throw error;
    }

    const finalSerializedState = JSON.stringify(state);
    // KV dispose d'un quota d'écritures limité : ne publier que les changements
    // d'état (début/fin/reprise de capture ou maintenance), jamais chaque minute.
    if (finalSerializedState !== lastPersistedState) {
      await writeSchedulerState(env.SCHEDULER_KV, state);
    }
  },
};
