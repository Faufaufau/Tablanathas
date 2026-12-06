import type { PoolClient } from 'pg'
import { pool } from '../db.js'
import {
  simulateWar,
  WAR_SIMULATION_ENGINE_VERSION,
  type WarBattleInput,
  type WarBlazons,
} from '../services/war-simulator.js'

function httpError(message: string, statusCode: number): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode })
}

function asNumber(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function mapBattleInput(row: Record<string, unknown>): WarBattleInput {
  const readBlazons = (side: 'attacker' | 'defender'): WarBlazons => ({
    attack: asNumber(row[`${side}_attack`]),
    defense: asNumber(row[`${side}_defense`]),
    conquest: asNumber(row[`${side}_conquest`]),
    protection: asNumber(row[`${side}_protection`]),
    elimination: asNumber(row[`${side}_elimination`]),
    survival: asNumber(row[`${side}_survival`]),
  })
  return {
    battleNumber: asNumber(row.battle_number),
    attacker: { soldiers: asNumber(row.attacker_soldiers), blazons: readBlazons('attacker') },
    defender: { soldiers: asNumber(row.defender_soldiers), blazons: readBlazons('defender') },
  }
}

async function getWarDetailWith(client: PoolClient, userId: string, warId: string) {
  const warResult = await client.query(
    `SELECT w.war_id, w.game_id, w.war_name, w.status, w.winner_side, w.end_reason,
            w.created_at, w.updated_at,
            w.attacker_player_id, w.defender_player_id,
            attacker.player_name AS attacker_name,
            defender.player_name AS defender_name
     FROM public.user_wars w
     JOIN public.players attacker ON attacker.player_id = w.attacker_player_id
     JOIN public.players defender ON defender.player_id = w.defender_player_id
     WHERE w.war_id = $1 AND w.user_id = $2`,
    [warId, userId],
  )
  if (!warResult.rows.length) throw httpError('Guerre introuvable.', 404)
  const battlesResult = await client.query(
    `SELECT battle_id, battle_number,
            attacker_soldiers, attacker_attack, attacker_defense, attacker_conquest,
            attacker_protection, attacker_elimination, attacker_survival,
            defender_soldiers, defender_attack, defender_defense, defender_conquest,
            defender_protection, defender_elimination, defender_survival,
            result_json, created_at, updated_at
     FROM public.user_war_battles
     WHERE war_id = $1
     ORDER BY battle_number`,
    [warId],
  )
  const battles = battlesResult.rows.map((row) => {
    const record = row as Record<string, unknown>
    const input = mapBattleInput(record)
    return {
      battle_id: String(record.battle_id),
      battle_number: input.battleNumber,
      attacker: input.attacker,
      defender: input.defender,
      result: record.result_json ?? null,
      created_at: record.created_at,
      updated_at: record.updated_at,
    }
  })
  const war = warResult.rows[0] as Record<string, unknown>
  return {
    ...war,
    attacker_player_id: String(war.attacker_player_id),
    defender_player_id: String(war.defender_player_id),
    battles,
  }
}

export async function getWarCountries(userId: string, scenarioId: string) {
  const scenario = await pool.query<{ game_id: string }>(
    `SELECT game_id FROM public.user_scenarios WHERE scenario_id = $1 AND user_id = $2 LIMIT 1`,
    [scenarioId, userId],
  )
  if (!scenario.rows.length) throw httpError('Scénario introuvable.', 404)
  // Les réserves, la production industrielle et le diviseur militaire reprennent
  // les formules de la feuille « Guerre » du tableur. On ne charge que la dernière
  // capture de chaque pays : aucune reconstruction d'historique n'est nécessaire.
  const countries = await pool.query(
    `WITH scenario_context AS (
       SELECT s.scenario_id, s.game_id,
              COALESCE(gs.default_agricultural_zones_pct, 10)::numeric AS default_agricultural_zones_pct,
              COALESCE(gs.default_habitable_zones_pct, 40)::numeric AS default_habitable_zones_pct,
              COALESCE(gs.default_industrial_zones_pct, 20)::numeric AS default_industrial_zones_pct,
              COALESCE(gs.default_dense_residential_zones_enabled, true) AS default_dense_residential_zones_enabled,
              COALESCE(gs.default_social_integration_pact_enabled, false) AS default_social_integration_pact_enabled,
              COALESCE(gs.default_industrial_zone_housing_enabled, false) AS default_industrial_zone_housing_enabled
       FROM public.user_scenarios s
       LEFT JOIN public.user_game_settings gs
         ON gs.user_id = s.user_id AND gs.game_id = s.game_id
       WHERE s.scenario_id = $2 AND s.user_id = $1
     ), country_source AS (
       SELECT p.player_id, p.player_name, st.game_turn,
              GREATEST(
                CASE WHEN st.habitable_regions IS NOT NULL
                  THEN FLOOR(GREATEST(st.habitable_regions::numeric, 0) / 20000)
                  ELSE GREATEST(COALESCE(st.total_zones, 0)::numeric, 0)
                END,
                0
              ) AS total_zones,
              COALESCE(st.gmh_multiplier, 1)::numeric AS gmh_multiplier,
              LOWER(BTRIM(COALESCE(st.wonder_type, ''))) AS wonder_type,
              COALESCE(ps.agricultural_zones_pct, sc.default_agricultural_zones_pct)::numeric AS agricultural_zones_pct,
              COALESCE(ps.habitable_zones_pct, sc.default_habitable_zones_pct)::numeric AS habitable_zones_pct,
              COALESCE(ps.industrial_zones_pct, sc.default_industrial_zones_pct)::numeric AS industrial_zones_pct,
              COALESCE(ps.dense_residential_zones_enabled, sc.default_dense_residential_zones_enabled) AS dense_residential_zones_enabled,
              COALESCE(ps.social_integration_pact_enabled, sc.default_social_integration_pact_enabled) AS social_integration_pact_enabled,
              COALESCE(ps.industrial_zone_housing_enabled, sc.default_industrial_zone_housing_enabled) AS industrial_zone_housing_enabled,
              COALESCE(ps.tech_sup_cohesion_level, 0)::numeric AS tech_sup_cohesion_level,
              COALESCE(ps.tech_sup_productivity_level, 0)::numeric AS tech_sup_productivity_level
       FROM scenario_context sc
       JOIN public.game_players gp ON gp.game_id = sc.game_id
       JOIN public.players p ON p.player_id = gp.player_id
       LEFT JOIN LATERAL (
         SELECT state.*
         FROM public.player_turn_state state
         WHERE state.game_id = sc.game_id AND state.player_id = gp.player_id
         ORDER BY state.game_turn DESC
         LIMIT 1
       ) st ON true
       LEFT JOIN public.user_scenario_player_settings ps
         ON ps.scenario_id = sc.scenario_id
        AND ps.game_id = sc.game_id
        AND ps.player_id = gp.player_id
     ), habitable AS (
       SELECT source.*,
              LEAST(
                total_zones,
                GREATEST(ROUND(total_zones * habitable_zones_pct / 100), 0)
              ) AS habitable_zones
       FROM country_source source
     ), agricultural AS (
       SELECT habitable.*,
              LEAST(
                GREATEST(total_zones - habitable_zones, 0),
                GREATEST(ROUND(total_zones * agricultural_zones_pct / 100), 0)
              ) AS agricultural_zones
       FROM habitable
     ), industrial AS (
       SELECT agricultural.*,
              GREATEST(
                LEAST(
                  GREATEST(total_zones - habitable_zones - agricultural_zones, 0),
                  GREATEST(ROUND(total_zones * industrial_zones_pct / 100), 0)
                ),
                0
              ) AS industrial_zones
       FROM agricultural
     ), population_caps AS (
       SELECT industrial.*,
              (
                5000000::numeric
                + gmh_multiplier * habitable_zones * 18000000::numeric
                  * (1
                     + CASE WHEN dense_residential_zones_enabled THEN 0.2::numeric ELSE 0::numeric END
                     + CASE WHEN social_integration_pact_enabled THEN 0.2::numeric ELSE 0::numeric END
                    )
              )
              * (1 + tech_sup_cohesion_level / 100)
              * CASE WHEN wonder_type = 'h#' THEN 1.4::numeric ELSE 1::numeric END
              AS population_floor,
              (
                20000000::numeric
                + industrial_zones * 20000000::numeric
                  * CASE WHEN industrial_zone_housing_enabled THEN 1.4::numeric ELSE 1::numeric END
                  * CASE WHEN wonder_type = 'e#' THEN 2::numeric ELSE 1::numeric END
              ) AS industrial_population_cap,
              CASE WHEN wonder_type = 'g#' THEN 66.25::numeric ELSE 132.5::numeric END AS soldier_material_divisor
       FROM industrial
     ), capacities AS (
       SELECT population_caps.*,
              (400 + 5 * 400)::numeric * (1 + industrial_zones) AS industrial_reserve_capacity_mt,
              (
                LEAST(population_floor * 1.6, industrial_population_cap)
                * 20
                * (1 + 1.5 * tech_sup_productivity_level / 100)
                * 3
                * (1 + SQRT(GREATEST(
                    industrial_population_cap / NULLIF(population_floor * 1.6, 0) - 1,
                    0
                  )) / 3)
              ) / 1000000::numeric AS industry_material_productivity
       FROM population_caps
     )
     SELECT player_id, player_name,
            CASE WHEN game_turn IS NULL THEN NULL ELSE industrial_reserve_capacity_mt END AS industrial_reserve_capacity_mt,
            CASE WHEN game_turn IS NULL THEN NULL ELSE industry_material_productivity END AS industry_material_productivity,
            CASE WHEN game_turn IS NULL THEN NULL ELSE soldier_material_divisor END AS soldier_material_divisor,
            (game_turn IS NOT NULL) AS has_capacity_data
     FROM capacities
     ORDER BY player_name`,
    [userId, scenarioId],
  )
  return {
    game_id: scenario.rows[0].game_id,
    countries: countries.rows.map((row) => ({
      ...row,
      player_id: String(row.player_id),
      industrial_reserve_capacity_mt: row.industrial_reserve_capacity_mt == null ? null : asNumber(row.industrial_reserve_capacity_mt),
      industry_material_productivity: row.industry_material_productivity == null ? null : asNumber(row.industry_material_productivity),
      soldier_material_divisor: row.soldier_material_divisor == null ? null : asNumber(row.soldier_material_divisor),
      has_capacity_data: Boolean(row.has_capacity_data),
    })),
  }
}

export async function getWars(userId: string, scenarioId: string) {
  const scenario = await pool.query<{ game_id: string }>(
    `SELECT game_id FROM public.user_scenarios WHERE scenario_id = $1 AND user_id = $2 LIMIT 1`,
    [scenarioId, userId],
  )
  if (!scenario.rows.length) throw httpError('Scénario introuvable.', 404)
  const staleWars = await pool.query<{ war_id: string }>(
    `SELECT DISTINCT w.war_id
     FROM public.user_wars w
     JOIN public.user_war_battles b ON b.war_id = w.war_id
     WHERE w.user_id = $1 AND w.game_id = $2
       AND b.result_json IS NOT NULL
       AND b.result_json->>'engineVersion' IS DISTINCT FROM $3`,
    [userId, scenario.rows[0].game_id, String(WAR_SIMULATION_ENGINE_VERSION)],
  )
  for (const staleWar of staleWars.rows) {
    await recalculateWarIfOutdated(userId, String(staleWar.war_id))
  }
  const rows = await pool.query(
    `SELECT w.war_id, w.war_name, w.status, w.winner_side, w.end_reason,
            w.created_at, w.updated_at,
            w.attacker_player_id, attacker.player_name AS attacker_name,
            w.defender_player_id, defender.player_name AS defender_name,
            COUNT(b.battle_id)::integer AS battle_count,
            COALESCE((SELECT (b2.result_json->'scoreAfter'->>'attacker')::numeric
                      FROM public.user_war_battles b2 WHERE b2.war_id = w.war_id AND b2.result_json IS NOT NULL
                      ORDER BY b2.battle_number DESC LIMIT 1), 4) AS attacker_score,
            COALESCE((SELECT (b2.result_json->'scoreAfter'->>'defender')::numeric
                      FROM public.user_war_battles b2 WHERE b2.war_id = w.war_id AND b2.result_json IS NOT NULL
                      ORDER BY b2.battle_number DESC LIMIT 1), 4) AS defender_score,
            COALESCE((SELECT (b2.result_json->'conquestScoreAfter'->>'attacker')::numeric
                      FROM public.user_war_battles b2 WHERE b2.war_id = w.war_id AND b2.result_json IS NOT NULL
                      ORDER BY b2.battle_number DESC LIMIT 1), 0) AS attacker_conquest_score,
            COALESCE((SELECT (b2.result_json->'conquestScoreAfter'->>'defender')::numeric
                      FROM public.user_war_battles b2 WHERE b2.war_id = w.war_id AND b2.result_json IS NOT NULL
                      ORDER BY b2.battle_number DESC LIMIT 1), 0) AS defender_conquest_score
     FROM public.user_wars w
     JOIN public.players attacker ON attacker.player_id = w.attacker_player_id
     JOIN public.players defender ON defender.player_id = w.defender_player_id
     LEFT JOIN public.user_war_battles b ON b.war_id = w.war_id
     WHERE w.user_id = $1 AND w.game_id = $2
     GROUP BY w.war_id, attacker.player_name, defender.player_name
     ORDER BY w.updated_at DESC, w.war_id DESC`,
    [userId, scenario.rows[0].game_id],
  )
  return rows.rows.map((row) => ({
    ...row,
    war_id: String(row.war_id),
    battle_count: Number(row.battle_count),
    attacker_score: asNumber(row.attacker_score),
    defender_score: asNumber(row.defender_score),
    attacker_conquest_score: asNumber(row.attacker_conquest_score),
    defender_conquest_score: asNumber(row.defender_conquest_score),
  }))
}

function storedResultEngineVersion(value: unknown): number | null {
  let parsed = value
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed) as unknown } catch { return null }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const version = Number((parsed as Record<string, unknown>).engineVersion)
  return Number.isFinite(version) ? version : null
}

