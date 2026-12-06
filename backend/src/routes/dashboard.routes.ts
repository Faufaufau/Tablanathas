import { Router } from "express";
import { z } from "zod";
import * as repository from "../repositories/dashboard.repository.js";
import { requireAuth } from "../middleware/require-auth.js";
import { getPlayerDetail, resetPlayerSettings, savePlayerSettings, savePlayerCountryNote } from "../repositories/config.repository.js";
import { getCachedPlayerHistory, schedulePlayerHistoryCacheWorker } from "../services/player-history-cache.service.js";

export const dashboardRouter = Router();

// Toutes les données applicatives sont privées aux utilisateurs connectés.
dashboardRouter.use(requireAuth);

dashboardRouter.get("/dashboard/turns", async (req, res, next) => {
  try {
    res.json(await repository.getAvailableDashboardTurns(req.session.userId!));
  } catch (error) {
    next(error);
  }
});

dashboardRouter.get("/dashboard/current", async (req, res, next) => {
  try {
    const gameTurn = req.query.game_turn === undefined
      ? undefined
      : z.coerce.number().int().nonnegative().parse(req.query.game_turn);
    const scenarioId = req.query.scenario_id === undefined
      ? undefined
      : z.coerce.number().int().positive().transform(String).parse(req.query.scenario_id);
    const rows = await repository.getCurrentDashboard(req.session.userId!, gameTurn, scenarioId);
    // Le pré-calcul ne ralentit pas la Vue générale : seule la mise en file
    // et l'écriture du marqueur de réveil sont attendues avant la réponse.
    if (gameTurn === undefined) {
      // La mise en file et le marqueur KV sont assurés avant la réponse ; le
      // calcul lui-même reste différé et ne bloque pas la Vue générale.
      const historyQueue = await schedulePlayerHistoryCacheWorker(req.session.userId!, scenarioId, "prefetch");
      if (historyQueue.pending) res.setHeader("X-Tablanathas-History-Queue-Pending", historyQueue.nextWakeAt && historyQueue.nextWakeAt > Date.now() ? String(Math.ceil(historyQueue.nextWakeAt)) : "1");
    }
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

dashboardRouter.get("/rankings/technology", async (_req, res, next) => {
  try {
    res.json(await repository.getTechnologyRanking());
  } catch (error) {
    next(error);
  }
});

dashboardRouter.get("/rankings/economic", async (req, res, next) => {
  try {
    res.json(await repository.getEconomicRanking(req.session.userId!));
  } catch (error) {
    next(error);
  }
});

dashboardRouter.get(["/players", "/dashboard/players"], async (_req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await repository.getPlayers());
  } catch (error) {
    next(error);
  }
});

dashboardRouter.get("/players/:id/details", async (req, res, next) => {
  try {
    const id = z.coerce.number().int().positive().transform(String).parse(req.params.id);
    const gameTurn = req.query.game_turn === undefined
      ? undefined
      : z.coerce.number().int().nonnegative().parse(req.query.game_turn);
    const scenarioId = req.query.scenario_id === undefined
      ? undefined
      : z.coerce.number().int().positive().transform(String).parse(req.query.scenario_id);
    res.setHeader("Cache-Control", "no-store");
    const userId = req.session.userId!;
    const detail = await getPlayerDetail(userId, id, gameTurn, scenarioId);
    // Enregistrer la priorité et le marqueur KV avant la réponse. Le calcul
    // reste en arrière-plan ; seule la mise en file est attendue ici.
    const historyQueue = await schedulePlayerHistoryCacheWorker(userId, scenarioId, "interactive");
    if (historyQueue.pending) res.setHeader("X-Tablanathas-History-Queue-Pending", historyQueue.nextWakeAt && historyQueue.nextWakeAt > Date.now() ? String(Math.ceil(historyQueue.nextWakeAt)) : "1");
    res.json(detail);
  } catch (error) {
    next(error);
  }
});

dashboardRouter.put("/players/:id/settings", async (req, res, next) => {
  try {
    const id = z.coerce.number().int().positive().transform(String).parse(req.params.id);
    const input = z.object({
      scenario_id: z.coerce.number().int().positive().transform(String),
      base_game_turn: z.coerce.number().int().nonnegative(),
      population_in_economy_pct: z.coerce.number().min(0).max(100),
      agricultural_zones: z.coerce.number().int().nonnegative(),
      habitable_zones: z.coerce.number().int().nonnegative(),
      industrial_zones: z.coerce.number().int().nonnegative(),
      commercial_zones: z.coerce.number().int().nonnegative(),
      budget_200_enabled: z.boolean(),
      dense_residential_zones_enabled: z.boolean(),
      social_integration_pact_enabled: z.boolean(),
      reduced_holidays_enabled: z.boolean(),
      forest_exploitation_enabled: z.boolean(),
      industrial_zone_housing_enabled: z.boolean(),
      tech_sup_cohesion_level: z.coerce.number().int().min(0).max(2_147_483_647),
      tech_sup_productivity_level: z.coerce.number().int().min(0).max(2_147_483_647),
      tech_sup_profit_level: z.coerce.number().int().min(0).max(2_147_483_647),
      industry_pillar_bonus_i_count: z.coerce.number().int().min(0).max(1).default(0),
      industry_pillar_bonus_ii_count: z.coerce.number().int().min(0).max(1).default(0),
      industry_pillar_bonus_iii_count: z.coerce.number().int().min(0).max(1).default(0),
      commerce_pillar_bonus_i_count: z.coerce.number().int().min(0).max(1).default(0),
      commerce_pillar_bonus_ii_count: z.coerce.number().int().min(0).max(1).default(0),
      pillar_bonuses_customized: z.boolean().default(false),
    }).parse(req.body);
    res.json({ settings: await savePlayerSettings(req.session.userId!, id, input) });
  } catch (error) {
    next(error);
  }
});

dashboardRouter.put("/players/:id/note", async (req, res, next) => {
  try {
    const id = z.coerce.number().int().positive().transform(String).parse(req.params.id);
    const { note, scenario_id: scenarioId } = z.object({
      note: z.string().max(1000),
      scenario_id: z.coerce.number().int().positive().transform(String),
    }).parse(req.body);
    res.json(await savePlayerCountryNote(req.session.userId!, id, scenarioId, note));
  } catch (error) {
    next(error);
  }
});

dashboardRouter.delete("/players/:id/settings", async (req, res, next) => {
  try {
    const id = z.coerce.number().int().positive().transform(String).parse(req.params.id);
    const scenarioId = z.coerce.number().int().positive().transform(String).parse(req.query.scenario_id);
    res.json(await resetPlayerSettings(req.session.userId!, id, scenarioId));
  } catch (error) {
    next(error);
  }
});

// Ancienne route : les hypothèses par tour ont été remplacées par des paramètres permanents.
dashboardRouter.put("/players/:id/overrides", (_req, res) => {
  return res.status(410).json({
    error: "Les paramètres de joueur sont désormais enregistrés durablement via /settings.",
  });
});

dashboardRouter.get("/players/:id/history", async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    const id = z.coerce.number().int().positive().parse(req.params.id);
    const scenarioId = req.query.scenario_id === undefined
      ? undefined
      : z.coerce.number().int().positive().transform(String).parse(req.query.scenario_id);
    const result = await getCachedPlayerHistory(req.session.userId!, id, scenarioId);
    if (result.status === "ready") {
      return res.json(result.points);
    }
    if (result.status === "failed") {
      return res.status(503).json({ status: "failed", error: result.message, attempts: result.attempts });
    }
    if (result.should_schedule) {
      const historyQueue = await schedulePlayerHistoryCacheWorker(req.session.userId!, scenarioId, "interactive");
      if (historyQueue.pending) res.setHeader("X-Tablanathas-History-Queue-Pending", historyQueue.nextWakeAt && historyQueue.nextWakeAt > Date.now() ? String(Math.ceil(historyQueue.nextWakeAt)) : "1");
    }
    return res.status(202).json({
      status: "pending",
      retry_after_ms: result.retry_after_ms,
    });
  } catch (error) {
    next(error);
  }
});

