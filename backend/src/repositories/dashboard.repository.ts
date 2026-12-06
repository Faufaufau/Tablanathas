import { query } from "../db.js";
import { getUserConfig } from "./config.repository.js";

function normalizeEconomicScenarioLabel(value: unknown): string | null {
  const label = typeof value === "string" ? value.trim() : "";
  if (!label) return null;
  if (/^Guerre(?:\s*\(.*\))?$/i.test(label) || /^Complexe militaro-industriel$/i.test(label)) {
    return "Industrie commerciale (Industrie + Commerce)";
  }
  return label
    .replace(/\s*\+\s*Complexe militaro-industriel/giu, "")
    .replace(/\s+Complexe militaro-industriel/giu, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\(\s*\)/g, "")
    .trim() || null;
}

export async function getDashboardRows(
  userId: string,
  gameTurn?: number,
  allTurns = false,
  playerIdFilter?: number,
  scenarioIdFilter?: string,
  queryExecutor: typeof query = query,
): Promise<Record<string, any>[]> {
  // Le client transmet le scénario déjà chargé par Config. Dans ce cas, ne pas
  // relancer getUserConfig() : cette fonction ouvre une transaction et prend
  // un verrou FOR UPDATE qui n'apporte rien à une simple lecture du dashboard.
  if (!scenarioIdFilter) await getUserConfig(userId);
  const rows = await queryExecutor<Record<string, any>>(`
    WITH selected_scenario AS (
      SELECT s.scenario_id, s.game_id,
             p.mixed_agriculture_industry_agriculture_population_pct,
             p.mixed_agriculture_industry_industry_population_pct,
             p.military_industry_population_pct,
             p.military_commerce_population_pct,
             p.militarized_agro_industry_agriculture_population_pct,
             p.militarized_agro_industry_industry_population_pct,
             p.custom_scenario_enabled,
             p.custom_scenario_name,
             p.custom_agriculture_population_pct,
             p.custom_industry_population_pct,
             p.custom_commerce_population_pct
      FROM public.user_scenarios s
      JOIN public.user_scenario_economic_parameters p USING (scenario_id)
      WHERE s.user_id = $1
        AND (($5::bigint IS NULL AND s.is_default = true)
          OR ($5::bigint IS NOT NULL AND s.scenario_id = $5::bigint))
    ), base_source AS (
      SELECT d.*,
             COALESCE(public.estimate_tech_sup_level(
               st.score, st.population, st.land_size,
               st.agriculture_tech, st.industry_tech, st.commerce_tech,
               st.wonder_score, st.military_victories, st.military_defeats
             ), 0)::numeric AS calc_estimated_tech_sup_level,
             st.happiness AS player_happiness,
             st.land_size AS player_land_size,
             LOWER(BTRIM(COALESCE(st.wonder_type, ''))) AS calc_wonder_type,
             LOWER(BTRIM(COALESCE(st.wonder_type, ''))) = 'e#' AS calc_ultimate_economic_wonder_enabled,
             LOWER(BTRIM(COALESCE(st.wonder_type, ''))) = 'h#' AS calc_ultimate_humanist_wonder_enabled,
             LOWER(BTRIM(COALESCE(st.wonder_type, ''))) = 'g#' AS calc_ultimate_warrior_wonder_enabled,
             CASE WHEN LOWER(BTRIM(COALESCE(st.wonder_type, ''))) = 'g#'
               THEN 66.25::numeric ELSE 132.5::numeric END AS calc_soldier_material_divisor,
             COALESCE(settings.happiness_trigger_enabled, true) AS happiness_trigger_enabled,
             COALESCE(settings.happiness_trigger_threshold, 80)::numeric AS happiness_trigger_threshold,
             GREATEST(CASE WHEN st.habitable_regions IS NOT NULL
               THEN FLOOR(GREATEST(st.habitable_regions::numeric, 0) / 20000)
               ELSE GREATEST(COALESCE(d.total_zones, 0)::numeric, 0)
             END, 0) AS calc_total_zones,
             COALESCE(ps.agricultural_zones_pct, settings.default_agricultural_zones_pct, 10)::numeric AS calc_agricultural_zones_pct,
             COALESCE(ps.habitable_zones_pct, settings.default_habitable_zones_pct, 40)::numeric AS calc_habitable_zones_pct,
             COALESCE(ps.industrial_zones_pct, settings.default_industrial_zones_pct, 20)::numeric AS calc_industrial_zones_pct,
             COALESCE(ps.commercial_zones_pct, settings.default_commercial_zones_pct, 30)::numeric AS calc_commercial_zones_pct,
             COALESCE(ps.population_in_economy_pct, settings.population_in_economy_pct, 80)::numeric AS calc_population_in_economy_pct,
             COALESCE(ps.budget_200_enabled, settings.default_budget_200_enabled, false) AS calc_budget_200_enabled,
             COALESCE(ps.dense_residential_zones_enabled, settings.default_dense_residential_zones_enabled, true) AS calc_dense_residential_zones_enabled,
             COALESCE(ps.social_integration_pact_enabled, settings.default_social_integration_pact_enabled, false) AS calc_social_integration_pact_enabled,
             COALESCE(ps.reduced_holidays_enabled, settings.default_reduced_holidays_enabled, false) AS calc_reduced_holidays_enabled,
             COALESCE(ps.forest_exploitation_enabled, settings.default_forest_exploitation_enabled, false) AS calc_forest_exploitation_enabled,
             COALESCE(ps.industrial_zone_housing_enabled, settings.default_industrial_zone_housing_enabled, false) AS calc_industrial_zone_housing_enabled,
             COALESCE(ps.tech_sup_cohesion_level, 0)::numeric AS calc_tech_sup_cohesion_level,
             COALESCE(ps.tech_sup_productivity_level, 0)::numeric AS calc_tech_sup_productivity_level,
             COALESCE(ps.tech_sup_profit_level, 0)::numeric AS calc_tech_sup_profit_level,
             pillars_stage3.industry_i::numeric AS calc_industry_pillar_bonus_i_count,
             pillars_stage2.industry_ii::numeric AS calc_industry_pillar_bonus_ii_count,
             pillars_stage3.industry_iii::numeric AS calc_industry_pillar_bonus_iii_count,
             pillars_stage3.commerce_i::numeric AS calc_commerce_pillar_bonus_i_count,
             pillars_stage2.commerce_ii::numeric AS calc_commerce_pillar_bonus_ii_count,
             (0.10::numeric
               + 0.30::numeric * pillars_stage3.industry_i
               + 0.60::numeric * pillars_stage2.industry_ii
               + 0.90::numeric * pillars_stage3.industry_iii
             ) AS calc_industry_revenue_multiplier,
             (0.10::numeric
               + 0.45::numeric * pillars_stage3.commerce_i
               + 0.90::numeric * pillars_stage2.commerce_ii
             ) AS calc_commerce_revenue_multiplier,
             (1 + COALESCE(ps.tech_sup_cohesion_level, 0)::numeric / 100) AS calc_cohesion_population_multiplier,
             (1 + 1.5 * COALESCE(ps.tech_sup_productivity_level, 0)::numeric / 100) AS calc_industry_productivity_multiplier,
             (1 + COALESCE(ps.tech_sup_profit_level, 0)::numeric / 25) AS calc_commerce_profit_multiplier,
             CASE WHEN COALESCE(ps.reduced_holidays_enabled, settings.default_reduced_holidays_enabled, false) THEN 1.3::numeric ELSE 1.0::numeric END AS calc_industry_commerce_gross_multiplier,
             CASE WHEN COALESCE(ps.forest_exploitation_enabled, settings.default_forest_exploitation_enabled, false) THEN 1.4::numeric ELSE 1.0::numeric END AS calc_forest_exploitation_multiplier,
             CASE WHEN COALESCE(ps.dense_residential_zones_enabled, settings.default_dense_residential_zones_enabled, true) THEN 1.2::numeric ELSE 1.0::numeric END AS calc_dense_residential_multiplier,
             CASE WHEN COALESCE(ps.social_integration_pact_enabled, settings.default_social_integration_pact_enabled, false) THEN 1.2::numeric ELSE 1.0::numeric END AS calc_social_integration_multiplier,
             CASE WHEN COALESCE(ps.industrial_zone_housing_enabled, settings.default_industrial_zone_housing_enabled, false) THEN 1.4::numeric ELSE 1.0::numeric END AS calc_industrial_housing_multiplier,
             CASE WHEN COALESCE(ps.budget_200_enabled, settings.default_budget_200_enabled, false)
               THEN 1.15::numeric ELSE 1.0::numeric END AS calc_budget_productivity_multiplier,
             COALESCE(
               NULLIF(st.research_budget_estimate_billion, 0),
               NULLIF(d.research_budget_estimate_billion, 0),
               NULLIF(
                 POWER(GREATEST(COALESCE(d.research_points, 0), 0), 4)
                 * POWER(GREATEST(
                     COALESCE(d.agriculture_tech, 0) * 10
                     + COALESCE(d.industry_tech, 0) * 20
                     + COALESCE(d.commerce_tech, 0) * 30, 0
                   ), 0.11) / 195000000::numeric,
                 0
               )
             ) AS calc_research_budget_estimate_billion,
             sc.scenario_id AS calc_scenario_id,
             sc.mixed_agriculture_industry_agriculture_population_pct,
             sc.mixed_agriculture_industry_industry_population_pct,
             sc.military_industry_population_pct,
             sc.military_commerce_population_pct,
             sc.militarized_agro_industry_agriculture_population_pct,
             sc.militarized_agro_industry_industry_population_pct,
             sc.custom_scenario_enabled,
             sc.custom_scenario_name,
             sc.custom_agriculture_population_pct,
             sc.custom_industry_population_pct,
             sc.custom_commerce_population_pct
      FROM public.v_player_dashboard d
      JOIN selected_scenario sc ON sc.game_id = d.game_id
       AND ($3::boolean OR (($2::integer IS NULL AND d.game_turn = d.current_game_turn)
         OR ($2::integer IS NOT NULL AND d.game_turn = $2::integer)))
      LEFT JOIN public.user_game_settings settings
        ON settings.user_id = $1 AND settings.game_id = d.game_id
      LEFT JOIN public.user_scenario_player_settings ps
        ON ps.scenario_id = sc.scenario_id
       AND ps.game_id = d.game_id AND ps.player_id = d.player_id
      LEFT JOIN public.player_turn_state st
        ON st.player_id = d.player_id AND st.game_id = d.game_id AND st.game_turn = d.game_turn
      LEFT JOIN LATERAL (
        SELECT capacities.secondary_capacity,
               capacities.higher_capacity,
               CASE WHEN COALESCE(ps.pillar_bonuses_customized, false)
                 THEN LEAST(1::numeric, COALESCE(ps.industry_pillar_bonus_i_count, 0)::numeric)
                 ELSE LEAST(1::numeric, COALESCE(settings.default_industry_pillar_bonus_i_count, 1)::numeric, capacities.secondary_capacity)
               END AS industry_i,
               CASE WHEN COALESCE(ps.pillar_bonuses_customized, false)
                 THEN LEAST(1::numeric, COALESCE(ps.commerce_pillar_bonus_i_count, 0)::numeric)
                 ELSE LEAST(1::numeric, COALESCE(settings.default_commerce_pillar_bonus_i_count, 1)::numeric, capacities.higher_capacity)
               END AS commerce_i
        FROM (
          SELECT
            ROUND(LEAST(1::numeric, GREATEST(0::numeric, COALESCE(st.education_secondary_ratio, st.education_secondary_pct / 100, 0)::numeric)) * 7)::numeric AS secondary_capacity,
            ROUND(LEAST(1::numeric, GREATEST(0::numeric, COALESCE(st.education_higher_ratio, st.education_higher_pct / 100, 0)::numeric)) * 9)::numeric AS higher_capacity
        ) capacities
      ) pillars_stage1 ON true
      LEFT JOIN LATERAL (
        SELECT pillars_stage1.*,
               CASE WHEN COALESCE(ps.pillar_bonuses_customized, false)
                 THEN LEAST(1::numeric, COALESCE(ps.industry_pillar_bonus_ii_count, 0)::numeric)
                 ELSE LEAST(
                   1::numeric,
                   COALESCE(settings.default_industry_pillar_bonus_ii_count, 1)::numeric,
                   FLOOR(GREATEST(pillars_stage1.secondary_capacity - pillars_stage1.industry_i, 0) / 2)
                 )
               END AS industry_ii,
               CASE WHEN COALESCE(ps.pillar_bonuses_customized, false)
                 THEN LEAST(1::numeric, COALESCE(ps.commerce_pillar_bonus_ii_count, 0)::numeric)
                 ELSE LEAST(
                   1::numeric,
                   COALESCE(settings.default_commerce_pillar_bonus_ii_count, 1)::numeric,
                   FLOOR(GREATEST(pillars_stage1.higher_capacity - pillars_stage1.commerce_i, 0) / 2)
                 )
               END AS commerce_ii
      ) pillars_stage2 ON true
      LEFT JOIN LATERAL (
        SELECT pillars_stage2.*,
               CASE WHEN COALESCE(ps.pillar_bonuses_customized, false)
                 THEN LEAST(1::numeric, COALESCE(ps.industry_pillar_bonus_iii_count, 0)::numeric)
                 ELSE LEAST(
                   1::numeric,
                   COALESCE(settings.default_industry_pillar_bonus_iii_count, 1)::numeric,
                   FLOOR(GREATEST(pillars_stage2.secondary_capacity - pillars_stage2.industry_i - 2 * pillars_stage2.industry_ii, 0) / 3)
                 )
               END AS industry_iii
      ) pillars_stage3 ON true
    ), base_habitable AS (
      SELECT b.*,
             LEAST(
               GREATEST(COALESCE(b.calc_total_zones, 0), 0)::numeric,
               GREATEST(
                 ROUND(GREATEST(COALESCE(b.calc_total_zones, 0), 0)::numeric * b.calc_habitable_zones_pct / 100),
                 0
               )::numeric
             ) AS calc_habitable_zones
      FROM base_source b
    ), base_agricultural AS (
      SELECT h.*,
             LEAST(
               GREATEST(COALESCE(h.calc_total_zones, 0), 0)::numeric - h.calc_habitable_zones,
               GREATEST(
                 ROUND(GREATEST(COALESCE(h.calc_total_zones, 0), 0)::numeric * h.calc_agricultural_zones_pct / 100),
                 0
               )::numeric
             ) AS calc_agricultural_zones
      FROM base_habitable h
    ), base_industrial AS (
      SELECT a.*,
             GREATEST(
               LEAST(
                 GREATEST(COALESCE(a.calc_total_zones, 0), 0)::numeric
                   - a.calc_habitable_zones - a.calc_agricultural_zones,
                 GREATEST(
                   ROUND(GREATEST(COALESCE(a.calc_total_zones, 0), 0)::numeric * a.calc_industrial_zones_pct / 100),
                   0
                 )::numeric
               ), 0
             ) AS calc_industrial_zones
      FROM base_agricultural a
    ), base AS (
      SELECT i.*,
             GREATEST(
               LEAST(
                 GREATEST(COALESCE(i.calc_total_zones, 0), 0)::numeric
                   - i.calc_habitable_zones - i.calc_agricultural_zones - i.calc_industrial_zones,
                 GREATEST(
                   ROUND(GREATEST(COALESCE(i.calc_total_zones, 0), 0)::numeric * i.calc_commercial_zones_pct / 100),
                   0
                 )::numeric
               ), 0
             ) AS calc_commercial_zones
      FROM base_industrial i
    ), economics AS (
      SELECT b.*,
             GREATEST(COALESCE(b.population, 0)::numeric, 0)
               * b.calc_population_in_economy_pct / 100 AS calc_economic_population,
             (0.5 + b.calc_agricultural_zones * 0.8) AS calc_agriculture_revenue_multiplier,
             b.agriculture_gross_per_capita * b.calc_forest_exploitation_multiplier AS calc_agriculture_gross_per_capita,
             ROUND(
               b.agriculture_pollution_penalty * b.agriculture_gross_per_capita
               * b.calc_forest_exploitation_multiplier
               * (0.5 + b.calc_agricultural_zones * 0.8) * b.economic_wonder_multiplier
             ) AS calc_agriculture_net_per_capita,
             b.industry_gross_per_capita * b.calc_industry_commerce_gross_multiplier AS calc_industry_gross_per_capita,
             b.commerce_gross_per_capita * b.calc_industry_commerce_gross_multiplier AS calc_commerce_gross_per_capita,
             ROUND(
               b.industry_gross_per_capita * b.calc_industry_revenue_multiplier * b.economic_wonder_multiplier
             ) * b.calc_industry_commerce_gross_multiplier AS calc_industry_net_per_capita,
             ROUND(
               b.commerce_gross_per_capita * b.calc_commerce_revenue_multiplier * b.economic_wonder_multiplier
             ) * b.calc_industry_commerce_gross_multiplier
               * b.calc_commerce_profit_multiplier AS calc_commerce_net_per_capita,
             (5000000 + b.gmh_multiplier * b.calc_habitable_zones * 18000000
                * (1 + CASE WHEN b.calc_dense_residential_zones_enabled THEN 0.2::numeric ELSE 0::numeric END
                     + CASE WHEN b.calc_social_integration_pact_enabled THEN 0.2::numeric ELSE 0::numeric END))
               * b.calc_cohesion_population_multiplier
               * CASE WHEN b.calc_ultimate_humanist_wonder_enabled THEN 1.4::numeric ELSE 1.0::numeric END AS calc_population_floor,
             (20000000 + b.calc_industrial_zones * 20000000 * b.calc_industrial_housing_multiplier
               * CASE WHEN b.calc_ultimate_economic_wonder_enabled THEN 2.0::numeric ELSE 1.0::numeric END) AS calc_industrial_population_cap,
             (5000000 + b.calc_commercial_zones * 30000000
               * CASE WHEN b.calc_ultimate_economic_wonder_enabled THEN 2.0::numeric ELSE 1.0::numeric END) AS calc_commercial_population_cap
      FROM base b
    ), production_metrics AS (
      SELECT e.*,
             (1 + SQRT(GREATEST(
               e.calc_industrial_population_cap / NULLIF(e.calc_population_floor * 0.8, 0) - 1,
               0
             )) / 3) AS calc_industrial_partial_multiplier,
             (1 + SQRT(GREATEST(
               e.calc_commercial_population_cap / NULLIF(e.calc_population_floor * 0.8, 0) - 1,
               0
             )) / 3) AS calc_commercial_partial_multiplier,
             (
               LEAST(e.calc_population_floor * 0.8, e.calc_industrial_population_cap)
               * 20 * e.calc_industry_productivity_multiplier * 3
               * (1 + SQRT(GREATEST(
                   e.calc_industrial_population_cap / NULLIF(e.calc_population_floor * 0.8, 0) - 1,
                   0
                 )) / 3)
             ) / 1000000::numeric AS calc_industry_material_productivity,
             (
               LEAST(e.calc_population_floor * 0.8, e.calc_commercial_population_cap)
               * 30
               * (1 + SQRT(GREATEST(
                   e.calc_commercial_population_cap / NULLIF(e.calc_population_floor * 0.8, 0) - 1,
                   0
                 )) / 3)
             ) / 1000000::numeric AS calc_commerce_commodities_productivity,
             ((1200 + 15 * 400) * (1 + e.calc_commercial_zones))::numeric AS calc_commerce_commodities_max,
             ((400 + 5 * 400) * (1 + e.calc_industrial_zones))::numeric AS calc_industrial_reserve_capacity_mt,
             FLOOR(1000000::numeric * POWER(
               GREATEST(
                 LEAST(e.calc_population_floor * 0.8, e.calc_industrial_population_cap)
                   * 20 * e.calc_industry_productivity_multiplier * 3
                   * (1 + SQRT(GREATEST(
                       e.calc_industrial_population_cap / NULLIF(e.calc_population_floor * 0.8, 0) - 1,
                       0
                     )) / 3) / 1000000::numeric,
                 0
               ) / e.calc_soldier_material_divisor,
               1 / 1.3::numeric
             ))::numeric AS calc_industry_material_soldier_equivalent,
             FLOOR(1000000::numeric * POWER(
               GREATEST((400 + 5 * 400) * (1 + e.calc_industrial_zones), 0) / e.calc_soldier_material_divisor,
               1 / 1.3::numeric
             ))::numeric AS calc_industrial_reserve_max_soldiers
      FROM economics e
    ), scenario_values AS (
      -- Les scénarios mono-branche investissent toute la population retenue par le multiplicateur économique.
      SELECT e.*,
             e.calc_economic_population AS calc_agriculture_productive_population,
             LEAST(e.calc_economic_population, e.calc_industrial_population_cap) AS calc_industry_productive_population,
             LEAST(e.calc_economic_population, e.calc_commercial_population_cap) AS calc_commerce_productive_population,
             ROUND(e.calc_economic_population * e.calc_agriculture_net_per_capita / 1000000000, 1) AS calc_agriculture_scenario_billion,
             ROUND(LEAST(e.calc_economic_population, e.calc_industrial_population_cap) * e.calc_industry_net_per_capita / 1000000000, 1) AS calc_industry_scenario_billion,
             ROUND(LEAST(e.calc_economic_population, e.calc_commercial_population_cap) * e.calc_commerce_net_per_capita / 1000000000, 1) AS calc_commerce_scenario_billion
      FROM production_metrics e
    ), mixed_values AS (
      SELECT v.*,
             ROUND((
               (v.calc_economic_population * v.mixed_agriculture_industry_agriculture_population_pct / 100) * v.calc_agriculture_net_per_capita
               + LEAST(v.calc_economic_population * v.mixed_agriculture_industry_industry_population_pct / 100, v.calc_industrial_population_cap) * v.calc_industry_net_per_capita
             ) / 1000000000, 1) AS calc_mixed_agriculture_industry_billion,
             ROUND((
               LEAST(v.calc_economic_population * v.military_industry_population_pct / 100 * 0.1, v.calc_industrial_population_cap) * v.calc_industry_net_per_capita
               + LEAST(v.calc_economic_population * v.military_commerce_population_pct / 100, v.calc_commercial_population_cap) * v.calc_commerce_net_per_capita
             ) / 1000000000, 1) AS calc_war_billion,
             ROUND((
               (v.calc_economic_population * v.militarized_agro_industry_agriculture_population_pct / 100) * v.calc_agriculture_net_per_capita
               + LEAST(v.calc_economic_population * v.militarized_agro_industry_industry_population_pct / 100 * 0.1, v.calc_industrial_population_cap) * v.calc_industry_net_per_capita
             ) / 1000000000, 1) AS calc_militarized_agro_industry_billion,
             ROUND((
               (v.calc_economic_population * v.custom_agriculture_population_pct / 100) * v.calc_agriculture_net_per_capita
               + LEAST(v.calc_economic_population * v.custom_industry_population_pct / 100, v.calc_industrial_population_cap) * v.calc_industry_net_per_capita
               + LEAST(v.calc_economic_population * v.custom_commerce_population_pct / 100, v.calc_commercial_population_cap) * v.calc_commerce_net_per_capita
             ) / 1000000000, 1) AS calc_custom_scenario_billion,
             (v.population + (v.calc_population_floor - v.population) * 0.2) AS calc_population_after_20pct_floor_move
      FROM scenario_values v
    ), economic_max AS (
      SELECT m.*,
             GREATEST(m.calc_war_billion, m.calc_militarized_agro_industry_billion,
                      m.calc_commerce_scenario_billion, m.calc_mixed_agriculture_industry_billion,
                      m.calc_industry_scenario_billion, m.calc_agriculture_scenario_billion,
                      CASE WHEN m.custom_scenario_enabled THEN m.calc_custom_scenario_billion ELSE NULL END) AS calc_max_economic_potential_billion
      FROM mixed_values m
    ), projected_cost AS (
      SELECT e.*,
             ROUND(
               e.gms_multiplier * (e.education_primary_pct / 100)
                 * (1 + POWER(e.calc_population_after_20pct_floor_move::numeric, 0.4) / 120)
               + e.gms_multiplier * (e.education_secondary_pct / 100)
                 * (5 + POWER(e.calc_population_after_20pct_floor_move::numeric, 0.5) / 230)
               + e.gms_multiplier * (e.education_higher_pct / 100)
                 * (10 + POWER(e.calc_population_after_20pct_floor_move::numeric, 0.7) / 2050)
             ) AS calc_projected_education_cost
      FROM economic_max e
    ), research_adjusted AS (
      SELECT p.*,
             (p.total_tech_points + 50::numeric * p.calc_estimated_tech_sup_level) AS calc_total_tech_points,
             ROUND(
               (p.total_tech_points + 50::numeric * p.calc_estimated_tech_sup_level)
               / NULLIF(p.seniority_turns, 0), 1
             ) AS calc_tech_profitability
      FROM projected_cost p
    ), personalized AS (
      SELECT p.*,
             (p.research_points * p.science_wonder_multiplier * p.calc_budget_productivity_multiplier
                - p.education_cost) AS calc_next_turn_tech_production,
             ROUND(
               (p.calc_total_tech_points
                 + p.research_points * p.science_wonder_multiplier * p.calc_budget_productivity_multiplier
                 - p.education_cost
               ) / (p.seniority_turns + 1), 1
             ) AS calc_projected_profitability,
             CASE
               -- La racine carrée n'est définie que si le budget est strictement positif
               -- et si le potentiel économique est positif ou nul. Dans les autres cas,
               -- la projection est indisponible (NULL), jamais remplacée par un faux 0.
               WHEN p.seniority_turns + 10 > 0
                 AND p.population > 0
                 AND COALESCE(p.calc_research_budget_estimate_billion, 0) > 0
                 AND p.calc_max_economic_potential_billion IS NOT NULL
                 AND p.calc_max_economic_potential_billion >= 0
               THEN ROUND(
                 (
                   p.calc_total_tech_points + (
                     p.research_points * p.science_wonder_multiplier * p.calc_budget_productivity_multiplier
                     - p.calc_projected_education_cost
                   )
                   * SQRT(
                       GREATEST(p.calc_max_economic_potential_billion, 0)
                       / p.calc_research_budget_estimate_billion
                     )
                   * (p.population + (p.calc_population_floor - p.population) * 0.4)
                   / p.population
                   * 0.5 * 10
                 ) / (p.seniority_turns + 10), 1
               )
               ELSE NULL
             END AS calc_profitability_10_turns,
             CASE
               WHEN p.custom_scenario_enabled AND p.calc_custom_scenario_billion = p.calc_max_economic_potential_billion THEN p.custom_scenario_name
               WHEN p.calc_war_billion = p.calc_max_economic_potential_billion THEN 'Industrie commerciale (Industrie + Commerce)'
               WHEN p.calc_militarized_agro_industry_billion = p.calc_max_economic_potential_billion THEN 'Agro-industrie militarisée (Agriculture + Industrie)'
               WHEN p.calc_commerce_scenario_billion = p.calc_max_economic_potential_billion THEN 'Commerce'
               WHEN p.calc_mixed_agriculture_industry_billion = p.calc_max_economic_potential_billion THEN 'Agro-industrie (Agriculture + Industrie)'
               WHEN p.calc_industry_scenario_billion = p.calc_max_economic_potential_billion THEN 'Industrie'
               WHEN p.calc_agriculture_scenario_billion = p.calc_max_economic_potential_billion THEN 'Agriculture'
               ELSE NULL
             END AS calc_economic_best_scenario
      FROM research_adjusted p
    ), ranked AS (
      SELECT p.*,
             CASE WHEN p.calc_tech_profitability IS NULL THEN NULL::bigint
                  ELSE RANK() OVER (PARTITION BY p.game_id, p.game_turn ORDER BY p.calc_tech_profitability DESC NULLS LAST)
             END AS calc_tech_profitability_rank,
             CASE WHEN p.calc_projected_profitability IS NULL THEN NULL::bigint
                  ELSE RANK() OVER (PARTITION BY p.game_id, p.game_turn ORDER BY p.calc_projected_profitability DESC NULLS LAST)
             END AS calc_projected_profitability_rank,
             CASE WHEN p.calc_profitability_10_turns IS NULL THEN NULL
                  ELSE RANK() OVER (PARTITION BY p.game_id, p.game_turn ORDER BY p.calc_profitability_10_turns DESC NULLS LAST)
             END AS calc_profitability_10_turn_rank,
             RANK() OVER (PARTITION BY p.game_id, p.game_turn ORDER BY p.calc_max_economic_potential_billion DESC) AS calc_economic_potential_rank
      FROM personalized p
    )
    SELECT ranked.*, ranked.calc_research_budget_estimate_billion AS snapshot_research_budget_estimate_billion
    FROM ranked
    WHERE ($4::bigint IS NULL OR ranked.player_id = $4::bigint)
    ORDER BY ranked.game_turn, ranked.player_name
  `, [userId, gameTurn ?? null, allTurns, playerIdFilter ?? null, scenarioIdFilter ?? null]);

  return rows.map((row) => {
    const {
      snapshot_research_budget_estimate_billion,
      calc_agricultural_zones,
      calc_habitable_zones,
      calc_total_zones,
      calc_industrial_zones,
      calc_commercial_zones,
      calc_agricultural_zones_pct,
      calc_habitable_zones_pct,
      calc_industrial_zones_pct,
      calc_commercial_zones_pct,
      calc_tech_sup_cohesion_level,
      calc_tech_sup_productivity_level,
      calc_tech_sup_profit_level,
      calc_industry_pillar_bonus_i_count,
      calc_industry_pillar_bonus_ii_count,
      calc_industry_pillar_bonus_iii_count,
      calc_commerce_pillar_bonus_i_count,
      calc_commerce_pillar_bonus_ii_count,
      calc_industry_revenue_multiplier,
      calc_commerce_revenue_multiplier,
      calc_cohesion_population_multiplier,
      calc_industry_productivity_multiplier,
      calc_commerce_profit_multiplier,
      calc_industrial_partial_multiplier,
      calc_commercial_partial_multiplier,
      calc_industry_material_productivity,
      calc_commerce_commodities_productivity,
      calc_commerce_commodities_max,
      calc_industrial_reserve_capacity_mt,
      calc_industry_material_soldier_equivalent,
      calc_industrial_reserve_max_soldiers,
      calc_budget_200_enabled,
      calc_dense_residential_zones_enabled,
      calc_social_integration_pact_enabled,
      calc_reduced_holidays_enabled,
      calc_forest_exploitation_enabled,
      calc_industrial_zone_housing_enabled,
      calc_industry_commerce_gross_multiplier,
      calc_forest_exploitation_multiplier,
      calc_dense_residential_multiplier,
      calc_social_integration_multiplier,
      calc_industrial_housing_multiplier,
      calc_budget_productivity_multiplier,
      calc_next_turn_tech_production,
      calc_projected_profitability,
      calc_tech_profitability_rank,
      calc_projected_profitability_rank,
      calc_research_budget_estimate_billion,
      calc_scenario_id,
      calc_agriculture_revenue_multiplier,
      calc_agriculture_gross_per_capita,
      calc_agriculture_net_per_capita,
      calc_industry_gross_per_capita,
      calc_commerce_gross_per_capita,
      calc_industry_net_per_capita,
      calc_commerce_net_per_capita,
      calc_population_floor,
      calc_wonder_type,
      calc_ultimate_economic_wonder_enabled,
      calc_ultimate_humanist_wonder_enabled,
      calc_ultimate_warrior_wonder_enabled,
      calc_soldier_material_divisor,
      calc_industrial_population_cap,
      calc_commercial_population_cap,
      calc_custom_scenario_billion,
      calc_agriculture_scenario_billion,
      calc_industry_scenario_billion,
      calc_commerce_scenario_billion,
      calc_mixed_agriculture_industry_billion,
      calc_war_billion,
      calc_militarized_agro_industry_billion,
      calc_max_economic_potential_billion,
      calc_profitability_10_turns,
      calc_profitability_10_turn_rank,
      calc_estimated_tech_sup_level,
      calc_total_tech_points,
      calc_tech_profitability,
      calc_economic_potential_rank,
      calc_economic_best_scenario,
      calc_population_after_20pct_floor_move,
      calc_projected_education_cost,
      mixed_agriculture_industry_agriculture_population_pct,
      mixed_agriculture_industry_industry_population_pct,
      military_industry_population_pct,
      military_commerce_population_pct,
      militarized_agro_industry_agriculture_population_pct,
      militarized_agro_industry_industry_population_pct,
      custom_scenario_enabled,
      custom_scenario_name,
      custom_agriculture_population_pct,
      custom_industry_population_pct,
      custom_commerce_population_pct,
      calc_agriculture_productive_population,
      calc_industry_productive_population,
      calc_commerce_productive_population,
      ...dashboard
    } = row;
    // Les deux colonnes de l'ancien modèle restent dans la vue SQL pour compatibilité,
    // mais ne font plus partie des données applicatives.
    delete dashboard.mixed_commerce_industry_scenario_billion;
    delete dashboard.military_mixed_scenario_billion;
    return {
      ...dashboard,
      game_id: row.game_id,
      game_turn: row.game_turn,
      current_game_turn: row.current_game_turn,
      player_id: row.player_id,
      player_name: row.player_name,
      wonder_type: calc_wonder_type || null,
      ultimate_economic_wonder_enabled: calc_ultimate_economic_wonder_enabled,
      ultimate_humanist_wonder_enabled: calc_ultimate_humanist_wonder_enabled,
      ultimate_warrior_wonder_enabled: calc_ultimate_warrior_wonder_enabled,
      soldier_material_divisor: calc_soldier_material_divisor,
      total_zones: calc_total_zones,
      scenario_id: calc_scenario_id,
      total_tech_points: calc_total_tech_points,
      tech_profitability: calc_tech_profitability,
      estimated_tech_sup_level: calc_estimated_tech_sup_level,
      tech_progress_score: 10 * (
        Number(row.agriculture_tech ?? 0)
        + 2 * Number(row.industry_tech ?? 0)
        + 3 * Number(row.commerce_tech ?? 0)
        + 5 * Number(calc_estimated_tech_sup_level ?? 0)
      ),
      player_happiness: row.player_happiness ?? row.happiness ?? null,
      budget_200_enabled: calc_budget_200_enabled,
      budget_productivity_multiplier: calc_budget_productivity_multiplier,
      next_turn_tech_production: calc_next_turn_tech_production,
      projected_profitability: calc_projected_profitability,
      profitability_rank: calc_tech_profitability_rank,
      projected_profitability_rank: calc_projected_profitability_rank,
      agricultural_zones: calc_agricultural_zones,
      habitable_zones: calc_habitable_zones,
      industrial_zones: calc_industrial_zones,
      agricultural_zones_pct: calc_agricultural_zones_pct,
      habitable_zones_pct: calc_habitable_zones_pct,
      industrial_zones_pct: calc_industrial_zones_pct,
      commercial_zones_pct: calc_commercial_zones_pct,
      tech_sup_cohesion_level: calc_tech_sup_cohesion_level,
      tech_sup_productivity_level: calc_tech_sup_productivity_level,
      tech_sup_profit_level: calc_tech_sup_profit_level,
      industry_pillar_bonus_i_count: calc_industry_pillar_bonus_i_count,
      industry_pillar_bonus_ii_count: calc_industry_pillar_bonus_ii_count,
      industry_pillar_bonus_iii_count: calc_industry_pillar_bonus_iii_count,
      commerce_pillar_bonus_i_count: calc_commerce_pillar_bonus_i_count,
      commerce_pillar_bonus_ii_count: calc_commerce_pillar_bonus_ii_count,
      industry_revenue_multiplier: calc_industry_revenue_multiplier,
      commerce_revenue_multiplier: calc_commerce_revenue_multiplier,
      cohesion_population_multiplier: calc_cohesion_population_multiplier,
      industry_productivity_multiplier: calc_industry_productivity_multiplier,
      commerce_profit_multiplier: calc_commerce_profit_multiplier,
      industrial_partial_multiplier: calc_industrial_partial_multiplier,
      commercial_partial_multiplier: calc_commercial_partial_multiplier,
      industry_material_productivity: calc_industry_material_productivity,
      industry_material_soldier_equivalent: calc_industry_material_soldier_equivalent,
      industrial_reserve_capacity_mt: calc_industrial_reserve_capacity_mt,
      industrial_reserve_max_soldiers: calc_industrial_reserve_max_soldiers,
      commerce_commodities_productivity: calc_commerce_commodities_productivity,
      commerce_commodities_max: calc_commerce_commodities_max,
      commercial_zones: calc_commercial_zones,
      dense_residential_zones_enabled: calc_dense_residential_zones_enabled,
      social_integration_pact_enabled: calc_social_integration_pact_enabled,
      reduced_holidays_enabled: calc_reduced_holidays_enabled,
      forest_exploitation_enabled: calc_forest_exploitation_enabled,
      industrial_zone_housing_enabled: calc_industrial_zone_housing_enabled,
      agriculture_revenue_multiplier: calc_agriculture_revenue_multiplier,
      agriculture_gross_per_capita: calc_agriculture_gross_per_capita,
      agriculture_net_per_capita: calc_agriculture_net_per_capita,
      industry_gross_per_capita: calc_industry_gross_per_capita,
      commerce_gross_per_capita: calc_commerce_gross_per_capita,
      industry_net_per_capita: calc_industry_net_per_capita,
      commerce_net_per_capita: calc_commerce_net_per_capita,
      industry_commerce_gross_multiplier: calc_industry_commerce_gross_multiplier,
      forest_exploitation_multiplier: calc_forest_exploitation_multiplier,
      dense_residential_multiplier: calc_dense_residential_multiplier,
      social_integration_multiplier: calc_social_integration_multiplier,
      industrial_housing_multiplier: calc_industrial_housing_multiplier,
      industrial_population_cap: calc_industrial_population_cap,
      commercial_population_cap: calc_commercial_population_cap,
      agriculture_productive_population: calc_agriculture_productive_population,
      industry_productive_population: calc_industry_productive_population,
      commerce_productive_population: calc_commerce_productive_population,
      population_floor: calc_population_floor,
      agriculture_scenario_billion: calc_agriculture_scenario_billion,
      industry_scenario_billion: calc_industry_scenario_billion,
      commerce_scenario_billion: calc_commerce_scenario_billion,
      mixed_agriculture_industry_scenario_billion: calc_mixed_agriculture_industry_billion,
      war_scenario_billion: calc_war_billion,
      militarized_agro_industry_scenario_billion: calc_militarized_agro_industry_billion,
      custom_scenario_enabled,
      custom_scenario_name,
      mixed_agriculture_industry_agriculture_population_pct,
      mixed_agriculture_industry_industry_population_pct,
      military_industry_population_pct,
      military_commerce_population_pct,
      militarized_agro_industry_agriculture_population_pct,
      militarized_agro_industry_industry_population_pct,
      custom_agriculture_population_pct,
      custom_industry_population_pct,
      custom_commerce_population_pct,
      custom_economic_scenario_billion: calc_custom_scenario_billion,
      max_economic_potential_billion: calc_max_economic_potential_billion,
      profitability_10_turns: calc_profitability_10_turns,
      profitability_10_turn_rank: calc_profitability_10_turn_rank,
      economic_potential_rank: calc_economic_potential_rank,
      economic_best_scenario: normalizeEconomicScenarioLabel(calc_economic_best_scenario),
      research_budget_estimate_billion: snapshot_research_budget_estimate_billion ?? calc_research_budget_estimate_billion,
    };
  });
}


