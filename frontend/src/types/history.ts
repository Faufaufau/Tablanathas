export interface PlayerHistoryPoint {
  game_id: string
  game_turn: number
  player_id: string
  player_name: string
  seniority_turns: number

  agriculture_tech: string | number | null
  industry_tech: string | number | null
  commerce_tech: string | number | null
  estimated_tech_sup_level?: string | number | null
  tech_progress_score?: string | number | null
  tech_progress_rank?: string | number | null

  max_economic_potential_billion: string | number | null
  economic_potential_rank: string | number | null
  economic_best_scenario?: string | null
  agriculture_scenario_billion?: string | number | null
  industry_scenario_billion?: string | number | null
  mixed_agriculture_industry_scenario_billion?: string | number | null
  commerce_scenario_billion?: string | number | null
  war_scenario_billion?: string | number | null
  militarized_agro_industry_scenario_billion?: string | number | null
  custom_scenario_enabled?: boolean
  custom_scenario_name?: string | null
  custom_economic_scenario_billion?: string | number | null

  gmh_multiplier?: string | number | null
  wonder_type?: string | null
  ultimate_humanist_wonder_enabled?: boolean
  soldier_material_divisor?: string | number | null
  industry_material_productivity?: string | number | null
  industry_material_soldier_equivalent?: string | number | null
  industrial_reserve_capacity_mt?: string | number | null
  industrial_reserve_max_soldiers?: string | number | null
  commerce_commodities_productivity?: string | number | null
  commerce_commodities_max?: string | number | null

  education_primary_pct: string | number
  education_secondary_pct: string | number
  education_higher_pct: string | number
  population: string | number | null
  happiness: string | number | null
  land_size: string | number | null
  pollution: string | number | null
}

export type PlayerTurnMetrics = Pick<PlayerHistoryPoint,
  | 'gmh_multiplier'
  | 'wonder_type'
  | 'ultimate_humanist_wonder_enabled'
  | 'soldier_material_divisor'
  | 'commerce_commodities_max'
  | 'industrial_reserve_capacity_mt'
  | 'industrial_reserve_max_soldiers'
  | 'industry_material_productivity'
  | 'industry_material_soldier_equivalent'
  | 'commerce_commodities_productivity'
> & { game_turn: number }
