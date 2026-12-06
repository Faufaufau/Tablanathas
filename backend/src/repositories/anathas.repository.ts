import { pool } from "../db.js";

export async function listAnathasSnapshotRuns(limit = 30) {
  const result = await pool.query(
    `SELECT snapshot_id, schedule_key, scheduled_local_at, scheduled_for, snapshot_phase,
            game_turn, status, expected_country_count, captured_country_count,
            details_failed_count, failures, error_message, attempt_count,
            started_at, completed_at, created_at
     FROM public.anathas_snapshot_runs
     ORDER BY scheduled_for DESC
     LIMIT $1`,
    [Math.min(100, Math.max(1, Math.trunc(limit)))],
  );
  return result.rows;
}

export async function getAnathasSnapshotById(snapshotId: string) {
  const runResult = await pool.query(
    `SELECT snapshot_id, schedule_key, scheduled_local_at, scheduled_for, snapshot_phase,
            game_turn, status, expected_country_count, captured_country_count,
            details_failed_count, failures, error_message, attempt_count,
            started_at, completed_at
     FROM public.anathas_snapshot_runs
     WHERE snapshot_id = $1 AND status = 'completed'
     LIMIT 1`,
    [snapshotId],
  );
  const run = runResult.rows[0] ?? null;
  if (!run) return { run: null, countries: [] };

  const countryResult = await pool.query(
    `WITH baseline_run AS (
       SELECT snapshot_id
       FROM public.anathas_snapshot_runs
       WHERE game_turn = $2
         AND snapshot_phase = 'start'
         AND status = 'completed'
       ORDER BY completed_at DESC, snapshot_id DESC
       LIMIT 1
     )
     SELECT
       c.country_id, c.player_id, c.country_name, c.ruler_name, c.particule,
       c.rank, c.score, c.registered_timestamp, c.seniority_cycles, c.population,
       c.happiness, c.land_size, c.habitable_regions, c.total_zones, c.habitable_zones,
       c.agricultural_zones, c.pollution, c.carbon_credits,
       c.agriculture_tech, c.industry_tech, c.commerce_tech, c.research_points,
       c.education_primary_ratio, c.education_secondary_ratio, c.education_higher_ratio,
       c.education_primary_pct, c.education_secondary_pct, c.education_higher_pct,
       c.alliance_id, c.alliance_name, c.alliance_status, c.alliance_game_id,
       c.wonder_type, c.wonder_score, c.gms_multiplier, c.science_wonder_multiplier,
       c.gmh_multiplier, c.economic_wonder_multiplier, c.research_funding_multiplier,
       c.research_budget_estimate_billion, c.military_status, c.military_victories,
       c.military_defeats, c.is_on_vacation, c.vacation_until, c.captured_at,
       c.description, c.raw_details, c.details_synced_at,
       baseline.snapshot_id AS baseline_snapshot_id,
       CASE WHEN baseline.snapshot_id IS NULL THEN NULL ELSE c.score - baseline.score END AS delta_score,
       CASE WHEN baseline.snapshot_id IS NULL THEN NULL ELSE c.population - baseline.population END AS delta_population,
       CASE WHEN baseline.snapshot_id IS NULL THEN NULL ELSE c.research_points - baseline.research_points END AS delta_research_points,
       CASE WHEN baseline.snapshot_id IS NULL THEN NULL ELSE c.agriculture_tech - baseline.agriculture_tech END AS delta_agriculture_tech,
       CASE WHEN baseline.snapshot_id IS NULL THEN NULL ELSE c.industry_tech - baseline.industry_tech END AS delta_industry_tech,
       CASE WHEN baseline.snapshot_id IS NULL THEN NULL ELSE c.commerce_tech - baseline.commerce_tech END AS delta_commerce_tech
     FROM public.anathas_country_snapshots c
     LEFT JOIN baseline_run br ON true
     LEFT JOIN public.anathas_country_snapshots baseline
       ON baseline.snapshot_id = br.snapshot_id AND baseline.country_id = c.country_id
     WHERE c.snapshot_id = $1
     ORDER BY c.rank NULLS LAST, c.country_name`,
    [snapshotId, run.game_turn],
  );
  return { run, countries: countryResult.rows };
}

export async function getLatestAnathasSnapshot() {
  const runResult = await pool.query<{ snapshot_id: string }>(
    `SELECT snapshot_id
     FROM public.anathas_snapshot_runs
     WHERE status = 'completed'
     ORDER BY completed_at DESC NULLS LAST, snapshot_id DESC
     LIMIT 1`,
  );
  const snapshotId = runResult.rows[0]?.snapshot_id;
  return snapshotId ? getAnathasSnapshotById(snapshotId) : { run: null, countries: [] };
}

/**
 * Retourne la dernière fiche historisée d'un pays depuis la dernière capture complète.
 * `raw_details` reste disponible ici pour l'affichage des champs API qui ne nécessitent
 * pas encore de colonne dédiée, sans alourdir la réponse du classement complet.
 */