export async function getCurrentDashboard(userId: string, gameTurn?: number, scenarioId?: string) {
  return getDashboardRows(userId, gameTurn, false, undefined, scenarioId);
}



export async function getAvailableDashboardTurns(userId: string) {
  // Cette route n'a besoin que des tours bruts. Passer par v_player_dashboard
  // recalculait toute la vue économique pour chaque pays, alors qu'aucune de
  // ces métriques n'est utilisée pour construire la liste des tours.
  const rows = await query<{ current_turn: number | string | null; available_turns: Array<number | string> | null }>(
    `WITH selected_game AS (
       SELECT COALESCE(
         (SELECT game_id FROM public.user_scenarios
          WHERE user_id = $1 AND is_default = true LIMIT 1),
         (SELECT game_id FROM public.user_scenarios
          WHERE user_id = $1 ORDER BY scenario_id LIMIT 1),
         (SELECT game_id FROM public.anathas_game_state WHERE singleton = true),
         (SELECT game_id FROM public.games ORDER BY game_id LIMIT 1)
       ) AS game_id
     )
     SELECT MAX(g.current_turn) AS current_turn,
            COALESCE(
              ARRAY_AGG(DISTINCT s.game_turn ORDER BY s.game_turn DESC)
                FILTER (WHERE s.game_turn IS NOT NULL),
              ARRAY[]::integer[]
            ) AS available_turns
     FROM selected_game selected
     LEFT JOIN public.games g ON g.game_id = selected.game_id
     LEFT JOIN public.player_turn_state s ON s.game_id = selected.game_id
     GROUP BY g.current_turn`,
    [userId],
  );
  return {
    current_turn: Number(rows[0]?.current_turn ?? 0),
    turns: (rows[0]?.available_turns ?? []).map((turn) => Number(turn)),
  };
}

