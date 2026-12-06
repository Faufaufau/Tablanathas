import { API_URL } from './base'

export type WarSide = 'attacker' | 'defender'
export type WarBlazons = {
  attack: number
  defense: number
  conquest: number
  protection: number
  elimination: number
  survival: number
}
export type WarBattalionInput = { soldiers: number; blazons: WarBlazons }
export type WarCountry = {
  player_id: string | number
  player_name: string
  industrial_reserve_capacity_mt: number | null
  industry_material_productivity: number | null
  soldier_material_divisor: number | null
  has_capacity_data: boolean
}
export type WarListItem = {
  war_id: string
  war_name: string
  status: 'active' | 'completed'
  winner_side: WarSide | null
  end_reason: 'score_gap' | 'win_streak' | 'battle_limit' | null
  attacker_player_id: string | number
  attacker_name: string
  defender_player_id: string | number
  defender_name: string
  battle_count: number
  attacker_score: number
  defender_score: number
  attacker_conquest_score: number
  defender_conquest_score: number
  created_at: string
  updated_at: string
}
export type WarSideResult = {
  newBattalionSoldiers: number
  activeBattalions: number[]
  activeSoldiersBefore: number
  power: number
  losses: number
  activeSoldiersAfter: number
  demobilizedSoldiers?: number
  survivorsByBattalion: Array<{ battleNumber: number; soldiers: number; expiresAfterBattle: number }>
  conquestPoints: number
  battalionEffects?: Array<{
    battleNumber: number
    initialSoldiers: number
    soldiersBefore: number
    soldiersAfter: number
    blazons: WarBlazons
    powerMultiplier: number
    power: number
    eliminationDifference: number
    eliminationRate: number
    lossesInflicted: number
    lossesReceived: number
    conquestMultiplier: number
    conquestPoints: number
    expiresAfterBattle: number
  }>
}
export type WarBattleResult = {
  engineVersion: number
  battleNumber: number
  pointsAtStake: number
  winnerSide: WarSide
  defenderWonTie: boolean
  attacker: WarSideResult
  defender: WarSideResult
  scoreAfter: { attacker: number; defender: number }
  conquestScoreAfter: { attacker: number; defender: number }
  consecutiveWins: number
  status: 'active' | 'completed'
  winnerAtEnd: WarSide | null
  endReason: 'score_gap' | 'win_streak' | 'battle_limit' | null
}
export type WarBattle = {
  battle_id: string
  battle_number: number
  attacker: WarBattalionInput
  defender: WarBattalionInput
  result: WarBattleResult | null
  created_at: string
  updated_at: string
}
export type WarDetail = {
  war_id: string
  game_id: string
  war_name: string
  status: 'active' | 'completed'
  winner_side: WarSide | null
  end_reason: 'score_gap' | 'win_streak' | 'battle_limit' | null
  attacker_player_id: string | number
  defender_player_id: string | number
  attacker_name: string
  defender_name: string
  created_at: string
  updated_at: string
  battles: WarBattle[]
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const response = await fetch(`${API_URL}${path}`, {
    ...init,
    credentials: 'include',
    headers,
  })
  const body = await response.json().catch(() => ({})) as { error?: string }
  if (!response.ok) throw new Error(body.error ?? `Erreur API (${response.status}).`)
  return body as T
}

export async function getWarCountries(scenarioId: string): Promise<{ game_id: string; countries: WarCountry[] }> {
  return request(`/api/wars/countries?scenario_id=${encodeURIComponent(scenarioId)}`)
}

export async function getWars(scenarioId: string): Promise<WarListItem[]> {
  return request(`/api/wars?scenario_id=${encodeURIComponent(scenarioId)}`)
}

export async function getWarDetail(warId: string): Promise<WarDetail> {
  return request(`/api/wars/${encodeURIComponent(warId)}`)
}

export async function createWar(input: {
  scenario_id: string
  war_name: string
  attacker_player_id: string
  defender_player_id: string
}): Promise<WarDetail> {
  return request('/api/wars', { method: 'POST', body: JSON.stringify(input) })
}

export async function addWarBattle(warId: string, input: {
  attacker: WarBattalionInput
  defender: WarBattalionInput
}): Promise<WarDetail> {
  return request(`/api/wars/${encodeURIComponent(warId)}/battles`, {
    method: 'POST', body: JSON.stringify(input),
  })
}

export async function updateWarBattle(warId: string, battleNumber: number, input: {
  attacker: WarBattalionInput
  defender: WarBattalionInput
}): Promise<WarDetail> {
  return request(`/api/wars/${encodeURIComponent(warId)}/battles/${battleNumber}`, {
    method: 'PUT', body: JSON.stringify(input),
  })
}

export async function deleteWarBattle(warId: string, battleNumber: number): Promise<WarDetail> {
  return request(`/api/wars/${encodeURIComponent(warId)}/battles/${battleNumber}`, { method: 'DELETE' })
}

export async function deleteWar(warId: string): Promise<{ deleted: boolean }> {
  return request(`/api/wars/${encodeURIComponent(warId)}`, { method: 'DELETE' })
}
