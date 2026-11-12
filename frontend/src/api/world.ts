import { API_URL } from './base'

export type WorldMetric = 'economic' | 'research' | 'territory' | 'military' | 'commodities' | 'population'
export type WorldCountry = {
  playerId: string
  name: string
  allianceId: string | null
  allianceName: string
  militarySoldiers: number
  values: Record<WorldMetric | 'techProductivity', number>
  previousValues: Record<WorldMetric | 'techProductivity', number> | null
  changes: Partial<Record<WorldMetric | 'techProductivity', number | null>>
  territoryDelta: number | null
  victoryDelta: number
  defeatDelta: number
}
export type WorldTerritoryChange = {
  countryId: string
  country: string
  allianceId: string | null
  allianceName: string
  amount: number
  /** Part du gain total attribuée à une expédition estimée (incluse dans amount). */
  expeditionAmount: number
  battleDelta: number
  counterpart: string | null
  attributed: boolean
  lastObservedTurn: number
}
export type WorldMovement = {
  turn: number
  fromId: string
  fromName: string
  fromAllianceId: string | null
  fromAllianceName: string
  toId: string
  toName: string
  toAllianceId: string | null
  toAllianceName: string
  amount: number
  outcome: 'victory' | 'peace' | 'expedition' | 'exchange' | 'unattributed'
  source: 'official' | 'inferred' | 'expedition' | 'snapshot'
  expeditionAction?: 'allocation'
  classification?: 'chronology_validated' | 'certain_pending' | 'assumed' | 'expedition' | 'unresolved'
  observedFromTurn?: number
  observedFromSnapshotId?: string
  observedToSnapshotId?: string
  observedFromAt?: string
  observedAt?: string
}
export type WorldRankingRow = {
  id: string
  name: string
  value: number
  soldiers: number
  members: number
  kind: 'alliance' | 'country'
  allianceId: string | null
  allianceName: string
}
export type WorldData = {
  currentTurn: number | null
  previousTurn: number | null
  firstCapturedTurn: number | null
  alliances: Array<{id:string; allianceId:string|null; allianceName:string}>
  countries: WorldCountry[]
  movements: WorldMovement[]
  allianceExpeditionBalances: Array<{ allianceId: string; allianceName: string; remainingKm2: number }>
  expeditionBlockedIntervals: Array<{ turn: number; unmatchedLossKm2: number }>
  warHistoryAvailable: boolean
  warHistoryStale: boolean
  gains: WorldTerritoryChange[]
  losses: WorldTerritoryChange[]
  allianceRankings: Array<{key:string;label:string;unit:string;rows:WorldRankingRow[]}>
}

export async function getWorldAnalytics(scenarioId: string, turn: number, signal?: AbortSignal): Promise<WorldData> {
  const query = new URLSearchParams({ scenario_id: scenarioId, turn: String(turn) })
  const response = await fetch(`${API_URL}/api/world?${query}`, { credentials: 'include', signal })
  if (!response.ok) throw new Error(`Impossible de charger les données mondiales (${response.status}).`)
  return response.json() as Promise<WorldData>
}