export async function getTechnologyRanking() {
  return query("SELECT * FROM v_tech_ranking ORDER BY game_turn DESC, profitability_rank, player_name");
}

export async function getEconomicRanking(userId: string) {
  return getDashboardRows(userId);
}

export async function getPlayers() {
  // Annuaire destiné au sélecteur de la page Détails : pas de calcul économique,
  // seulement les champs utiles au menu et au badge de bonheur.
  return query(`
    SELECT p.player_id::text AS player_id,
           p.player_name,
           COALESCE(g.current_turn, latest.game_turn, 0)::integer AS current_game_turn,
           latest.happiness AS player_happiness
    FROM public.players p
    LEFT JOIN LATERAL (
      SELECT pts.game_id, pts.game_turn, pts.happiness
      FROM public.player_turn_state pts
      WHERE pts.player_id = p.player_id
      ORDER BY pts.game_turn DESC
      LIMIT 1
    ) latest ON true
    LEFT JOIN public.games g ON g.game_id = latest.game_id
    ORDER BY p.player_name
  `);
}

export async function buildPlayerHistoriesForTurn(
  userId: string,
  scenarioId: string,
  gameId: string,
  gameTurn: number,
  queryExecutor: typeof query = query,
): Promise<Map<string, Record<string, any>>> {
  // La vue personnalisée calcule déjà les métriques et les rangs de tous les pays
  // pour ce tour. Réutiliser ces lignes évite de reparcourir v_player_history.
  const personalizedRows = await getDashboardRows(
    userId,
    gameTurn,
    false,
    undefined,
    scenarioId,
    queryExecutor,
  );
  const progressScores = personalizedRows
    .map((row) => ({ playerId: String(row.player_id), score: Number(row.tech_progress_score) }))
    .filter((entry) => Number.isFinite(entry.score))
    .sort((a, b) => b.score - a.score);
  const progressRanksByPlayer = new Map<string, number>();
  let rank = 0;
  let previousScore: number | null = null;
  progressScores.forEach((entry, index) => {
    if (index === 0 || entry.score !== previousScore) rank = index + 1;
    progressRanksByPlayer.set(entry.playerId, rank);
    previousScore = entry.score;
  });

  // Les snapshots de secours ne sont lus que pour les pays qui ont réellement
  // une donnée absente dans player_turn_state. Le chemin habituel ne lance donc
  // qu'une requête SQL par tour.
  const fallbackPlayerIds = personalizedRows
    .filter((row) => row.agriculture_tech == null
      || row.industry_tech == null
      || row.commerce_tech == null
      || row.player_happiness == null
      || row.player_land_size == null)
    .map((row) => String(row.player_id));
  const fallbackByPlayer = new Map<string, Record<string, any>>();
  if (fallbackPlayerIds.length > 0) {
    const fallbackRows = await queryExecutor<Record<string, any>>(
      `SELECT DISTINCT ON (c.player_id)
              c.player_id::text AS player_id,
              c.agriculture_tech,
              c.industry_tech,
              c.commerce_tech,
              c.happiness,
              c.land_size
       FROM public.anathas_country_snapshots c
       JOIN public.anathas_snapshot_runs r ON r.snapshot_id = c.snapshot_id
       WHERE r.game_turn = $1
         AND r.status = 'completed'
         AND c.player_id = ANY($2::bigint[])
       ORDER BY c.player_id, c.captured_at DESC NULLS LAST, c.snapshot_id DESC`,
      [gameTurn, fallbackPlayerIds],
    );
    for (const row of fallbackRows) fallbackByPlayer.set(String(row.player_id), row);
  }

  const histories = new Map<string, Record<string, any>>();
  for (const row of personalizedRows) {
    const playerId = String(row.player_id);
    const fallback = fallbackByPlayer.get(playerId);
    histories.set(playerId, {
      game_id: gameId,
      game_turn: row.game_turn,
      player_id: row.player_id,
      player_name: row.player_name,
      seniority_turns: row.seniority_turns,
      agriculture_tech: row.agriculture_tech ?? fallback?.agriculture_tech ?? null,
      industry_tech: row.industry_tech ?? fallback?.industry_tech ?? null,
      commerce_tech: row.commerce_tech ?? fallback?.commerce_tech ?? null,
      estimated_tech_sup_level: row.estimated_tech_sup_level ?? null,
      tech_progress_score: row.tech_progress_score ?? null,
      tech_progress_rank: progressRanksByPlayer.get(playerId) ?? null,
      max_economic_potential_billion: row.max_economic_potential_billion ?? null,
      economic_potential_rank: row.economic_potential_rank ?? null,
      economic_best_scenario: normalizeEconomicScenarioLabel(row.economic_best_scenario),
      agriculture_scenario_billion: row.agriculture_scenario_billion ?? null,
      industry_scenario_billion: row.industry_scenario_billion ?? null,
      mixed_agriculture_industry_scenario_billion: row.mixed_agriculture_industry_scenario_billion ?? null,
      commerce_scenario_billion: row.commerce_scenario_billion ?? null,
      war_scenario_billion: row.war_scenario_billion ?? null,
      militarized_agro_industry_scenario_billion: row.militarized_agro_industry_scenario_billion ?? null,
      custom_scenario_enabled: row.custom_scenario_enabled ?? false,
      custom_scenario_name: row.custom_scenario_name ?? null,
      custom_economic_scenario_billion: row.custom_economic_scenario_billion ?? null,
      gmh_multiplier: row.gmh_multiplier ?? null,
      wonder_type: row.wonder_type ?? null,
      ultimate_humanist_wonder_enabled: row.ultimate_humanist_wonder_enabled ?? false,
      soldier_material_divisor: row.soldier_material_divisor ?? null,
      industry_material_productivity: row.industry_material_productivity ?? null,
      industry_material_soldier_equivalent: row.industry_material_soldier_equivalent ?? null,
      industrial_reserve_capacity_mt: row.industrial_reserve_capacity_mt ?? null,
      industrial_reserve_max_soldiers: row.industrial_reserve_max_soldiers ?? null,
      commerce_commodities_productivity: row.commerce_commodities_productivity ?? null,
      commerce_commodities_max: row.commerce_commodities_max ?? null,
      education_primary_pct: row.education_primary_pct,
      education_secondary_pct: row.education_secondary_pct,
      education_higher_pct: row.education_higher_pct,
      population: row.population,
      happiness: row.player_happiness ?? fallback?.happiness ?? null,
      land_size: row.player_land_size ?? fallback?.land_size ?? null,
      pollution: row.pollution,
    });
  }
  return histories;
}

export async function getParameters() {
  return query(`
    SELECT *
    FROM v_manual_player_parameters
    ORDER BY game_turn DESC, player_name
  `);
}

export async function updateParameters(
  playerId: number,
  gameTurn: number,
  values: {
    budget_multiplier_200: number;
    agricultural_zones: number;
    habitable_zones: number;
  }
) {
  return query(
    `INSERT INTO game_player_parameters (
       game_id, player_id, game_turn,
       budget_multiplier_200,
       agricultural_zones,
       habitable_zones,
       updated_at
     )
     SELECT
       pts.game_id,
       pts.player_id,
       pts.game_turn,
       $3,
       $4,
       $5,
       now()
     FROM player_turn_state pts
     WHERE pts.player_id = $1
       AND pts.game_turn = $2
     RETURNING *`,
    [
      playerId,
      gameTurn,
      values.budget_multiplier_200,
      values.agricultural_zones,
      values.habitable_zones,
    ]
  );
}
