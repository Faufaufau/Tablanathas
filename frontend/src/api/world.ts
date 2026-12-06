import { API_URL } from './base'

export type WorldMetric = 'economic' | 'research' | 'territory' | 'military' | 'commodities' | 'population'
export type WorldCountry = {
  playerId: string
  name: string
  allianceId: string | null
  allianceName: string
  playerHappiness: string | number | null
  happinessTriggerEnabled: boolean
  happinessTriggerThreshold: number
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
  outcome: 'victory' | 'peace' | 'exchange' | 'unattributed'
  source: 'official' | 'inferred' | 'snapshot'
  classification?: 'chronology_validated' | 'certain_pending' | 'assumed' | 'unresolved'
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
  playerHappiness?: string | number | null
  happinessTriggerEnabled?: boolean
  happinessTriggerThreshold?: number
}
export type AllianceTrackingEvent = {
  id: string
  turn: number
  observedAt: string | null
  kind: 'departure' | 'arrival' | 'creation'
  playerId: string | null
  playerName: string | null
  allianceId: string | null
  allianceName: string
  fromAllianceId: string | null
  fromAllianceName: string
  toAllianceId: string | null
  toAllianceName: string
  fromSnapshotId: string | null
  toSnapshotId: string
  source: 'snapshot'
}
export type WorldData = {
  currentTurn: number | null
  previousTurn: number | null
  firstCapturedTurn: number | null
  alliances: Array<{id:string; allianceId:string|null; allianceName:string}>
  countries: WorldCountry[]
  movements: WorldMovement[]
  allianceTracking: AllianceTrackingEvent[]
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
