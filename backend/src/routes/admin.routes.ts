import { Router } from "express";
import { hashPassword } from "../security/password.js";
import { z } from "zod";
import { pool, query, withFreshPool } from "../db.js";
import { requireAuth } from "../middleware/require-auth.js";
import { requireAdmin } from "../middleware/require-admin.js";
import { resumeLatestIncompleteAnathasSnapshot } from "../services/anathas-snapshot.service.js";
import { scheduleWorkerBackgroundTask } from "../worker-context.js";

export const adminRouter = Router();
adminRouter.use(requireAuth, requireAdmin);


adminRouter.get("/snapshots/latest", async (_req, res, next) => {
  try {
    const rows = await query(
      `SELECT snapshot_id::text, game_turn, snapshot_phase, status,
              expected_country_count, captured_country_count, details_failed_count,
              started_at, completed_at, retry_after, worker_lease_until, error_message
       FROM public.anathas_snapshot_runs
       ORDER BY CASE WHEN status IN ('running', 'partial', 'failed') THEN 0 ELSE 1 END,
                scheduled_for DESC, started_at DESC
       LIMIT 1`,
    );
    return res.json({ snapshot: rows[0] ?? null });
  } catch (error) { next(error); }
});

adminRouter.post("/snapshots/resume", async (_req, res, next) => {
  try {
    const rows = await query(
      `SELECT snapshot_id::text, status, worker_lease_until
       FROM public.anathas_snapshot_runs
       WHERE status IN ('running', 'partial', 'failed')
       ORDER BY scheduled_for DESC, started_at DESC
       LIMIT 1`,
    );
    const snapshot = rows[0] as { snapshot_id: string; status: string; worker_lease_until: Date | string | null } | undefined;
    if (!snapshot || !["running", "partial", "failed"].includes(snapshot.status)) {
      return res.status(409).json({ error: "La dernière snapshot est déjà terminée ; aucune reprise n'est nécessaire." });
    }
    const leaseUntil = snapshot.worker_lease_until ? new Date(snapshot.worker_lease_until).getTime() : 0;
    if (Number.isFinite(leaseUntil) && leaseUntil > Date.now()) {
      return res.status(409).json({ error: "Cette snapshot est déjà en cours de traitement." });
    }
    scheduleWorkerBackgroundTask(
      withFreshPool(() => resumeLatestIncompleteAnathasSnapshot()).catch((error) => {
        console.error(`[Admin] Impossible de reprendre la snapshot ${snapshot.snapshot_id}.`, error);
      }),
    );
    return res.status(202).json({ accepted: true, snapshot_id: snapshot.snapshot_id });
  } catch (error) { next(error); }
});

adminRouter.get("/users", async (_req, res, next) => {
  try {
    const users = await query(
      `SELECT u.user_id, u.username, u.email, u.role, u.created_at,
              COALESCE(a.api_requests_30d, 0)::text AS api_requests_30d,
              COALESCE(a.db_statements_30d, 0)::text AS db_statements_30d,
              COALESCE(a.analysis_requests_30d, 0)::text AS analysis_requests_30d,
              COALESCE(a.errors_30d, 0)::text AS errors_30d,
              a.last_activity
       FROM public.app_users u
       LEFT JOIN (
         SELECT user_id,
                SUM(request_count) AS api_requests_30d,
                SUM(db_statement_count) AS db_statements_30d,
                SUM(analysis_request_count) AS analysis_requests_30d,
                SUM(error_count) AS errors_30d,
                MAX(last_seen_at) AS last_activity
         FROM public.user_api_activity_daily
         WHERE activity_date >= (now() AT TIME ZONE 'UTC')::date - 29
         GROUP BY user_id
       ) a ON a.user_id = u.user_id
       ORDER BY lower(u.username), u.user_id`,
    );
    return res.json({ users: users.map((user) => ({ ...user, user_id: String(user.user_id) })) });
  } catch (error) { next(error); }
});

adminRouter.get("/usage", async (_req, res, next) => {
  try {
    const [todayRows, monthRows, dailyRows] = await Promise.all([
      query(`SELECT COALESCE(SUM(request_count), 0)::text AS api_requests,
                    COALESCE(SUM(db_statement_count), 0)::text AS db_statements,
                    COALESCE(SUM(analysis_request_count), 0)::text AS analysis_requests,
                    COALESCE(SUM(error_count), 0)::text AS errors,
                    COUNT(DISTINCT user_id)::text AS active_users
             FROM public.user_api_activity_daily
             WHERE activity_date = (now() AT TIME ZONE 'UTC')::date`),
      query(`SELECT COALESCE(SUM(request_count), 0)::text AS api_requests,
                    COALESCE(SUM(db_statement_count), 0)::text AS db_statements,
                    COALESCE(SUM(analysis_request_count), 0)::text AS analysis_requests,
                    COALESCE(SUM(error_count), 0)::text AS errors
             FROM public.user_api_activity_daily
             WHERE activity_date >= date_trunc('month', now() AT TIME ZONE 'UTC')::date`),
      query(`SELECT activity_date::text AS day,
                    SUM(request_count)::text AS api_requests,
                    SUM(db_statement_count)::text AS db_statements,
                    SUM(analysis_request_count)::text AS analysis_requests
             FROM public.user_api_activity_daily
             WHERE activity_date >= (now() AT TIME ZONE 'UTC')::date - 13
             GROUP BY activity_date ORDER BY activity_date`),
    ]);
    return res.json({
      today: todayRows[0],
      month: monthRows[0],
      daily: dailyRows,
      freeLimits: {
        cloudflareWorkerRequestsPerDay: 100000,
        cloudflareCpuMsPerHttpRequest: 10,
        cloudflareCpuMsPerCron: 10,
        cloudflareSubrequestsPerInvocation: 50,
        cloudflareCronTriggersPerAccount: 5,
        hyperdriveStatementsPerDay: 100000,
        neonCuHoursPerMonth: 100,
        neonStorageGbPerProject: 1,
        neonPublicTransferGbPerMonth: 5,
      },
      measurementNotes: {
        apiRequests: "Requêtes API authentifiées vues par Tablanathas. Les fichiers statiques, les accès anonymes et les invocations Cron ne sont pas attribués à un utilisateur ; le pourcentage affiché est donc un minimum observé, pas le compteur Worker certifié.",
        dbStatements: "Instructions SQL observées dans les requêtes authentifiées, y compris celles du store de session. Les SQL du Cron sont exclus ; ce compteur est une mesure applicative, pas un relevé Hyperdrive certifié.",
        analysisRequests: "Nombre d'appels vers des routes qui déclenchent des calculs métier ; ce n'est pas une mesure du temps CPU.",
        cpuAndNeon: "Le CPU Cloudflare, les CU-heures Neon, le stockage et le transfert sont des métriques fournisseur non exposées à l'application actuelle. Vérifie ces valeurs dans les tableaux de bord Cloudflare et Neon.",
      },
    });
  } catch (error) { next(error); }
});

