import type { NextFunction, Request, Response } from "express";
import { pool, runWithDbUsageTracker, withoutDbUsageTracking } from "../db.js";
import { scheduleWorkerBackgroundTask } from "../worker-context.js";

type RouteRequest = Request & { route?: { path?: string | string[] } };

/**
 * Mesure les requêtes API authentifiées sans conserver de données personnelles
 * sur les paramètres d'URL. Les identifiants sont remplacés par :id.
 */
export function usageMetricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const startedAt = Date.now();
  const tracker = { statements: 0, muted: false };
  runWithDbUsageTracker(tracker, () => {
    res.once("finish", () => {
      const userId = req.session?.userId;
      if (!userId) return;

      const routeRequest = req as RouteRequest;
      // originalUrl reste stable après la sortie des routeurs montés ; on retire
      // la query string pour ne jamais enregistrer d'identifiant de scénario ou autre paramètre.
      const routePath = req.originalUrl.split("?", 1)[0].replace(/\/\d+(?=\/|$)/g, "/:id");
      const routeKey = routePath.slice(0, 240) || (typeof routeRequest.route?.path === "string" ? routeRequest.route.path : "/unknown");
      const method = req.method.toUpperCase().slice(0, 12);
      const durationMs = Math.max(0, Date.now() - startedAt);
      const analysisRequest = /dashboard|players|rankings|world|wars/i.test(routeKey) ? 1 : 0;
      const dbStatements = tracker.statements;

      const persistence = withoutDbUsageTracking(() => pool.query(
        `INSERT INTO public.user_api_activity_daily (
           activity_date, user_id, method, route_key,
           request_count, error_count, db_statement_count, analysis_request_count,
           duration_total_ms, duration_max_ms, last_seen_at
         ) VALUES ((now() AT TIME ZONE 'UTC')::date, $1, $2, $3, 1, $4, $5, $6, $7, $8, now())
         ON CONFLICT (activity_date, user_id, method, route_key)
         DO UPDATE SET
           request_count = public.user_api_activity_daily.request_count + 1,
           error_count = public.user_api_activity_daily.error_count + EXCLUDED.error_count,
           db_statement_count = public.user_api_activity_daily.db_statement_count + EXCLUDED.db_statement_count,
           analysis_request_count = public.user_api_activity_daily.analysis_request_count + EXCLUDED.analysis_request_count,
           duration_total_ms = public.user_api_activity_daily.duration_total_ms + EXCLUDED.duration_total_ms,
           duration_max_ms = GREATEST(public.user_api_activity_daily.duration_max_ms, EXCLUDED.duration_max_ms),
           last_seen_at = now()`,
        [String(userId), method, routeKey, res.statusCode >= 400 ? 1 : 0, dbStatements, analysisRequest, durationMs, durationMs],
      ));
      scheduleWorkerBackgroundTask(persistence.catch((error) => {
        console.error("[Usage metrics] Impossible d'enregistrer l'activité utilisateur.", error);
      }));
    });
    next();
  });
}