export async function getLatestAnathasCountrySnapshot(countryId: string) {
  const result = await pool.query(
    `SELECT current_country.*, run.game_turn, run.snapshot_phase,
            run.scheduled_local_at, run.completed_at
     FROM public.anathas_country_snapshots AS current_country
     JOIN public.anathas_snapshot_runs AS run
       ON run.snapshot_id = current_country.snapshot_id
     WHERE current_country.country_id = $1
       AND run.status = 'completed'
     ORDER BY run.completed_at DESC NULLS LAST, run.snapshot_id DESC
     LIMIT 1`,
    [countryId],
  );
  return result.rows[0] ?? null;
}

export type GlobalGemStatsInput = {
  turn: number;
  timestamp: number | null;
  stats: Record<string, string | number | null>;
};

export async function saveAnathasGlobalGemStats(input: GlobalGemStatsInput) {
  const result = await pool.query(
    `INSERT INTO public.anathas_global_gem_stats (
       game_id, game_turn, source_timestamp,
       amethyst, emerald, onyx, gold, platinum, ruby, sapphire, topaz, captured_at
     )
     SELECT gs.game_id, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now()
     FROM public.anathas_game_state gs
     WHERE gs.singleton = true AND gs.game_id IS NOT NULL
     ON CONFLICT (game_id, game_turn) DO UPDATE SET
       source_timestamp = EXCLUDED.source_timestamp,
       amethyst = EXCLUDED.amethyst, emerald = EXCLUDED.emerald,
       onyx = EXCLUDED.onyx, gold = EXCLUDED.gold, platinum = EXCLUDED.platinum,
       ruby = EXCLUDED.ruby, sapphire = EXCLUDED.sapphire, topaz = EXCLUDED.topaz,
       captured_at = now()
     RETURNING game_id, game_turn, source_timestamp, amethyst, emerald, onyx,
               gold, platinum, ruby, sapphire, topaz, captured_at`,
    [
      input.turn, input.timestamp,
      input.stats.sum_mmerv_jade, input.stats.sum_mmerv_emer,
      input.stats.sum_mmerv_onyx, input.stats.sum_mmerv_gold,
      input.stats.sum_mmerv_silv, input.stats.sum_mmerv_ruby,
      input.stats.sum_mmerv_saph, input.stats.sum_mmerv_topa,
    ],
  );
  if ((result.rowCount ?? 0) === 0) {
    throw new Error("Impossible d'archiver les pierres : aucun jeu Anathas n'est configuré dans anathas_game_state.");
  }
  return result;
}

export async function getStoredAnathasGlobalGemStatsTurns(): Promise<number[]> {
  const result = await pool.query<{ game_turn: number }>(
    `SELECT gems.game_turn
     FROM public.anathas_global_gem_stats gems
     JOIN public.anathas_game_state gs ON gs.singleton = true AND gs.game_id = gems.game_id
     WHERE gems.amethyst IS NOT NULL AND gems.emerald IS NOT NULL
       AND gems.onyx IS NOT NULL AND gems.gold IS NOT NULL
       AND gems.platinum IS NOT NULL AND gems.ruby IS NOT NULL
       AND gems.sapphire IS NOT NULL AND gems.topaz IS NOT NULL
     ORDER BY gems.game_turn ASC`,
  );
  return (result.rows as Array<{ game_turn: number }>).map((row) => Number(row.game_turn)).filter((turn) => Number.isInteger(turn));
}

export async function hasAnathasGlobalGemStats(gameTurn: number) {
  const result = await pool.query(
    `SELECT 1
     FROM public.anathas_global_gem_stats gems
     JOIN public.anathas_game_state gs ON gs.singleton = true AND gs.game_id = gems.game_id
     WHERE gems.game_turn = $1
       AND gems.amethyst IS NOT NULL AND gems.emerald IS NOT NULL
       AND gems.onyx IS NOT NULL AND gems.gold IS NOT NULL
       AND gems.platinum IS NOT NULL AND gems.ruby IS NOT NULL
       AND gems.sapphire IS NOT NULL AND gems.topaz IS NOT NULL
     LIMIT 1`,
    [gameTurn],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function getAnathasGlobalGemStatsHistory(limit = 300) {
  const result = await pool.query(
    `SELECT gems.game_turn, gems.source_timestamp, gems.amethyst, gems.emerald, gems.onyx,
            gems.gold, gems.platinum, gems.ruby, gems.sapphire, gems.topaz, gems.captured_at
     FROM public.anathas_global_gem_stats gems
     JOIN public.anathas_game_state gs ON gs.singleton = true AND gs.game_id = gems.game_id
     ORDER BY gems.game_turn DESC LIMIT $1`,
    [Math.min(1000, Math.max(1, Math.trunc(limit)))],
  );
  return result.rows.reverse();
}