const createUserSchema = z.object({
  username: z.string().trim().min(3).max(100),
  email: z.union([z.string().trim().email().max(320), z.literal(""), z.null()]).optional(),
  password: z.string().min(12).max(1024),
});

adminRouter.post("/users", async (req, res, next) => {
  try {
    const parsed = createUserSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Identifiant invalide ou mot de passe trop court (12 caractères minimum)." });
    }
    const username = parsed.data.username.trim();
    const email = parsed.data.email?.trim() || null;
    const passwordHash = await hashPassword(parsed.data.password);
    const rows = await query(
      `INSERT INTO public.app_users (username, email, password_hash, role)
       VALUES ($1, $2, $3, CASE WHEN lower($1) = 'admin' THEN 'admin' ELSE 'user' END)
       RETURNING user_id, username, email, role, created_at`,
      [username, email, passwordHash],
    );
    return res.status(201).json({ user: { ...rows[0], user_id: String(rows[0].user_id) } });
  } catch (error) { next(error); }
});

const updateUserSchema = z.object({
  username: z.string().trim().min(3).max(100).optional(),
  role: z.enum(["user", "admin"]).optional(),
  password: z.string().min(12).max(1024).optional(),
}).refine((value) => Object.values(value).some((entry) => entry !== undefined), {
  message: "Aucune modification fournie.",
});

adminRouter.patch("/users/:id", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = z.coerce.number().int().positive().transform(String).parse(req.params.id);
    const parsed = updateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Modifications invalides : identifiant de 3 caractères minimum et mot de passe facultatif de 12 caractères minimum." });
    }
    const passwordHash = parsed.data.password ? await hashPassword(parsed.data.password) : null;
    await client.query("BEGIN");
    await client.query("LOCK TABLE public.app_users IN EXCLUSIVE MODE");
    const targetResult = await client.query<{ user_id: string; username: string; role: "admin" | "user" }>(
      `SELECT user_id, username, role FROM public.app_users WHERE user_id = $1`, [id],
    );
    const target = targetResult.rows[0];
    if (!target) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Utilisateur introuvable." });
    }
    const username = parsed.data.username ?? target.username;
    const role = parsed.data.role ?? target.role;
    if (username.toLocaleLowerCase("fr-FR") === "admin" && role !== "admin") {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "L’identifiant réservé « admin » doit conserver le rôle administrateur." });
    }
    if (target.role === "admin" && role !== "admin") {
      const admins = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM public.app_users WHERE role = 'admin'`,
      );
      if (Number(admins.rows[0]?.count ?? 0) <= 1) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Impossible de rétrograder le dernier administrateur." });
      }
      if (id === req.session.userId) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Tu ne peux pas retirer ton propre rôle administrateur." });
      }
    }
    const updated = await client.query(
      `UPDATE public.app_users
       SET username = $2, role = $3,
           password_hash = COALESCE($4, password_hash), updated_at = now()
       WHERE user_id = $1
       RETURNING user_id, username, email, role, created_at`,
      [id, username, role, passwordHash],
    );
    await client.query("COMMIT");
    return res.json({ user: { ...updated.rows[0], user_id: String(updated.rows[0].user_id) } });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    return next(error);
  } finally {
    client.release();
  }
});

adminRouter.delete("/users/:id", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = z.coerce.number().int().positive().transform(String).parse(req.params.id);
    if (id === req.session.userId) {
      return res.status(400).json({ error: "Tu ne peux pas supprimer ton propre compte administrateur." });
    }
    await client.query("BEGIN");
    // Sérialise les suppressions/créations pendant le contrôle du dernier administrateur.
    await client.query("LOCK TABLE public.app_users IN EXCLUSIVE MODE");
    const targetResult = await client.query<{ user_id: string; role: string }>(
      `SELECT user_id, role FROM public.app_users WHERE user_id = $1`,
      [id],
    );
    const target = targetResult.rows[0];
    if (!target) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Utilisateur introuvable." });
    }
    if (target.role === "admin") {
      const adminsResult = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM public.app_users WHERE role = 'admin'`,
      );
      if (Number(adminsResult.rows[0]?.count ?? 0) <= 1) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Impossible de supprimer le dernier administrateur." });
      }
    }
    await client.query("DELETE FROM public.app_users WHERE user_id = $1", [id]);
    await client.query("COMMIT");
    return res.json({ deleted: true, user_id: id });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    return next(error);
  } finally {
    client.release();
  }
});