async function recalculateWarIfOutdated(userId: string, warId: string) {
  const client = await pool.connect()
  try {
    const staleCheck = await client.query(
      `SELECT 1 FROM public.user_war_battles
       WHERE war_id = $1 AND result_json IS NOT NULL
         AND result_json->>'engineVersion' IS DISTINCT FROM $2
       LIMIT 1`,
      [warId, String(WAR_SIMULATION_ENGINE_VERSION)],
    )
    if (!staleCheck.rows.length) return await getWarDetailWith(client, userId, warId)

    await client.query('BEGIN')
    const war = await client.query(
      `SELECT war_id FROM public.user_wars WHERE war_id = $1 AND user_id = $2 FOR UPDATE`,
      [warId, userId],
    )
    if (!war.rows.length) throw httpError('Guerre introuvable.', 404)

    const rowsResult = await client.query(
      `SELECT * FROM public.user_war_battles WHERE war_id = $1 ORDER BY battle_number FOR UPDATE`,
      [warId],
    )
    const rows = rowsResult.rows as Array<Record<string, unknown>>
    const hasOutdatedResults = rows.some((row) => row.result_json != null
      && storedResultEngineVersion(row.result_json) !== WAR_SIMULATION_ENGINE_VERSION)
    if (hasOutdatedResults) {
      // Les anciennes guerres sont recalculées avec les règles courantes à
      // leur première ouverture, sans modifier la date de dernière édition.
      await recalculateWarWith(client, userId, warId, rows, false)
    }

    const detail = await getWarDetailWith(client, userId, warId)
    await client.query('COMMIT')
    return detail
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

export async function getWarDetail(userId: string, warId: string) {
  return recalculateWarIfOutdated(userId, warId)
}

export async function createWar(
  userId: string,
  input: { scenarioId: string; warName: string; attackerPlayerId: string; defenderPlayerId: string },
) {
  if (input.attackerPlayerId === input.defenderPlayerId) {
    throw httpError('L’attaquant et le défenseur doivent être deux pays différents.', 400)
  }
  const client = await pool.connect()
  let warId = ''
  try {
    await client.query('BEGIN')
    const scenario = await client.query<{ game_id: string }>(
      `SELECT game_id FROM public.user_scenarios WHERE scenario_id = $1 AND user_id = $2 FOR SHARE`,
      [input.scenarioId, userId],
    )
    if (!scenario.rows.length) throw httpError('Scénario introuvable.', 404)
    const gameId = scenario.rows[0].game_id
    const membership = await client.query(
      `SELECT player_id FROM public.game_players
       WHERE game_id = $1 AND player_id = ANY($2::bigint[])`,
      [gameId, [input.attackerPlayerId, input.defenderPlayerId]],
    )
    if (membership.rows.length !== 2) throw httpError('L’un des pays sélectionnés ne fait pas partie de cette partie.', 400)
    const created = await client.query<{ war_id: string }>(
      `INSERT INTO public.user_wars
         (user_id, game_id, war_name, attacker_player_id, defender_player_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING war_id`,
      [userId, gameId, input.warName, input.attackerPlayerId, input.defenderPlayerId],
    )
    warId = created.rows[0].war_id
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
  return getWarDetail(userId, warId)
}

export type NewWarBattleInput = {
  attacker: { soldiers: number; blazons: WarBlazons }
  defender: { soldiers: number; blazons: WarBlazons }
}

const BATTLE_INPUT_COLUMNS = [
  'attacker_soldiers', 'attacker_attack', 'attacker_defense', 'attacker_conquest',
  'attacker_protection', 'attacker_elimination', 'attacker_survival',
  'defender_soldiers', 'defender_attack', 'defender_defense', 'defender_conquest',
  'defender_protection', 'defender_elimination', 'defender_survival',
]

function battleInputValues(input: NewWarBattleInput): number[] {
  return [
    input.attacker.soldiers, input.attacker.blazons.attack, input.attacker.blazons.defense,
    input.attacker.blazons.conquest, input.attacker.blazons.protection,
    input.attacker.blazons.elimination, input.attacker.blazons.survival,
    input.defender.soldiers, input.defender.blazons.attack, input.defender.blazons.defense,
    input.defender.blazons.conquest, input.defender.blazons.protection,
    input.defender.blazons.elimination, input.defender.blazons.survival,
  ]
}

async function recalculateWarWith(
  client: PoolClient,
  userId: string,
  warId: string,
  rows: Array<Record<string, unknown>>,
  touchUpdatedAt = true,
) {
  const inputs = rows.map((row) => mapBattleInput(row))
  const simulation = simulateWar(inputs)
  const resultsByNumber = new Map(simulation.battles.map((result) => [result.battleNumber, result]))
  for (const row of rows) {
    const battleNumber = asNumber(row.battle_number)
    const result = resultsByNumber.get(battleNumber) ?? null
    await client.query(
      `UPDATE public.user_war_battles
       SET result_json = $3::jsonb${touchUpdatedAt ? ', updated_at = now()' : ''}
       WHERE battle_id = $1 AND war_id = $2`,
      [row.battle_id, warId, result ? JSON.stringify(result) : null],
    )
  }
  await client.query(
    `UPDATE public.user_wars
     SET status = $3, winner_side = $4, end_reason = $5${touchUpdatedAt ? ', updated_at = now()' : ''}
     WHERE war_id = $1 AND user_id = $2`,
    [warId, userId, simulation.status, simulation.winnerSide, simulation.endReason],
  )
}

export async function addWarBattle(userId: string, warId: string, input: NewWarBattleInput) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const war = await client.query<{ status: string }>(
      `SELECT status FROM public.user_wars WHERE war_id = $1 AND user_id = $2 FOR UPDATE`,
      [warId, userId],
    )
    if (!war.rows.length) throw httpError('Guerre introuvable.', 404)
    if (war.rows[0].status !== 'active') throw httpError('Cette guerre est terminée. Modifie une bataille existante pour recalculer son déroulement.', 409)

    const priorRows = await client.query(
      `SELECT * FROM public.user_war_battles WHERE war_id = $1 ORDER BY battle_number FOR UPDATE`,
      [warId],
    )
    const battleNumber = priorRows.rows.length + 1
    if (battleNumber > 8) throw httpError('Cette guerre a déjà atteint sa huitième bataille.', 409)

    const values = battleInputValues(input)
    const placeholders = values.map((_, index) => `$${index + 3}`)
    await client.query(
      `INSERT INTO public.user_war_battles (war_id, battle_number, ${BATTLE_INPUT_COLUMNS.join(', ')})
       VALUES ($1, $2, ${placeholders.join(', ')})`,
      [warId, battleNumber, ...values],
    )
    const allRows = await client.query(
      `SELECT * FROM public.user_war_battles WHERE war_id = $1 ORDER BY battle_number FOR UPDATE`,
      [warId],
    )
    await recalculateWarWith(client, userId, warId, allRows.rows as Array<Record<string, unknown>>)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
  return getWarDetail(userId, warId)
}

export async function updateWarBattle(
  userId: string,
  warId: string,
  battleNumber: number,
  input: NewWarBattleInput,
) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const war = await client.query(
      `SELECT war_id FROM public.user_wars WHERE war_id = $1 AND user_id = $2 FOR UPDATE`,
      [warId, userId],
    )
    if (!war.rows.length) throw httpError('Guerre introuvable.', 404)

    const rowsResult = await client.query(
      `SELECT * FROM public.user_war_battles WHERE war_id = $1 ORDER BY battle_number FOR UPDATE`,
      [warId],
    )
    const row = rowsResult.rows.find((item) => asNumber(item.battle_number) === battleNumber)
    if (!row) throw httpError('Bataille introuvable.', 404)

    const values = battleInputValues(input)
    const setClause = BATTLE_INPUT_COLUMNS.map((column, index) => `${column} = $${index + 2}`).join(', ')
    await client.query(
      `UPDATE public.user_war_battles SET ${setClause}, updated_at = now()
       WHERE battle_id = $1 AND war_id = $16`,
      [row.battle_id, ...values, warId],
    )
    const updatedRows = await client.query(
      `SELECT * FROM public.user_war_battles WHERE war_id = $1 ORDER BY battle_number FOR UPDATE`,
      [warId],
    )
    await recalculateWarWith(client, userId, warId, updatedRows.rows as Array<Record<string, unknown>>)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
  return getWarDetail(userId, warId)
}

export async function deleteWarBattle(userId: string, warId: string, battleNumber: number) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const war = await client.query(
      `SELECT war_id FROM public.user_wars WHERE war_id = $1 AND user_id = $2 FOR UPDATE`,
      [warId, userId],
    )
    if (!war.rows.length) throw httpError('Guerre introuvable.', 404)

    const target = await client.query(
      `SELECT battle_id FROM public.user_war_battles
       WHERE war_id = $1 AND battle_number = $2
       FOR UPDATE`,
      [warId, battleNumber],
    )
    if (!target.rows.length) throw httpError('Bataille introuvable.', 404)

    // Supprimer le tour choisi et tout ce qui le suit : les batailles restantes
    // forment donc toujours un historique chronologique sans renumérotation.
    await client.query(
      `DELETE FROM public.user_war_battles
       WHERE war_id = $1 AND battle_number >= $2`,
      [warId, battleNumber],
    )

    const remaining = await client.query(
      `SELECT * FROM public.user_war_battles WHERE war_id = $1 ORDER BY battle_number FOR UPDATE`,
      [warId],
    )
    await recalculateWarWith(client, userId, warId, remaining.rows as Array<Record<string, unknown>>)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
  return getWarDetail(userId, warId)
}

export async function deleteWar(userId: string, warId: string) {
  const result = await pool.query(
    `DELETE FROM public.user_wars WHERE war_id = $1 AND user_id = $2 RETURNING war_id`,
    [warId, userId],
  )
  if (!result.rows.length) throw httpError('Guerre introuvable.', 404)
  return { deleted: true }
}
