
export interface PlayerHistoryPoint {
  game_id: string
  game_turn: number
  player_id: string
  player_name: string
  seniority_turns: number

  research_points: string
  agriculture_tech: string | number | null
  industry_tech: string | number | null
  commerce_tech: string | number | null
  total_tech_points: string
  estimated_tech_sup_level?: string | number | null
  tech_progress_score?: string | number | null
  tech_progress_rank?: string | number | null

  tech_profitability: string | null
  next_turn_tech_production: string
  projected_profitability: string
  profitability_10_turns: string | number | null

  population: string
  population_floor: string
  gmh_multiplier?: string | number
  agricultural_zones?: number
  habitable_zones?: number
  industrial_zones?: number
  commercial_zones?: number
  agricultural_zones_pct?: string | number
  habitable_zones_pct?: string | number
  industrial_zones_pct?: string | number
  commercial_zones_pct?: string | number
  tech_sup_cohesion_level?: string | number
  tech_sup_productivity_level?: string | number
  tech_sup_profit_level?: string | number
  cohesion_population_multiplier?: string | number
  industry_productivity_multiplier?: string | number
  commerce_profit_multiplier?: string | number
  industrial_partial_multiplier?: string | number
  commercial_partial_multiplier?: string | number
  industry_material_productivity?: string | number
  industry_material_soldier_equivalent?: string | number
  industrial_reserve_capacity_mt?: string | number
  industrial_reserve_max_soldiers?: string | number
  commerce_commodities_productivity?: string | number
  commerce_commodities_max?: string | number
  industry_net_per_capita?: string | number
  commerce_net_per_capita?: string | number
  education_primary_pct: string
  education_secondary_pct: string
  education_higher_pct: string
  happiness: string | number | null
  land_size: string | number | null
  pollution: string | number | null

  max_economic_potential_billion: string
  economic_potential_rank: string
  economic_best_scenario?: string | null
  agriculture_scenario_billion?: string | number | null
  industry_scenario_billion?: string | number | null
  mixed_agriculture_industry_scenario_billion?: string | number | null
  commerce_scenario_billion?: string | number | null
  war_scenario_billion?: string | number | null
  militarized_agro_industry_scenario_billion?: string | number | null
  custom_scenario_enabled?: boolean
  custom_scenario_name?: string
  custom_economic_scenario_billion?: string | number | null
  profitability_rank: string | null
  projected_profitability_rank: string | null
  profitability_10_turn_rank: string | number | null
}