dashboardRouter.post("/players/:id/history/retry", async (req, res, next) => {
  try {
    z.coerce.number().int().positive().parse(req.params.id);
    const scenarioId = req.body?.scenario_id === undefined
      ? undefined
      : z.coerce.number().int().positive().transform(String).parse(req.body.scenario_id);
    const historyQueue = await schedulePlayerHistoryCacheWorker(req.session.userId!, scenarioId, "interactive", true);
    if (historyQueue.pending) res.setHeader("X-Tablanathas-History-Queue-Pending", historyQueue.nextWakeAt && historyQueue.nextWakeAt > Date.now() ? String(Math.ceil(historyQueue.nextWakeAt)) : "1");
    return res.status(202).json({ status: "pending" });
  } catch (error) {
    next(error);
  }
});

dashboardRouter.get("/parameters", async (_req, res, next) => {
  try {
    res.json(await repository.getParameters());
  } catch (error) {
    next(error);
  }
});

// Important : l'ancien endpoint modifiait game_player_parameters, partagé par tous.
// On le désactive jusqu'à ce que l'édition passe par user_scenarios et leurs overrides privés.
dashboardRouter.put("/parameters/:playerId", (_req, res) => {
  return res.status(410).json({
    error: "Cette modification est temporairement désactivée : les paramètres doivent être enregistrés dans un scénario privé.",
  });
});
