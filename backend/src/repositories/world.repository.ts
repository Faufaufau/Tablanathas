import { pool } from '../db.js'
import { getCurrentDashboard } from './dashboard.repository.js'

function n(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function percentChange(current: number, previous: number | null): number | null {
  if (previous === null || previous === 0) return null
  return ((current - previous) / Math.abs(previous)) * 100
}

function normalizedAllianceName(value: string | null | undefined): string {
  return value?.trim() || 'Sans alliance'
}

type SnapshotCountry = {
  game_turn: number
  country_id: string
  player_id: string | null
  country_name: string
  alliance_id: string | null
  alliance_name: string | null
  land_size: string | null
  military_victories: string | null
  military_defeats: string | null
  population: string | null
  research_points: string | null
}

type SnapshotRun = {
  snapshotId: string
  gameTurn: number
  snapshotPhase: 'start' | 'end'
  status: 'completed' | 'partial'
  scheduledFor: string | Date
  startedAt: string | Date
  completedAt: string | Date | null
  expectedCountryCount: number
  capturedCountryCount: number
  knownCountryIds: string[]
  countries: SnapshotCountry[]
  missingTerritoryCount: number
}

type AllianceTrackingEvent = {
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

type SnapshotHistoryRow = SnapshotCountry & {
  snapshot_id: string
  snapshot_phase: 'start' | 'end'
  status: 'completed' | 'partial'
  scheduled_for: string | Date
  started_at: string | Date
  completed_at: string | Date | null
  expected_country_count: number
  captured_country_count: number
  raw_details: unknown
  raw_ranking: unknown
}

type TerritoryChange = {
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

type Movement = {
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

type OfficialWar = {
  turn: number
  outcome: 'victory' | 'peace'
  winnerName: string | null
  loserName: string | null
  partyOneName: string | null
  partyTwoName: string | null
  territory: number
}

type OfficialCountryAlias = { oldName: string; newName: string; turn: number }

type ParsedOfficialTimeline = {
  wars: OfficialWar[]
  aliases: OfficialCountryAlias[]
}

type OfficialWarHistory = ParsedOfficialTimeline & {
  available: boolean
  stale: boolean
}

const UNATTRIBUTED_SNAPSHOT_SOURCE_ID = 'system:snapshot-unattributed'
const BASE_COUNTRY_TERRITORY_KM2 = 270_000
const TERRITORY_MOVEMENT_TOLERANCE_KM2 = 1
const TERRITORY_MOVEMENT_EPSILON_KM2 = 0.01

const OFFICIAL_TIMELINE_URL = 'https://www.anathas.com/timeline.php'
const OFFICIAL_TIMELINE_CACHE_MS = 5 * 60 * 1000
let officialTimelineCache: { fetchedAt: number; wars: OfficialWar[]; aliases: OfficialCountryAlias[] } | null = null

type WorldAnalyticsResult = Awaited<ReturnType<typeof buildWorldAnalytics>>
type WorldAnalyticsCacheEntry = { expiresAt: number; value: WorldAnalyticsResult }
const WORLD_ANALYTICS_MEMORY_CACHE_MS = 5_000
const WORLD_ANALYTICS_MEMORY_CACHE_MAX_ENTRIES = 8
const worldAnalyticsMemoryCache = new Map<string, WorldAnalyticsCacheEntry>()
const worldAnalyticsInFlight = new Map<string, Promise<WorldAnalyticsResult>>()

// Workers peuvent traiter plusieurs requêtes concurrentes dans le même isolate.
// On mutualise une même analyse et on conserve brièvement le résultat pour éviter
// que deux ouvertures rapprochées de Monde relancent le calcul lourd en parallèle.
// Cache strictement mémoire, par utilisateur/scénario/tour, sans stockage public.
export function getWorldAnalytics(userId: string, requestedScenarioId?: string, requestedTurn?: number): Promise<WorldAnalyticsResult> {
  const key = `${userId}:${requestedScenarioId ?? 'default'}:${requestedTurn ?? 'latest'}`
  const now = Date.now()
  for (const [cacheKey, entry] of worldAnalyticsMemoryCache) {
    if (entry.expiresAt <= now) worldAnalyticsMemoryCache.delete(cacheKey)
  }
  const cached = worldAnalyticsMemoryCache.get(key)
  if (cached) return Promise.resolve(cached.value)

  const existing = worldAnalyticsInFlight.get(key)
  if (existing) return existing

  const pending = buildWorldAnalytics(userId, requestedScenarioId, requestedTurn)
    .then((value) => {
      worldAnalyticsMemoryCache.set(key, { value, expiresAt: Date.now() + WORLD_ANALYTICS_MEMORY_CACHE_MS })
      while (worldAnalyticsMemoryCache.size > WORLD_ANALYTICS_MEMORY_CACHE_MAX_ENTRIES) {
        const oldestKey = worldAnalyticsMemoryCache.keys().next().value
        if (oldestKey === undefined) break
        worldAnalyticsMemoryCache.delete(oldestKey)
      }
      return value
    })
    .finally(() => worldAnalyticsInFlight.delete(key))
  worldAnalyticsInFlight.set(key, pending)
  return pending
}

async function buildWorldAnalytics(userId: string, requestedScenarioId?: string, requestedTurn?: number) {
  const worldStartedAt = Date.now()
  const scenarioResult = await pool.query<{ game_id: string; scenario_id: string }>(
    `SELECT game_id, scenario_id FROM public.user_scenarios
     WHERE user_id = $1 AND (($2::bigint IS NULL AND is_default = true) OR scenario_id = $2::bigint)
     ORDER BY is_default DESC LIMIT 1`,
    [userId, requestedScenarioId ?? null],
  )
  const scenario = scenarioResult.rows[0]
  if (!scenario) throw Object.assign(new Error('Aucun scénario accessible pour analyser le monde.'), { statusCode: 404 })

  // Chaque capture complète est conservée individuellement, y compris les
  // captures de début et de fin d'un même cycle. Les comparer par tour uniquement
  // ferait disparaître les mouvements intervenus entre deux captures du même tour.
  const snapshotLoadStartedAt = Date.now()
  const snapshotRuns = await getSnapshotHistory(scenario.game_id, requestedTurn)
  console.info(`[World] ${snapshotRuns.length} captures chargées en ${Date.now() - snapshotLoadStartedAt} ms.`)
  const completeTurns = [...new Set(snapshotRuns.filter((run) => run.status === 'completed').map((run) => run.gameTurn))]
    .sort((a, b) => a - b)
  // Les tours sélectionnables restent ceux publiés au dashboard. Les captures
  // partielles de ces tours participent néanmoins aux mouvements historiques.
  const allTurns = completeTurns.length
    ? completeTurns
    : [...new Set(snapshotRuns.map((run) => run.gameTurn))].sort((a, b) => a - b)
  const firstCapturedTurn = allTurns[0] ?? null
  const requested = Number.isInteger(requestedTurn) && Number(requestedTurn) >= 0 ? Number(requestedTurn) : null
  const historyThroughTurn = requested ?? allTurns.at(-1) ?? null
  const selectedSnapshotRuns = snapshotRuns.filter((run) => historyThroughTurn !== null && run.gameTurn <= historyThroughTurn)
  const turns = [...new Set(selectedSnapshotRuns.map((run) => run.gameTurn))].sort((a, b) => a - b)
  const currentTurn = turns.at(-1) ?? null
  const previousTurn = turns.length > 1 ? turns[turns.length - 2] : null
  const latestRunByTurn = new Map<number, SnapshotRun>()
  for (const run of selectedSnapshotRuns) {
    const previous = latestRunByTurn.get(run.gameTurn)
    // Les captures partielles participent aux deltas, mais une capture complète
    // reste prioritaire pour les classements et la fiche synthétique du tour.
    if (!previous || run.status === 'completed' || previous.status !== 'completed') {
      latestRunByTurn.set(run.gameTurn, run)
    }
  }

  // La chronologie ne valide une guerre qu'à partir de 10 tours après sa fin.
  // Avant ce délai, les compteurs de victoires/défaites et les snapshots servent
  // à reconstruire les transferts provisoires ; la chronologie ne doit pas les
  // imposer prématurément ni remplacer le rapprochement des pertes et des gains.
  // Les noms de la chronologie sont rattachés à la dernière capture disponible
  // de chaque tour. Le parcours des mouvements, lui, utilise toutes les captures.
  const snapshotsByTurn = new Map<number, SnapshotCountry[]>(
    [...latestRunByTurn.entries()].map(([turn, run]) => [turn, run.countries]),
  )

  // La chronologie couvre également les cycles sans capture. Les mouvements
  // officiels restent bornés au tour demandé, même si des captures plus récentes
  // existent déjà dans la base.
  const selectedCountryCount = selectedSnapshotRuns.reduce((total, run) => total + run.countries.length, 0)
  console.info(`[World] Préparation : ${selectedSnapshotRuns.length} captures, ${selectedCountryCount} lignes pays, ${turns.length} tours.`)
  const officialTimelineStartedAt = Date.now()
  const officialWarHistory = await getOfficialWarHistory()
  console.info(`[World] Chronologie officielle consultée en ${Date.now() - officialTimelineStartedAt} ms (${officialWarHistory.wars.length} guerres, ${officialWarHistory.aliases.length} alias).`)
  const movementMappingStartedAt = Date.now()
  const officialMovements = mapOfficialWarsToMovements(
    officialWarHistory.wars.filter((war) => historyThroughTurn !== null && war.turn + 10 <= historyThroughTurn),
    snapshotsByTurn,
    turns,
    officialWarHistory.aliases.filter((alias) => historyThroughTurn !== null && alias.turn <= historyThroughTurn),
  )
  const allianceTracking = buildAllianceTracking(selectedSnapshotRuns)
  console.info(`[World] Guerres officielles et suivis d'alliance préparés en ${Date.now() - movementMappingStartedAt} ms (${officialMovements.length} mouvements officiels, ${allianceTracking.length} événements d'alliance).`)
  if (currentTurn === null) {
    const gains = new Map<string, TerritoryChange>()
    const losses = new Map<string, TerritoryChange>()
    accumulateOfficialMovementChanges(gains, losses, officialMovements)
    return {
      currentTurn: null, previousTurn: null, firstCapturedTurn,
      alliances: [], countries: [], movements: deduplicateMovements(officialMovements), allianceTracking,
      warHistoryAvailable: officialWarHistory.available, warHistoryStale: officialWarHistory.stale,
      gains: [...gains.values()].sort((a, b) => b.amount - a.amount),
      losses: [...losses.values()].sort((a, b) => b.amount - a.amount),
      allianceRankings: emptyAllianceRankings(),
    }
  }
  const currentSnapshots = latestRunByTurn.get(currentTurn)?.countries ?? []
  const previousSnapshots = previousTurn === null ? [] : latestRunByTurn.get(previousTurn)?.countries ?? []

  const dashboardStartedAt = Date.now()
  const [currentPlayers, previousPlayers] = await Promise.all([
    getCurrentDashboard(userId, currentTurn, scenario.scenario_id),
    previousTurn === null ? Promise.resolve([]) : getCurrentDashboard(userId, previousTurn, scenario.scenario_id),
  ])
  console.info(`[World] Tableaux des joueurs chargés en ${Date.now() - dashboardStartedAt} ms (${currentPlayers.length} pays).`)

  const previousPlayerMap = new Map(previousPlayers.map((player: any) => [String(player.player_id), player]))
  const currentSnapshotMap = new Map(currentSnapshots.filter((country) => country.player_id).map((country) => [String(country.player_id), country]))
  const previousSnapshotMap = new Map(previousSnapshots.filter((country) => country.player_id).map((country) => [String(country.player_id), country]))

  const countries = currentPlayers.map((player: any) => {
    const id = String(player.player_id)
    const currentSnapshot = currentSnapshotMap.get(id)
    const previous = previousPlayerMap.get(id) as any | undefined
    const previousSnapshot = previousSnapshotMap.get(id)
    const values = {
      economic: n(player.max_economic_potential_billion),
      research: n(player.research_points),
      techProductivity: n(player.next_turn_tech_production),
      territory: n(currentSnapshot?.land_size),
      military: n(player.industrial_reserve_capacity_mt),
      commodities: n(player.commerce_commodities_max),
      population: n(player.population),
    }
    const previousValues = previous ? {
      economic: n(previous.max_economic_potential_billion),
      research: n(previous.research_points),
      techProductivity: n(previous.next_turn_tech_production),
      territory: n(previousSnapshot?.land_size),
      military: n(previous.industrial_reserve_capacity_mt),
      commodities: n(previous.commerce_commodities_max),
      population: n(previous.population),
    } : null
    const allianceId = currentSnapshot?.alliance_id ?? null
    const allianceName = allianceId ? normalizedAllianceName(currentSnapshot?.alliance_name) : 'Sans alliance'
    const changes = Object.fromEntries(Object.entries(values).map(([key, currentValue]) => [
      key, percentChange(currentValue, previousValues ? previousValues[key as keyof typeof values] : null),
    ]))
    return {
      playerId: id,
      name: player.player_name,
      allianceId,
      allianceName,
      playerHappiness: player.player_happiness ?? null,
      happinessTriggerEnabled: player.happiness_trigger_enabled !== false,
      happinessTriggerThreshold: n(player.happiness_trigger_threshold ?? 80),
      militarySoldiers: n(player.industrial_reserve_max_soldiers),
      values,
      previousValues,
      changes,
      territoryDelta: currentSnapshot && previousSnapshot ? values.territory - n(previousSnapshot.land_size) : null,
      victoryDelta: currentSnapshot && previousSnapshot ? n(currentSnapshot.military_victories) - n(previousSnapshot.military_victories) : 0,
      defeatDelta: currentSnapshot && previousSnapshot ? n(currentSnapshot.military_defeats) - n(previousSnapshot.military_defeats) : 0,
    }
  })

  const gainTotals = new Map<string, TerritoryChange>()
  const lossTotals = new Map<string, TerritoryChange>()
  const movements: Movement[] = [...officialMovements]
  const assignmentStartedAt = Date.now()
  const officialAssignments = assignOfficialMovementsToSnapshotIntervals(officialMovements, selectedSnapshotRuns)
  console.info(`[World] Rattachement des guerres aux captures en ${Date.now() - assignmentStartedAt} ms.`)
  const intervalAnalysisStartedAt = Date.now()
  // Préfixe incrémental : l'ancienne version reconstruisait l'ensemble des pays
  // connus depuis le début pour chaque intervalle (O(n² × pays)). On le maintient
  // au fil du parcours pour rester linéaire en nombre de captures.
  const knownBeforeInterval = new Set<string>(
    (selectedSnapshotRuns[0]?.knownCountryIds ?? []).map((id) => `country:${id}`),
  )
  // Chaque paire de captures consécutives est traitée, même si les deux captures
  // appartiennent au même cycle (par exemple une capture « start » puis « end »).
  let skippedStableIntervals = 0
  let processedIntervals = 0
  for (let index = 1; index < selectedSnapshotRuns.length; index += 1) {
    const previousRun = selectedSnapshotRuns[index - 1]
    const currentRun = selectedSnapshotRuns[index]
    const oldSnapshots = previousRun.countries
    const newSnapshots = currentRun.countries
    const officialInInterval = officialAssignments.byInterval.get(index) ?? []
    const intervalContext = officialAssignments.intervals.get(index)
    const observation = {
      observedFromTurn: previousRun.gameTurn,
      observedFromSnapshotId: previousRun.snapshotId,
      observedToSnapshotId: currentRun.snapshotId,
      observedFromAt: toIsoString(previousRun.completedAt),
      observedAt: toIsoString(currentRun.completedAt),
    }

    // La plupart des captures ne contiennent aucun mouvement territorial.
    // Les maps de delta étant déjà calculées lors du rattachement des guerres,
    // on évite alors l'inférence, les agrégations et les allocations temporaires.
    // Les événements d'alliance sont traités séparément et restent inchangés.
    if (intervalContext && !intervalContext.hasTerritorialMovement && officialInInterval.length === 0) {
      skippedStableIntervals += 1
      for (const id of currentRun.knownCountryIds) knownBeforeInterval.add(`country:${id}`)
      if (index % 50 === 0) {
        console.info(`[World] Intervalles ${index}/${selectedSnapshotRuns.length - 1} : ${processedIntervals} actifs, ${skippedStableIntervals} sans mouvement.`)
      }
      continue
    }
    processedIntervals += 1

    // Les variations sont rapprochées des guerres officielles et des échanges
    // identifiables entre les deux captures. Les écarts restants sont conservés
    // comme mouvements de snapshot dont la source ou la contrepartie est inconnue.
    const transfers = inferSnapshotTerritoryTransfers(
      oldSnapshots, newSnapshots, currentRun.gameTurn, officialInInterval, observation, knownBeforeInterval, intervalContext,
    )
    movements.push(...transfers.movements)
    movements.push(...buildUnattributedSnapshotMovements(
      transfers.residualDeltas, currentRun.gameTurn, previousRun.gameTurn, observation,
    ))

    const explainedMovements = [...officialInInterval, ...transfers.movements]
    const changes = summarizeTerritorialChanges(
      newSnapshots, oldSnapshots, explainedMovements, currentRun.gameTurn, knownBeforeInterval, intervalContext,
    )
    accumulateChanges(gainTotals, changes.gains)
    accumulateChanges(lossTotals, changes.losses)
    for (const id of currentRun.knownCountryIds) knownBeforeInterval.add(`country:${id}`)
    if (index % 50 === 0) {
      console.info(`[World] Intervalles ${index}/${selectedSnapshotRuns.length - 1} : ${processedIntervals} actifs, ${skippedStableIntervals} sans mouvement.`)
    }
  }

  console.info(`[World] Inférence des mouvements par intervalle en ${Date.now() - intervalAnalysisStartedAt} ms (${processedIntervals} actifs, ${skippedStableIntervals} sans mouvement).`)
  // Les guerres officielles non rattachées à une paire de captures restent
  // comptabilisées directement. Une guerre déjà rapprochée d'une variation de
  // snapshot ne sera pas ajoutée une seconde fois aux graphiques.
  accumulateOfficialMovementChanges(gainTotals, lossTotals, officialAssignments.unassigned)

  const allianceSet = new Map<string, { allianceId: string | null; allianceName: string }>()
  allianceSet.set('independent', { allianceId: null, allianceName: 'Sans alliance' })
  for (const run of selectedSnapshotRuns) {
    for (const snapshot of run.countries) {
      const key = snapshot.alliance_id ?? 'independent'
      allianceSet.set(key, {
        allianceId: snapshot.alliance_id ?? null,
        allianceName: snapshot.alliance_id ? normalizedAllianceName(snapshot.alliance_name) : 'Sans alliance',
      })
    }
  }
  const alliances = [...allianceSet.entries()]
    .map(([id, value]) => ({ id, ...value }))
    .sort((a, b) => a.allianceName.localeCompare(b.allianceName, 'fr'))

  const allianceRankings = buildAllianceRankings(countries)
  console.info(`[World] Analyse terminée en ${Date.now() - worldStartedAt} ms (${movements.length} mouvements).`)
  return {
    currentTurn,
    previousTurn,
    firstCapturedTurn,
    alliances,
    countries,
    allianceTracking,
    movements: deduplicateMovements(movements).sort((a, b) => {
      const turnOrder = b.turn - a.turn
      if (turnOrder !== 0) return turnOrder
      const observedOrder = (b.observedAt ?? '').localeCompare(a.observedAt ?? '')
      if (observedOrder !== 0) return observedOrder
      const sourceOrder = { official: 0, inferred: 1, snapshot: 2 } as const
      return sourceOrder[a.source] - sourceOrder[b.source]
    }),
    warHistoryAvailable: officialWarHistory.available,
    warHistoryStale: officialWarHistory.stale,
    gains: [...gainTotals.values()].sort((a, b) => b.amount - a.amount),
    losses: [...lossTotals.values()].sort((a, b) => b.amount - a.amount),
    allianceRankings,
  }
}

function parseTerritoryValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    for (const key of ['value', 'amount', 'km2', 'km²', 'total']) {
      if (record[key] !== undefined) {
        const parsed = parseTerritoryValue(record[key])
        if (parsed !== null) return parsed
      }
    }
    return null
  }
  if (typeof value !== 'string' || !value.trim()) return null

  const trimmed = value.trim()
  if (/^[+-]?\d+(?:\.\d+)?e[+-]?\d+$/i.test(trimmed)) {
    const scientific = Number(trimmed)
    return Number.isFinite(scientific) && scientific >= 0 ? scientific : null
  }
  let normalized = trimmed
    .replace(/km(?:²|2)/gi, '')
    .replace(/[\s\u00a0\u202f'’`]/g, '')
    .replace(/[^0-9.,+-]/g, '')
  if (!normalized || !/^[+-]?(?:\d+|\d[\d.,]*\d|[.,]\d+)$/.test(normalized)) return null

  const lastComma = normalized.lastIndexOf(',')
  const lastDot = normalized.lastIndexOf('.')
  if (lastComma >= 0 && lastDot >= 0) {
    if (lastComma > lastDot) normalized = normalized.replace(/\./g, '').replace(',', '.')
    else normalized = normalized.replace(/,/g, '')
  } else if (lastComma >= 0) {
    if (/^\d{1,3}(?:,\d{3})+$/.test(normalized)) normalized = normalized.replace(/,/g, '')
    else normalized = normalized.replace(',', '.')
  } else if (lastDot >= 0 && /^\d{1,3}(?:\.\d{3})+$/.test(normalized)) {
    normalized = normalized.replace(/\./g, '')
  }

  const parsed = Number(normalized)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function findRawDetailsTerritory(value: unknown, depth = 0): number | null {
  if (depth > 5 || value === null || value === undefined) return null
  let candidate: unknown = value
  if (typeof candidate === 'string') {
    try { candidate = JSON.parse(candidate) as unknown } catch { return null }
  }
  if (Array.isArray(candidate)) {
    for (const item of candidate) {
      const found = findRawDetailsTerritory(item, depth + 1)
      if (found !== null) return found
    }
    return null
  }
  if (typeof candidate !== 'object') return null

  const record = candidate as Record<string, unknown>
  for (const key of ['land_size', 'landSize', 'territory_size', 'territorySize', 'territory_km2', 'territoryKm2', 'territory']) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      const parsed = parseTerritoryValue(record[key])
      if (parsed !== null) return parsed
      const nested = findRawDetailsTerritory(record[key], depth + 1)
      if (nested !== null) return nested
    }
  }
  for (const nested of Object.values(record)) {
    if (nested && typeof nested === 'object') {
      const found = findRawDetailsTerritory(nested, depth + 1)
      if (found !== null) return found
    } else if (typeof nested === 'string' && /^[\s]*[\[{]/.test(nested)) {
      const found = findRawDetailsTerritory(nested, depth + 1)
      if (found !== null) return found
    }
  }
  return null
}

async function getSnapshotHistory(gameId: string, throughTurn?: number): Promise<SnapshotRun[]> {
  const result = await pool.query<SnapshotHistoryRow>(
    `SELECT r.snapshot_id::text AS snapshot_id, r.game_turn, r.snapshot_phase, r.status,
            r.scheduled_for, r.started_at, r.completed_at,
            r.expected_country_count, r.captured_country_count,
            c.country_id, c.player_id, c.country_name,
            c.alliance_id, c.alliance_name, c.land_size,
            CASE WHEN c.land_size IS NULL THEN c.raw_details ELSE NULL END AS raw_details,
            CASE WHEN c.land_size IS NULL THEN c.raw_ranking ELSE NULL END AS raw_ranking,
            c.military_victories, c.military_defeats, c.population, c.research_points
     FROM public.anathas_snapshot_runs r
     JOIN public.anathas_country_snapshots c ON c.snapshot_id = r.snapshot_id
     JOIN public.anathas_game_state gs ON gs.singleton = true
     WHERE gs.game_id = $1 AND r.status IN ('completed', 'partial')
       AND r.completed_at IS NOT NULL
       AND r.captured_country_count > 0
       AND r.snapshot_phase IN ('start', 'end')
       AND r.game_turn IS NOT NULL
       AND ($2::integer IS NULL OR r.game_turn <= $2::integer)
     ORDER BY r.scheduled_for ASC NULLS FIRST, r.started_at ASC NULLS FIRST,
              r.completed_at ASC NULLS FIRST, r.snapshot_id ASC, c.country_id ASC`,
    [gameId, throughTurn ?? null],
  )

  const runs = new Map<string, SnapshotRun>()
  for (const row of result.rows) {
    let run = runs.get(row.snapshot_id)
    if (!run) {
      run = {
        snapshotId: row.snapshot_id,
        gameTurn: Number(row.game_turn),
        snapshotPhase: row.snapshot_phase,
        status: row.status,
        scheduledFor: row.scheduled_for,
        startedAt: row.started_at,
        completedAt: row.completed_at,
        expectedCountryCount: Number(row.expected_country_count) || 0,
        capturedCountryCount: Number(row.captured_country_count) || 0,
        knownCountryIds: [],
        countries: [],
        missingTerritoryCount: 0,
      }
      runs.set(row.snapshot_id, run)
    }
    const {
      snapshot_id: _snapshotId,
      snapshot_phase: _snapshotPhase,
      status: _status,
      scheduled_for: _scheduledFor,
      started_at: _startedAt,
      completed_at: _completedAt,
      expected_country_count: _expectedCountryCount,
      captured_country_count: _capturedCountryCount,
      raw_details: rawDetails,
      raw_ranking: rawRanking,
      ...country
    } = row
    const normalizedLandSize = parseTerritoryValue(country.land_size)
      ?? findRawDetailsTerritory(rawDetails)
      ?? findRawDetailsTerritory(rawRanking)
    country.land_size = normalizedLandSize === null ? null : String(normalizedLandSize)
    if (normalizedLandSize === null) run.missingTerritoryCount += 1
    run.countries.push(country)
  }
  // Les lignes SQL sont déjà triées par les mêmes clés : la première ligne
  // rencontrée fixe l'ordre du snapshot dans la Map. Éviter un second tri JS
  // économise du CPU sur les historiques volumineux (et conserve les égalités
  // de tri stables définies par snapshot_id côté PostgreSQL).
  const orderedRuns = [...runs.values()]
  // La file contient aussi les pays attendus dont la fiche détaillée a échoué.
  // On conserve leur identité pour qu'une réapparition après une capture partielle
  // ne soit jamais prise pour la fondation d'un nouveau pays à 270 000 km².
  for (const run of orderedRuns) {
    run.knownCountryIds = run.countries.map((country) => String(country.country_id))
  }
  let queueCountryIds: { rows: Array<{ snapshot_id: string; country_ids: string[] }> } = { rows: [] }
  try {
    queueCountryIds = await pool.query<{ snapshot_id: string; country_ids: string[] }>(
      `SELECT q.snapshot_id::text AS snapshot_id,
              array_agg(DISTINCT q.country_id::text ORDER BY q.country_id::text) AS country_ids
       FROM public.anathas_snapshot_country_queue q
       JOIN public.anathas_snapshot_runs r ON r.snapshot_id = q.snapshot_id
       JOIN public.anathas_game_state gs ON gs.singleton = true
       WHERE gs.game_id = $1 AND r.status IN ('completed', 'partial')
         AND r.completed_at IS NOT NULL AND r.captured_country_count > 0
         AND r.snapshot_phase IN ('start', 'end') AND r.game_turn IS NOT NULL
         AND ($2::integer IS NULL OR r.game_turn <= $2::integer)
         AND q.country_id IS NOT NULL
       GROUP BY q.snapshot_id`,
      [gameId, throughTurn ?? null],
    )
  } catch (error) {
    const databaseError = error as { code?: string; message?: string }
    if (databaseError?.code === '42P01' && /anathas_snapshot_country_queue/i.test(databaseError.message ?? '')) {
      // Cette file facultative conserve aussi les identifiants dont la fiche détaillée
      // a échoué. Les snapshots enregistrés restent exploitables sans elle.
      console.warn('[World] Table anathas_snapshot_country_queue absente ; poursuite avec les identifiants présents dans les snapshots. Appliquer la migration 027 pour restaurer le suivi des pays des captures partielles.')
    } else {
      throw error
    }
  }
  const knownIdsBySnapshot = new Map(orderedRuns.map((run) => [run.snapshotId, new Set(run.knownCountryIds)]))
  for (const row of queueCountryIds.rows) {
    const knownIds = knownIdsBySnapshot.get(row.snapshot_id)
    if (!knownIds) continue
    for (const countryId of row.country_ids ?? []) knownIds.add(String(countryId))
  }
  for (const run of orderedRuns) {
    run.knownCountryIds = [...(knownIdsBySnapshot.get(run.snapshotId) ?? new Set(run.knownCountryIds))]
  }

  // Les captures partielles ne créent pas de lien joueur (elles ne publient pas
  // le dashboard). On récupère donc le player_id connu dans les autres captures
  // pour conserver des identifiants cohérents dans les graphiques et filtres.
  const playerIdByCountry = new Map<string, string>()
  for (const run of orderedRuns) {
    for (const country of run.countries) {
      if (country.player_id) playerIdByCountry.set(String(country.country_id), String(country.player_id))
    }
  }
  for (const run of orderedRuns) {
    for (const country of run.countries) {
      if (!country.player_id) country.player_id = playerIdByCountry.get(String(country.country_id)) ?? null
    }
    if (run.status === 'partial') {
      console.warn(
        `[World] Capture partielle ${run.snapshotId} (T${run.gameTurn}, ${run.snapshotPhase}) : `
        + `${run.capturedCountryCount}/${run.expectedCountryCount} pays ; les pays reçus sont utilisés pour les deltas.`,
      )
    }
    if (run.missingTerritoryCount > 0) {
      console.warn(
        `[World] Capture ${run.snapshotId} (T${run.gameTurn}, ${run.snapshotPhase}) : `
        + `${run.missingTerritoryCount}/${run.countries.length} pays sans superficie exploitable.`,
      )
    }
  }
  return orderedRuns
}

function buildAllianceTracking(runs: SnapshotRun[]): AllianceTrackingEvent[] {
  if (runs.length < 2) return []

  const events: AllianceTrackingEvent[] = []
  const latestPlayers = new Map<string, { playerId: string | null; playerName: string; countryId: string; allianceId: string | null; allianceName: string; snapshotId: string }>()
  const knownAlliances = new Map<string, string>()
  const knownCountryIdsBefore = new Set<string>()
  let lastCompleteSnapshotId: string | null = null

  for (let runIndex = 0; runIndex < runs.length; runIndex += 1) {
    const run = runs[runIndex]
    const observedAt = toIsoString(run.completedAt) ?? toIsoString(run.scheduledFor) ?? null

    // Une création n'est annoncée qu'après comparaison de deux captures
    // complètes : une capture partielle ne permet pas de prouver l'absence
    // antérieure d'une alliance.
    const isCompleteRun = run.status === 'completed'
      && run.expectedCountryCount > 0
      && run.capturedCountryCount >= run.expectedCountryCount
    if (isCompleteRun) {
      for (const country of run.countries) {
        if (!country.alliance_id) continue
        const allianceId = String(country.alliance_id)
        const allianceName = normalizedAllianceName(country.alliance_name)
        if (!knownAlliances.has(allianceId) && lastCompleteSnapshotId) {
            events.push({
              id: `alliance-created:${run.snapshotId}:${allianceId}`,
              turn: run.gameTurn,
              observedAt,
              kind: 'creation',
              playerId: null,
              playerName: null,
              allianceId,
              allianceName,
              fromAllianceId: null,
              fromAllianceName: '—',
              toAllianceId: allianceId,
              toAllianceName: allianceName,
              fromSnapshotId: lastCompleteSnapshotId,
              toSnapshotId: run.snapshotId,
              source: 'snapshot',
            })
        }
        knownAlliances.set(allianceId, allianceName)
      }
      lastCompleteSnapshotId = run.snapshotId
    }

    for (const country of run.countries) {
      const playerKey = country.player_id ? `player:${country.player_id}` : `country:${country.country_id}`
      const playerId = country.player_id ? String(country.player_id) : null
      const currentAllianceId = country.alliance_id ? String(country.alliance_id) : null
      const currentAllianceName = currentAllianceId ? normalizedAllianceName(country.alliance_name) : 'Sans alliance'
      const previous = latestPlayers.get(playerKey)
      if (previous && previous.allianceId !== currentAllianceId) {
        if (previous.allianceId) {
          events.push({
            id: `alliance-departure:${run.snapshotId}:${playerKey}`,
            turn: run.gameTurn,
            observedAt,
            kind: 'departure',
            playerId,
            playerName: country.country_name,
            allianceId: previous.allianceId,
            allianceName: previous.allianceName,
            fromAllianceId: previous.allianceId,
            fromAllianceName: previous.allianceName,
            toAllianceId: currentAllianceId,
            toAllianceName: currentAllianceName,
            fromSnapshotId: previous.snapshotId,
            toSnapshotId: run.snapshotId,
            source: 'snapshot',
          } as AllianceTrackingEvent)
        }
        if (currentAllianceId) {
          events.push({
            id: `alliance-arrival:${run.snapshotId}:${playerKey}`,
            turn: run.gameTurn,
            observedAt,
            kind: 'arrival',
            playerId,
            playerName: country.country_name,
            allianceId: currentAllianceId,
            allianceName: currentAllianceName,
            fromAllianceId: previous.allianceId,
            fromAllianceName: previous.allianceName,
            toAllianceId: currentAllianceId,
            toAllianceName: currentAllianceName,
            fromSnapshotId: previous.snapshotId,
            toSnapshotId: run.snapshotId,
            source: 'snapshot',
          } as AllianceTrackingEvent)
        }
      } else if (!previous && runIndex > 0 && currentAllianceId) {
        // Un pays nouvellement observé après le point de départ est considéré
        // comme une arrivée uniquement s'il n'était pas déjà connu dans la file
        // d'une capture antérieure (cas d'une capture partielle).
        const wasKnownBefore = knownCountryIdsBefore.has(String(country.country_id))
        if (!wasKnownBefore) {
          events.push({
            id: `alliance-arrival:${run.snapshotId}:${playerKey}`,
            turn: run.gameTurn,
            observedAt,
            kind: 'arrival',
            playerId,
            playerName: country.country_name,
            allianceId: currentAllianceId,
            allianceName: currentAllianceName,
            fromAllianceId: null,
            fromAllianceName: 'Sans alliance',
            toAllianceId: currentAllianceId,
            toAllianceName: currentAllianceName,
            fromSnapshotId: runIndex > 0 ? runs[runIndex - 1].snapshotId : null,
            toSnapshotId: run.snapshotId,
            source: 'snapshot',
          })
        }
      }
      latestPlayers.set(playerKey, {
        playerId,
        playerName: country.country_name,
        countryId: String(country.country_id),
        allianceId: currentAllianceId,
        allianceName: currentAllianceName,
        snapshotId: run.snapshotId,
      })
    }

    // La connaissance des identifiants est maintenue en préfixe, plutôt que de
    // reparcourir toutes les captures précédentes pour chaque nouveau pays.
    for (const countryId of run.knownCountryIds) knownCountryIdsBefore.add(String(countryId))

    // Les identités absentes d'une capture partielle ne sont pas supprimées du
    // dernier état connu : leur adhésion ne peut donc pas être interprétée comme
    // un départ sans preuve explicite.
  }

  return events.sort((left, right) =>
    (right.observedAt ?? '').localeCompare(left.observedAt ?? '')
      || right.turn - left.turn
      || left.id.localeCompare(right.id),
  )
}

function toIsoString(value: string | Date | null): string | undefined {
  if (value === null) return undefined
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

type ResidualTerritoryDelta = { amount: number; country: SnapshotCountry }
type SnapshotIntervalContext = {
  index: number
  fromTurn: number
  toTurn: number
  previousById: Map<string, SnapshotCountry>
  currentById: Map<string, SnapshotCountry>
  previousIdentityByMovementId: Map<string, string>
  currentIdentityByMovementId: Map<string, string>
  deltas: Map<string, ResidualTerritoryDelta>
  hasTerritorialMovement: boolean
}

function getSnapshotTerritoryDeltas(
  previous: SnapshotCountry[],
  current: SnapshotCountry[],
  knownBeforeCountryIds: Set<string> = new Set(),
  previousById = new Map(previous.map((country) => [snapshotIdentityKey(country), country])),
): Map<string, ResidualTerritoryDelta> {
  const deltas = new Map<string, ResidualTerritoryDelta>()

  for (const country of current) {
    const id = snapshotIdentityKey(country)
    const currentLand = country.land_size?.trim() ? Number(country.land_size) : Number.NaN
    if (!Number.isFinite(currentLand)) continue
    const old = previousById.get(id)
    if (old) {
      const previousLand = old.land_size?.trim() ? Number(old.land_size) : Number.NaN
      if (!Number.isFinite(previousLand)) continue
      deltas.set(id, { amount: Math.round(currentLand) - Math.round(previousLand), country })
      continue
    }

    // Si le pays figurait dans une capture plus ancienne mais manque dans la
    // capture précédente (partielle), nous n'avons pas de référence fiable :
    // ne pas le prendre à tort pour un nouveau pays et ne rien inventer.
    if (knownBeforeCountryIds.has(id)) continue

    // Un pays réellement nouveau reçoit 270 000 km² de base. Seul l'excédent
    // éventuel peut représenter un transfert intervenu depuis la capture
    // précédente ; la création elle-même n'est jamais un mouvement territorial.
    const aboveStartingTerritory = Math.max(0, Math.round(currentLand) - BASE_COUNTRY_TERRITORY_KM2)
    if (aboveStartingTerritory > TERRITORY_MOVEMENT_EPSILON_KM2) {
      deltas.set(id, { amount: aboveStartingTerritory, country })
    }
  }

  // Un pays absent de la nouvelle capture n'est volontairement pas traité comme
  // un pays ayant perdu toute sa superficie : sa suppression n'est pas un transfert.
  return deltas
}

function inferSnapshotTerritoryTransfers(
  previous: SnapshotCountry[],
  current: SnapshotCountry[],
  turn: number,
  officialMovements: Movement[],
  observation: Pick<Movement, 'observedFromTurn' | 'observedFromSnapshotId' | 'observedToSnapshotId' | 'observedFromAt' | 'observedAt'>,
  knownBeforeCountryIds: Set<string> = new Set(),
  intervalContext?: SnapshotIntervalContext,
): { movements: Movement[]; residualDeltas: Map<string, ResidualTerritoryDelta>; lossesFullyMatched: boolean } {
  const deltas = intervalContext?.deltas ?? getSnapshotTerritoryDeltas(previous, current, knownBeforeCountryIds)
  const previousById = intervalContext?.previousById ?? new Map(previous.map((country) => [snapshotIdentityKey(country), country]))
  const currentById = intervalContext?.currentById ?? new Map(current.map((country) => [snapshotIdentityKey(country), country]))
  const resolveIdentity = (movementId: string): string => {
    if (intervalContext) {
      return intervalContext.previousIdentityByMovementId.get(movementId)
        ?? intervalContext.currentIdentityByMovementId.get(movementId)
        ?? movementId
    }
    return buildSnapshotIdentityLookup(previous, current).get(movementId) ?? movementId
  }
  const explainedGains = new Map<string, number>()
  const explainedLosses = new Map<string, number>()

  for (const movement of officialMovements) {
    if (movement.outcome !== 'victory' || movement.amount <= 0) continue
    const toIdentity = resolveIdentity(movement.toId)
    const fromIdentity = resolveIdentity(movement.fromId)
    explainedGains.set(toIdentity, (explainedGains.get(toIdentity) ?? 0) + movement.amount)
    explainedLosses.set(fromIdentity, (explainedLosses.get(fromIdentity) ?? 0) + movement.amount)
  }

  const residualDeltas = new Map<string, ResidualTerritoryDelta>()
  const gainRemainders = new Map<string, ResidualTerritoryDelta>()
  const lossRemainders = new Map<string, ResidualTerritoryDelta>()
  for (const [id, item] of deltas) {
    const observedGain = Math.max(0, item.amount)
    const observedLoss = Math.max(0, -item.amount)
    const remainingGain = Math.max(0, observedGain - (explainedGains.get(id) ?? 0))
    const remainingLoss = Math.max(0, observedLoss - (explainedLosses.get(id) ?? 0))
    if (remainingGain > TERRITORY_MOVEMENT_EPSILON_KM2) {
      gainRemainders.set(id, { amount: remainingGain, country: item.country })
    }
    if (remainingLoss > TERRITORY_MOVEMENT_EPSILON_KM2) {
      lossRemainders.set(id, { amount: -remainingLoss, country: item.country })
    }
  }

  const movements: Movement[] = []
  const availableGains = new Map(gainRemainders)
  const availableLosses = new Map(lossRemainders)

  const pair = (lossId: string, gainId: string, classification: 'certain_pending' | 'assumed' = 'certain_pending') => {
    const loss = availableLosses.get(lossId)
    const gain = availableGains.get(gainId)
    if (!loss || !gain) return
    const amount = Math.min(Math.round(Math.abs(loss.amount)), Math.round(gain.amount))
    if (amount <= 0) return
    const fromCountry = loss.country
    const toCountry = gain.country
    const fromAllianceId = fromCountry.alliance_id ?? null
    const toAllianceId = toCountry.alliance_id ?? null
    const fromPrevious = previousById.get(lossId)
    const toPrevious = previousById.get(gainId)
    const fromCurrent = currentById.get(lossId)
    const toCurrent = currentById.get(gainId)
    // Les compteurs sont des événements, pas un ratio statistique : une
    // défaite supplémentaire chez la source et une victoire supplémentaire
    // chez la cible constituent le meilleur indice d'une conquête dans cet intervalle.
    const sourceDefeatDelta = fromPrevious?.military_defeats !== null && fromPrevious?.military_defeats !== undefined
      && fromCurrent?.military_defeats !== null && fromCurrent?.military_defeats !== undefined
      ? Math.max(0, n(fromCurrent.military_defeats) - n(fromPrevious.military_defeats))
      : 0
    const targetVictoryDelta = toPrevious?.military_victories !== null && toPrevious?.military_victories !== undefined
      && toCurrent?.military_victories !== null && toCurrent?.military_victories !== undefined
      ? Math.max(0, n(toCurrent.military_victories) - n(toPrevious.military_victories))
      : 0
    const likelyBattleTransfer = sourceDefeatDelta > 0 && targetVictoryDelta > 0

    movements.push({
      turn,
      fromId: snapshotMovementId(fromCountry),
      fromName: fromCountry.country_name,
      fromAllianceId,
      fromAllianceName: fromAllianceId ? normalizedAllianceName(fromCountry.alliance_name) : 'Sans alliance',
      toId: snapshotMovementId(toCountry),
      toName: toCountry.country_name,
      toAllianceId,
      toAllianceName: toAllianceId ? normalizedAllianceName(toCountry.alliance_name) : 'Sans alliance',
      amount,
      outcome: likelyBattleTransfer ? 'victory' : 'exchange',
      source: 'inferred',
      classification,
      ...observation,
    })
    const remainingLoss = Math.round(Math.abs(loss.amount)) - amount
    const remainingGain = Math.round(gain.amount) - amount
    if (remainingLoss <= 0) availableLosses.delete(lossId)
    else availableLosses.set(lossId, { ...loss, amount: -remainingLoss })
    if (remainingGain <= 0) availableGains.delete(gainId)
    else availableGains.set(gainId, { ...gain, amount: remainingGain })
  }

  // On ne relie que des contreparties exactes et non ambiguës. Si plusieurs
  // pays peuvent être la source ou la destination d'un même montant, les seuls
  // snapshots ne permettent pas de choisir sans inventer une transaction.
  while (true) {
    const gainsByAmount = new Map<number, string[]>()
    const lossesByAmount = new Map<number, string[]>()
    const gainMatchByLoss = new Map<string, { count: number; gainId?: string }>()
    const lossMatchByGain = new Map<string, { count: number; lossId?: string }>()
    for (const [gainId, gain] of availableGains) {
      const key = Math.round(gain.amount)
      const bucket = gainsByAmount.get(key) ?? []
      bucket.push(gainId)
      gainsByAmount.set(key, bucket)
    }
    for (const [lossId, loss] of availableLosses) {
      const key = Math.round(Math.abs(loss.amount))
      const bucket = lossesByAmount.get(key) ?? []
      bucket.push(lossId)
      lossesByAmount.set(key, bucket)
    }
    // Les superficies résiduelles sont entières (les deltas sont arrondis au
    // km²). Une correspondance à 0,01 km² près est donc une égalité de bucket.
    // On passe de L×G comparaisons à deux index linéaires.
    for (const [lossId, loss] of availableLosses) {
      const key = Math.round(Math.abs(loss.amount))
      const matchingGains = gainsByAmount.get(key) ?? []
      if (matchingGains.length === 0) continue
      gainMatchByLoss.set(lossId, matchingGains.length === 1
        ? { count: 1, gainId: matchingGains[0] }
        : { count: 2 })
      for (const gainId of matchingGains) {
        const matchingLosses = lossesByAmount.get(Math.round(availableGains.get(gainId)!.amount)) ?? []
        lossMatchByGain.set(gainId, matchingLosses.length === 1
          ? { count: 1, lossId: matchingLosses[0] }
          : { count: 2 })
      }
    }
    let selectedPair: { lossId: string; gainId: string } | null = null
    for (const [lossId, match] of gainMatchByLoss) {
      if (match.count !== 1 || !match.gainId) continue
      const reverse = lossMatchByGain.get(match.gainId)
      if (reverse?.count === 1 && reverse.lossId === lossId) {
        selectedPair = { lossId, gainId: match.gainId }
        break
      }
    }
    if (!selectedPair) break
    pair(selectedPair.lossId, selectedPair.gainId)
  }

  // Certains échanges sont ventilés entre plusieurs pays. On énumère les
  // sous-ensembles une seule fois (au plus 2^12 combinaisons) et on indexe les
  // sommes. C'est nettement moins coûteux qu'une DP Map clonée à chaque candidat,
  // tout en identifiant les sommes ambiguës sans construire de tableaux d'IDs.
  const findUniqueSubsets = (
    targets: Map<string, number>,
    candidates: Array<[string, ResidualTerritoryDelta]>,
    toleranceKm2 = 0.01,
  ): Map<string, string[]> => {
    const matches = new Map<string, string[]>()
    const candidateCount = candidates.length
    if (targets.size === 0 || candidateCount < 2 || candidateCount > 12) return matches

    const toleranceUnits = Math.round(toleranceKm2)
    const targetUnits = new Map([...targets].map(([id, value]) => [id, Math.round(Math.abs(value))]))
    const maxUnits = Math.max(...targetUnits.values()) + toleranceUnits
    const amounts = candidates.map(([, item]) => Math.round(Math.abs(item.amount)))
    const subsetSums = new Int32Array(1 << candidateCount)
    const subsetSizes = new Uint8Array(1 << candidateCount)
    // Pour chaque somme, on ne conserve que l'unicité et le masque du seul
    // sous-ensemble trouvé. Deux combinaisons suffisent à déclarer l'ambiguïté.
    const uniqueMaskBySum = new Map<number, number>()
    const ambiguousSums = new Set<number>()

    for (let mask = 1; mask < subsetSums.length; mask += 1) {
      const bit = 31 - Math.clz32(mask & -mask)
      const previousMask = mask & (mask - 1)
      const sum = subsetSums[previousMask] + amounts[bit]
      const size = subsetSizes[previousMask] + 1
      subsetSums[mask] = sum
      subsetSizes[mask] = size
      if (size < 2 || sum <= 0 || sum > maxUnits) continue
      if (ambiguousSums.has(sum)) continue
      if (uniqueMaskBySum.has(sum)) {
        uniqueMaskBySum.delete(sum)
        ambiguousSums.add(sum)
      } else {
        uniqueMaskBySum.set(sum, mask)
      }
    }

    for (const [targetId, target] of targetUnits) {
      let uniqueMask = 0
      let matchCount = 0
      const minSum = Math.max(1, target - toleranceUnits)
      const maxSumForTarget = target + toleranceUnits
      for (let sum = minSum; sum <= maxSumForTarget; sum += 1) {
        if (ambiguousSums.has(sum)) {
          matchCount = 2
          break
        }
        const mask = uniqueMaskBySum.get(sum)
        if (mask === undefined) continue
        matchCount += 1
        if (matchCount > 1) break
        uniqueMask = mask
      }
      if (matchCount !== 1) continue
      const ids: string[] = []
      for (let index = 0; index < candidateCount; index += 1) {
        if ((uniqueMask & (1 << index)) !== 0) ids.push(candidates[index][0])
      }
      matches.set(targetId, ids)
    }
    return matches
  }

  let groupedPairingProgress = true
  while (groupedPairingProgress) {
    groupedPairingProgress = false

    const lossTargets = new Map([...availableLosses].map(([id, loss]) => [id, Math.abs(loss.amount)]))
    const lossMatches = findUniqueSubsets(lossTargets, [...availableGains.entries()], 0)
    const gainUsage = new Map<string, number>()
    for (const subset of lossMatches.values()) {
      for (const gainId of subset) gainUsage.set(gainId, (gainUsage.get(gainId) ?? 0) + 1)
    }
    for (const [lossId, subset] of lossMatches) {
      if (subset.some((gainId) => gainUsage.get(gainId) !== 1)) continue
      for (const gainId of subset) pair(lossId, gainId)
      groupedPairingProgress = true
    }

    const gainTargets = new Map([...availableGains].map(([id, gain]) => [id, gain.amount]))
    const gainMatches = findUniqueSubsets(gainTargets, [...availableLosses.entries()], 0)
    const lossUsage = new Map<string, number>()
    for (const subset of gainMatches.values()) {
      for (const lossId of subset) lossUsage.set(lossId, (lossUsage.get(lossId) ?? 0) + 1)
    }
    for (const [gainId, subset] of gainMatches) {
      if (subset.some((lossId) => lossUsage.get(lossId) !== 1)) continue
      for (const lossId of subset) pair(lossId, gainId)
      groupedPairingProgress = true
    }
  }

  // Deuxième passe : rapprochements proches, mais pas strictement égaux. Les
  // superficies étant entières, l'écart d'au plus 1 km² est classé supposé ;
  // il ne modifie jamais les montants en fractions de km².
  let assumedProgress = true
  while (assumedProgress) {
    assumedProgress = false
    const candidates: Array<{ lossId: string; gainId: string; difference: number }> = []
    const lossCandidateCounts = new Map<string, number>()
    const gainCandidateCounts = new Map<string, number>()
    const gainsByRoundedAmount = new Map<number, Array<[string, ResidualTerritoryDelta]>>()
    for (const [gainId, gain] of availableGains) {
      const key = Math.round(gain.amount)
      const bucket = gainsByRoundedAmount.get(key) ?? []
      bucket.push([gainId, gain])
      gainsByRoundedAmount.set(key, bucket)
    }
    for (const [lossId, loss] of availableLosses) {
      const lossAmount = Math.abs(loss.amount)
      const rounded = Math.round(lossAmount)
      for (let key = rounded - 1; key <= rounded + 1; key += 1) {
        for (const [gainId, gain] of gainsByRoundedAmount.get(key) ?? []) {
          const difference = Math.abs(lossAmount - gain.amount)
          if (difference > TERRITORY_MOVEMENT_TOLERANCE_KM2 || difference <= 0.01) continue
          candidates.push({ lossId, gainId, difference })
          lossCandidateCounts.set(lossId, (lossCandidateCounts.get(lossId) ?? 0) + 1)
          gainCandidateCounts.set(gainId, (gainCandidateCounts.get(gainId) ?? 0) + 1)
        }
      }
    }
    let selected: { lossId: string; gainId: string; difference: number } | null = null
    for (const candidate of candidates) {
      if (lossCandidateCounts.get(candidate.lossId) !== 1 || gainCandidateCounts.get(candidate.gainId) !== 1) continue
      if (!selected || candidate.difference < selected.difference) selected = candidate
    }
    if (selected) {
      pair(selected.lossId, selected.gainId, 'assumed')
      assumedProgress = true
    }
  }

  // Dernière sous-passe composée approximative : même principe de combinaison
  // unique, avec une tolérance maximale de 1 km² et une classification supposée.
  let assumedGroupedProgress = true
  while (assumedGroupedProgress) {
    assumedGroupedProgress = false
    const lossTargets = new Map([...availableLosses].map(([id, loss]) => [id, Math.abs(loss.amount)]))
    const lossMatches = findUniqueSubsets(lossTargets, [...availableGains.entries()], TERRITORY_MOVEMENT_TOLERANCE_KM2)
    const gainUsage = new Map<string, number>()
    for (const subset of lossMatches.values()) for (const gainId of subset) gainUsage.set(gainId, (gainUsage.get(gainId) ?? 0) + 1)
    for (const [lossId, subset] of lossMatches) {
      if (subset.some((gainId) => gainUsage.get(gainId) !== 1)) continue
      for (const gainId of subset) pair(lossId, gainId, 'assumed')
      assumedGroupedProgress = true
    }

    const gainTargets = new Map([...availableGains].map(([id, gain]) => [id, gain.amount]))
    const gainMatches = findUniqueSubsets(gainTargets, [...availableLosses.entries()], TERRITORY_MOVEMENT_TOLERANCE_KM2)
    const lossUsage = new Map<string, number>()
    for (const subset of gainMatches.values()) for (const lossId of subset) lossUsage.set(lossId, (lossUsage.get(lossId) ?? 0) + 1)
    for (const [gainId, subset] of gainMatches) {
      if (subset.some((lossId) => lossUsage.get(lossId) !== 1)) continue
      for (const lossId of subset) pair(lossId, gainId, 'assumed')
      assumedGroupedProgress = true
    }
  }

  // Dernière passe globale : les sous-ensembles uniques sont utiles pour
  // identifier les liaisons les plus simples, mais leur ambiguïté ne doit pas
  // laisser artificiellement une perte sans bénéficiaire alors que le volume
  // total des gains suffit. On distribue alors chaque perte restante sur les
  // gains disponibles, en privilégiant les indices de combat (défaite source +
  // victoire cible), puis les montants les plus proches. Ces liens sont marqués
  // « supposés » : le destinataire est reconstitué, la nature exacte ne l'est pas.
  const remainingLossTotal = [...availableLosses.values()].reduce((sum, item) => sum + Math.round(Math.abs(item.amount)), 0)
  const remainingGainTotal = [...availableGains.values()].reduce((sum, item) => sum + Math.round(item.amount), 0)
  if (remainingLossTotal > 0 && remainingGainTotal >= remainingLossTotal) {
    const counterEvidence = (lossId: string, gainId: string) => {
      const fromPrevious = previousById.get(lossId)
      const fromCurrent = currentById.get(lossId)
      const toPrevious = previousById.get(gainId)
      const toCurrent = currentById.get(gainId)
      const sourceDefeats = fromPrevious?.military_defeats !== null && fromPrevious?.military_defeats !== undefined
        && fromCurrent?.military_defeats !== null && fromCurrent?.military_defeats !== undefined
        ? Math.max(0, n(fromCurrent.military_defeats) - n(fromPrevious.military_defeats)) : 0
      const targetVictories = toPrevious?.military_victories !== null && toPrevious?.military_victories !== undefined
        && toCurrent?.military_victories !== null && toCurrent?.military_victories !== undefined
        ? Math.max(0, n(toCurrent.military_victories) - n(toPrevious.military_victories)) : 0
      return sourceDefeats > 0 && targetVictories > 0 ? 2 : sourceDefeats > 0 || targetVictories > 0 ? 1 : 0
    }
    const lossOrder = [...availableLosses.entries()].sort((a, b) =>
      Math.abs(b[1].amount) - Math.abs(a[1].amount) || a[0].localeCompare(b[0]),
    )
    for (const [lossId] of lossOrder) {
      while (availableLosses.has(lossId)) {
        const loss = availableLosses.get(lossId)!
        let bestGainId: string | null = null
        let bestEvidence = -1
        let bestDifference = Number.POSITIVE_INFINITY
        for (const [gainId, gain] of availableGains) {
          if (gain.amount <= 0) continue
          const evidence = counterEvidence(lossId, gainId)
          const difference = Math.abs(Math.abs(loss.amount) - gain.amount)
          if (
            evidence > bestEvidence
            || (evidence === bestEvidence && difference < bestDifference)
            || (evidence === bestEvidence && difference === bestDifference && bestGainId !== null && gainId.localeCompare(bestGainId) < 0)
          ) {
            bestGainId = gainId
            bestEvidence = evidence
            bestDifference = difference
          }
        }
        if (!bestGainId) break
        pair(lossId, bestGainId, bestEvidence === 2 ? 'certain_pending' : 'assumed')
      }
    }
  }

  const lossesFullyMatched = availableLosses.size === 0
  for (const [id, item] of availableGains) residualDeltas.set(id, item)
  for (const [id, item] of availableLosses) residualDeltas.set(id, item)
  return { movements, residualDeltas, lossesFullyMatched }
}

function buildUnattributedSnapshotMovements(
  residualDeltas: Map<string, ResidualTerritoryDelta>,
  turn: number,
  previousTurn: number,
  observation: Pick<Movement, 'observedFromTurn' | 'observedFromSnapshotId' | 'observedToSnapshotId' | 'observedFromAt' | 'observedAt'>,
): Movement[] {
  const movements: Movement[] = []
  for (const item of residualDeltas.values()) {
    if (Math.abs(item.amount) <= TERRITORY_MOVEMENT_EPSILON_KM2) continue
    const countryId = snapshotMovementId(item.country)
    const allianceId = item.country.alliance_id ?? null
    const allianceName = allianceId ? normalizedAllianceName(item.country.alliance_name) : 'Sans alliance'
    if (item.amount > 0) {
      movements.push({
        turn,
        observedFromTurn: previousTurn,
        fromId: UNATTRIBUTED_SNAPSHOT_SOURCE_ID,
        fromName: 'Origine non identifiée',
        fromAllianceId: null,
        fromAllianceName: 'Origine non identifiée',
        toId: countryId,
        toName: item.country.country_name,
        toAllianceId: allianceId,
        toAllianceName: allianceName,
        amount: item.amount,
        outcome: 'unattributed',
        source: 'snapshot',
        classification: 'unresolved',
        ...observation,
      })
    } else {
      movements.push({
        turn,
        observedFromTurn: previousTurn,
        fromId: countryId,
        fromName: item.country.country_name,
        fromAllianceId: allianceId,
        fromAllianceName: allianceName,
        toId: UNATTRIBUTED_SNAPSHOT_SOURCE_ID,
        toName: 'Destination non identifiée',
        toAllianceId: null,
        toAllianceName: 'Destination non identifiée',
        amount: Math.abs(item.amount),
        outcome: 'unattributed',
        source: 'snapshot',
        classification: 'unresolved',
        ...observation,
      })
    }
  }
  return movements
}



function deduplicateMovements(movements: Movement[]): Movement[] {
  const seen = new Set<string>()
  return movements.filter((movement) => {
    const observationKey = movement.observedFromSnapshotId && movement.observedToSnapshotId
      ? `${movement.observedFromSnapshotId}>${movement.observedToSnapshotId}`
      : 'timeline'
    const key = `${movement.turn}:${normalizeCountryName(movement.fromName)}>${normalizeCountryName(movement.toName)}:${movement.amount}:${movement.outcome}:${movement.source}:${observationKey}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function assignOfficialMovementsToSnapshotIntervals(
  officialMovements: Movement[],
  snapshotRuns: SnapshotRun[],
): { byInterval: Map<number, Movement[]>; unassigned: Movement[]; intervals: Map<number, SnapshotIntervalContext> } {
  const byInterval = new Map<number, Movement[]>()
  const unassigned: Movement[] = []
  const intervals = new Map<number, SnapshotIntervalContext>()
  if (snapshotRuns.length < 2) return { byInterval, unassigned: [...officialMovements], intervals }

  // Prépare une seule fois les deltas et les index d'identité de chaque intervalle.
  // Avant ce correctif, chaque guerre recalculait les deltas et reconstruisait
  // tous les identifiants des captures antérieures : O(guerres × captures² × pays).
  const knownBefore = new Set<string>(snapshotRuns[0].knownCountryIds.map((id) => `country:${id}`))
  // Indexer chaque capture une seule fois : le même index sert d'abord comme
  // capture courante, puis comme capture précédente à l'intervalle suivant.
  // Cela évite de reconstruire plusieurs Maps identiques pour chaque intervalle.
  const runIndexes = snapshotRuns.map((run) => {
    const byId = new Map<string, SnapshotCountry>()
    const identityByMovementId = new Map<string, string>()
    for (const country of run.countries) {
      const identity = snapshotIdentityKey(country)
      byId.set(identity, country)
      const movementId = snapshotMovementId(country)
      if (!identityByMovementId.has(movementId)) identityByMovementId.set(movementId, identity)
      const countryId = String(country.country_id)
      if (!identityByMovementId.has(countryId)) identityByMovementId.set(countryId, identity)
    }
    return { byId, identityByMovementId }
  })
  for (let index = 1; index < snapshotRuns.length; index += 1) {
    const previous = snapshotRuns[index - 1]
    const current = snapshotRuns[index]
    const previousIndex = runIndexes[index - 1]
    const currentIndex = runIndexes[index]
    const deltas = getSnapshotTerritoryDeltas(previous.countries, current.countries, knownBefore, previousIndex.byId)
    const hasTerritorialMovement = [...deltas.values()].some(
      (delta) => Math.abs(delta.amount) > TERRITORY_MOVEMENT_EPSILON_KM2,
    )
    intervals.set(index, {
      index,
      fromTurn: previous.gameTurn,
      toTurn: current.gameTurn,
      previousById: previousIndex.byId,
      currentById: currentIndex.byId,
      previousIdentityByMovementId: previousIndex.identityByMovementId,
      currentIdentityByMovementId: currentIndex.identityByMovementId,
      deltas,
      hasTerritorialMovement,
    })
    for (const id of current.knownCountryIds) knownBefore.add(`country:${id}`)
  }

  const orderedIntervals = [...intervals.values()]
  const intervalTurnsAreMonotonic = orderedIntervals.every((interval, index) =>
    index === 0 || interval.toTurn >= orderedIntervals[index - 1].toTurn,
  )

  for (const movement of officialMovements) {
    if (movement.outcome !== 'victory' || movement.amount <= 0) {
      unassigned.push(movement)
      continue
    }

    let bestIndex: number | null = null
    let bestScore = Number.POSITIVE_INFINITY
    let isCoveredBySnapshots = false
    // Les intervalles sont ordonnés et leurs bornes sont monotones. On cherche
    // par dichotomie le premier dont la borne haute atteint le tour de la guerre,
    // puis on ne parcourt que les éventuels intervalles chevauchants de ce tour.
    let low = 0
    let high = orderedIntervals.length
    if (intervalTurnsAreMonotonic) {
      while (low < high) {
        const middle = (low + high) >>> 1
        if (orderedIntervals[middle].toTurn < movement.turn) low = middle + 1
        else high = middle
      }
    }
    const firstCandidateIndex = intervalTurnsAreMonotonic ? low : 0
    for (let intervalIndex = firstCandidateIndex; intervalIndex < orderedIntervals.length; intervalIndex += 1) {
      const interval = orderedIntervals[intervalIndex]
      if (intervalTurnsAreMonotonic && interval.fromTurn > movement.turn) break
      if (movement.turn < interval.fromTurn || movement.turn > interval.toTurn) continue
      isCoveredBySnapshots = true

      const fromIdentity = interval.previousIdentityByMovementId.get(movement.fromId)
        ?? interval.currentIdentityByMovementId.get(movement.fromId) ?? movement.fromId
      const toIdentity = interval.previousIdentityByMovementId.get(movement.toId)
        ?? interval.currentIdentityByMovementId.get(movement.toId) ?? movement.toId
      const fromDelta = interval.deltas.get(fromIdentity)?.amount ?? null
      const toDelta = interval.deltas.get(toIdentity)?.amount ?? null
      const sourceMatches = fromDelta !== null && fromDelta < -TERRITORY_MOVEMENT_TOLERANCE_KM2
      const targetMatches = toDelta !== null && toDelta > TERRITORY_MOVEMENT_TOLERANCE_KM2
      if (!sourceMatches && !targetMatches) continue

      const scoreDelta = (delta: number | null, expectedSign: 'positive' | 'negative') => {
        if (delta === null) return movement.amount * 1.5
        const matchesSign = expectedSign === 'positive'
          ? delta > TERRITORY_MOVEMENT_TOLERANCE_KM2
          : delta < -TERRITORY_MOVEMENT_TOLERANCE_KM2
        return matchesSign
          ? Math.abs(Math.abs(delta) - movement.amount)
          : movement.amount + Math.abs(delta)
      }
      const score = scoreDelta(fromDelta, 'negative') + scoreDelta(toDelta, 'positive')
      // L'ancien tri sélectionnait le score minimum puis l'index le plus récent.
      if (score < bestScore || (score === bestScore && interval.index > (bestIndex ?? -1))) {
        bestScore = score
        bestIndex = interval.index
      }
    }

    if (bestIndex !== null) {
      const existing = byInterval.get(bestIndex)
      if (existing) existing.push(movement)
      else byInterval.set(bestIndex, [movement])
      continue
    }

    // Sans variation concordante, une guerre couverte par les snapshots ne doit
    // pas être ajoutée une seconde fois. Hors couverture, la chronologie prévaut.
    if (!isCoveredBySnapshots) unassigned.push(movement)
  }

  return { byInterval, unassigned, intervals }
}

function snapshotIdentityKey(country: SnapshotCountry): string {
  // L'identifiant Anathas reste stable même si le lien interne vers players est
  // absent ou réparé entre deux captures.
  return `country:${String(country.country_id)}`
}

function snapshotMovementId(country: SnapshotCountry): string {
  // Les API UI utilisent encore le player_id interne comme identifiant de filtre.
  return String(country.player_id ?? country.country_id)
}

function buildSnapshotIdentityLookup(
  previous: SnapshotCountry[],
  current: SnapshotCountry[] = [],
): Map<string, string> {
  const lookup = new Map<string, string>()
  const addCountries = (countries: SnapshotCountry[]) => {
    for (const country of countries) {
      const identity = snapshotIdentityKey(country)
      const movementId = snapshotMovementId(country)
      const countryId = String(country.country_id)
      if (!lookup.has(movementId)) lookup.set(movementId, identity)
      if (!lookup.has(countryId)) lookup.set(countryId, identity)
    }
  }
  addCountries(previous)
  addCountries(current)
  return lookup
}

function accumulateOfficialMovementChanges(
  gains: Map<string, TerritoryChange>,
  losses: Map<string, TerritoryChange>,
  movements: Movement[],
) {
  for (const movement of movements) {
    if (movement.outcome !== 'victory' || movement.amount <= 0) continue
    accumulateChanges(gains, [{
      countryId: movement.toId,
      country: movement.toName,
      allianceId: movement.toAllianceId,
      allianceName: movement.toAllianceName,
      amount: movement.amount,
      battleDelta: 0,
      counterpart: movement.fromName,
      attributed: true,
      lastObservedTurn: movement.turn,
    }])
    accumulateChanges(losses, [{
      countryId: movement.fromId,
      country: movement.fromName,
      allianceId: movement.fromAllianceId,
      allianceName: movement.fromAllianceName,
      amount: movement.amount,
      battleDelta: 0,
      counterpart: movement.toName,
      attributed: true,
      lastObservedTurn: movement.turn,
    }])
  }
}

function summarizeTerritorialChanges(
  current: SnapshotCountry[],
  previous: SnapshotCountry[],
  knownMovements: Movement[],
  turn: number,
  knownBeforeCountryIds: Set<string> = new Set(),
  intervalContext?: SnapshotIntervalContext,
) {
  const previousByCountry = intervalContext?.previousById ?? new Map(previous.map((country) => [snapshotIdentityKey(country), country]))
  const currentByCountry = intervalContext?.currentById ?? new Map(current.map((country) => [snapshotIdentityKey(country), country]))
  const deltasById = intervalContext?.deltas ?? getSnapshotTerritoryDeltas(previous, current, knownBeforeCountryIds, previousByCountry)
  const explainedGainTotals = new Map<string, number>()
  const explainedLossTotals = new Map<string, number>()
  const gainCounterparts = new Map<string, Set<string>>()
  const lossCounterparts = new Map<string, Set<string>>()
  const metadataById = new Map<string, SnapshotCountry>(previousByCountry)
  for (const [id, country] of currentByCountry) metadataById.set(id, country)
  const resolveIdentity = (movementId: string): string => {
    if (intervalContext) {
      return intervalContext.previousIdentityByMovementId.get(movementId)
        ?? intervalContext.currentIdentityByMovementId.get(movementId)
        ?? movementId
    }
    return buildSnapshotIdentityLookup(previous, current).get(movementId) ?? movementId
  }

  const explainedMovements = knownMovements.filter((movement) =>
    movement.amount > 0 && (
      movement.outcome === 'victory'
      || movement.outcome === 'exchange'
    ),
  )
  for (const movement of explainedMovements) {
    const toIdentity = resolveIdentity(movement.toId)
    const fromIdentity = resolveIdentity(movement.fromId)
    explainedGainTotals.set(toIdentity, (explainedGainTotals.get(toIdentity) ?? 0) + movement.amount)
    const gainNames = gainCounterparts.get(toIdentity) ?? new Set<string>()
    gainNames.add(movement.fromName)
    gainCounterparts.set(toIdentity, gainNames)
    explainedLossTotals.set(fromIdentity, (explainedLossTotals.get(fromIdentity) ?? 0) + movement.amount)
    const lossNames = lossCounterparts.get(fromIdentity) ?? new Set<string>()
    lossNames.add(movement.toName)
    lossCounterparts.set(fromIdentity, lossNames)
    if (!metadataById.has(toIdentity)) {
      metadataById.set(toIdentity, {
        game_turn: turn, country_id: movement.toId, player_id: movement.toId,
        country_name: movement.toName, alliance_id: movement.toAllianceId,
        alliance_name: movement.toAllianceName, land_size: null,
        military_victories: null, military_defeats: null, population: null, research_points: null,
      })
    }
    if (!metadataById.has(fromIdentity)) {
      metadataById.set(fromIdentity, {
        game_turn: turn, country_id: movement.fromId, player_id: movement.fromId,
        country_name: movement.fromName, alliance_id: movement.fromAllianceId,
        alliance_name: movement.fromAllianceName, land_size: null,
        military_victories: null, military_defeats: null, population: null, research_points: null,
      })
    }
  }

  const allIds = new Set([...deltasById.keys(), ...explainedGainTotals.keys(), ...explainedLossTotals.keys()])
  const gains: TerritoryChange[] = []
  const losses: TerritoryChange[] = []
  for (const id of allIds) {
    const country = currentByCountry.get(id) ?? previousByCountry.get(id) ?? metadataById.get(id)
    if (!country) continue
    const delta = deltasById.get(id)?.amount ?? 0
    const observedGain = Math.max(0, delta)
    const observedLoss = Math.max(0, -delta)
    const explainedGain = explainedGainTotals.get(id) ?? 0
    const explainedLoss = explainedLossTotals.get(id) ?? 0
    const gainAmount = Math.max(observedGain, explainedGain)
    const lossAmount = Math.max(observedLoss, explainedLoss)
    const allianceId = country.alliance_id ?? null
    const allianceName = allianceId ? normalizedAllianceName(country.alliance_name) : 'Sans alliance'
    const old = previousByCountry.get(id)
    const currentCountry = currentByCountry.get(id)
    const battleDelta = old && currentCountry
      ? n(currentCountry.military_victories) - n(old.military_victories)
      : 0

    if (gainAmount > TERRITORY_MOVEMENT_EPSILON_KM2) {
      gains.push({
        countryId: snapshotMovementId(country), country: country.country_name, allianceId, allianceName,
        amount: gainAmount,
        battleDelta,
        counterpart: gainCounterparts.get(id) ? [...gainCounterparts.get(id)!].join(', ') : null,
        attributed: explainedGain > 0 && gainAmount <= explainedGain + TERRITORY_MOVEMENT_EPSILON_KM2,
        lastObservedTurn: turn,
      })
    }
    if (lossAmount > TERRITORY_MOVEMENT_EPSILON_KM2) {
      losses.push({
        countryId: snapshotMovementId(country), country: country.country_name, allianceId, allianceName,
        amount: lossAmount,
          battleDelta: old && currentCountry ? n(currentCountry.military_defeats) - n(old.military_defeats) : 0,
        counterpart: lossCounterparts.get(id) ? [...lossCounterparts.get(id)!].join(', ') : null,
        attributed: explainedLoss > 0 && lossAmount <= explainedLoss + TERRITORY_MOVEMENT_EPSILON_KM2,
        lastObservedTurn: turn,
      })
    }
  }

  return { gains, losses }
}

function accumulateChanges(target: Map<string, TerritoryChange>, changes: TerritoryChange[]) {
  for (const change of changes) {
    const previous = target.get(change.countryId)
    if (!previous) {
      target.set(change.countryId, { ...change })
      continue
    }
    target.set(change.countryId, {
      ...previous,
      country: change.country,
      allianceId: change.allianceId,
      allianceName: change.allianceName,
      amount: previous.amount + change.amount,
      battleDelta: previous.battleDelta + change.battleDelta,
      counterpart: change.counterpart ?? previous.counterpart,
      attributed: previous.attributed || change.attributed,
      lastObservedTurn: Math.max(previous.lastObservedTurn, change.lastObservedTurn),
    })
  }
}

function normalizeCountryName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('fr')
    .replace(/[’'`]/g, '')
    .replace(/[^a-z0-9]/g, '')
}

function decodeHtmlEntities(value: string): string {
  const named: Record<string, string> = {
    nbsp: ' ', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>',
    eacute: 'é', egrave: 'è', ecirc: 'ê', agrave: 'à', acirc: 'â',
    ccedil: 'ç', ugrave: 'ù', ucirc: 'û', ocirc: 'ô', icirc: 'î',
    oelig: 'œ', OElig: 'Œ', aelig: 'æ', AElig: 'Æ', ntilde: 'ñ', Ntilde: 'Ñ',
    rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…', euro: '€',
    Eacute: 'É', Egrave: 'È', Ecirc: 'Ê', Agrave: 'À', Ccedil: 'Ç',
  }
  return value
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, token: string) => {
      if (token[0] === '#') {
        const hex = token[1]?.toLowerCase() === 'x'
        const code = Number.parseInt(token.slice(hex ? 2 : 1), hex ? 16 : 10)
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return entity
        try { return String.fromCodePoint(code) } catch { return entity }
      }
      return named[token] ?? named[token.toLowerCase()] ?? entity
    })
}

function extractVisibleTimelineText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]*>/g, ' '),
  ).replace(/[\u00a0\u202f\t\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
}

function parseTimelineTerritoryAmount(raw: string): number {
  let normalized = raw.trim().replace(/[\s'’\u00a0\u202f]/g, '')
  const lastComma = normalized.lastIndexOf(',')
  const lastDot = normalized.lastIndexOf('.')

  if (lastComma >= 0 && lastDot >= 0) {
    // Le séparateur le plus à droite est décimal ; l'autre sert au groupement.
    if (lastComma > lastDot) {
      normalized = normalized.replace(/\./g, '').replace(',', '.')
    } else {
      normalized = normalized.replace(/,/g, '')
    }
  } else if (lastComma >= 0) {
    normalized = normalized.replace(',', '.')
  } else if (/^\d{1,3}(?:\.\d{3})+$/.test(normalized)) {
    // En français, le point peut aussi être utilisé comme séparateur de milliers.
    normalized = normalized.replace(/\./g, '')
  }

  const amount = Number(normalized)
  return Number.isFinite(amount) && amount > 0 ? amount : 0
}

export function parseOfficialWarHistory(html: string): ParsedOfficialTimeline {
  const text = extractVisibleTimelineText(html)
  const cycleMarkers = [...text.matchAll(/\bCycle(?:\s+actuel)?\s*:?\s+(\d+)\b/gi)]
  const wars: OfficialWar[] = []
  const aliases: OfficialCountryAlias[] = []

  for (let cycleIndex = 0; cycleIndex < cycleMarkers.length; cycleIndex += 1) {
    const marker = cycleMarkers[cycleIndex]
    const turn = Number(marker[1])
    const segmentStart = (marker.index ?? 0) + marker[0].length
    const segmentEnd = cycleMarkers[cycleIndex + 1]?.index ?? text.length
    const cycleSegment = text.slice(segmentStart, segmentEnd)
    const renamePattern = /Le pays\s+(.+?)(?:\s+\(dirigé par[^)]*\))?\s+a été renommé\s+(.+?)(?:\s+\(dirigé par[^)]*\)|\s+par son dirigeant\b)/gi
    for (const rename of cycleSegment.matchAll(renamePattern)) {
      const oldName = rename[1]?.trim()
      const newName = rename[2]?.trim()
      if (oldName && newName) aliases.push({ oldName, newName, turn })
    }
    const warMarkers = [...cycleSegment.matchAll(/\bGuerre\s*:\s*/gi)]

    for (let warIndex = 0; warIndex < warMarkers.length; warIndex += 1) {
      const warMarker = warMarkers[warIndex]
      const eventStart = (warMarker.index ?? 0) + warMarker[0].length
      const eventEnd = warMarkers[warIndex + 1]?.index ?? cycleSegment.length
      const eventText = cycleSegment.slice(eventStart, eventEnd)
      const victory = eventText.match(/Victoire\s+de\s+(.+?)\s+contre\s+(.+?)\s+après\s+\d+\s+cycles?\b/i)

      if (victory) {
        const hasTerritoryLabel = /Territoire\s+conquis\s*:/i.test(eventText)
        const territoryMatch = eventText.match(/Territoire\s+conquis\s*:\s*([\d\s'’.,\u00a0\u202f]+)\s*km(?:²|2)/i)
        if (hasTerritoryLabel && !territoryMatch) {
          throw new Error(`Le bilan de guerre du cycle ${turn} annonce un territoire conquis, mais sa superficie est illisible : ${eventText.slice(0, 180)}`)
        }
        // Une victoire militaire n'implique pas nécessairement une conquête.
        // En l'absence de la mention "Territoire conquis", on conserve la guerre
        // officielle avec un montant nul au lieu de rejeter toute la chronologie.
        const territory = territoryMatch
          ? parseTimelineTerritoryAmount(territoryMatch[1])
          : 0
        wars.push({
          turn,
          outcome: 'victory',
          winnerName: victory[1].trim(),
          loserName: victory[2].trim(),
          partyOneName: null,
          partyTwoName: null,
          territory: Number.isFinite(territory) && territory > 0 ? territory : 0,
        })
        continue
      }

      const peace = eventText.match(/Traité\s+de\s+paix\s+signé\s+après\s+\d+\s+cycles?\s+de\s+conflit/i)
      if (!peace) {
        throw new Error(`Événement de guerre non reconnu dans la chronologie (cycle ${turn}) : ${eventText.slice(0, 180)}`)
      }
      const titleEnd = eventText.search(/Traité\s+de\s+paix\s+signé/i)
      const title = (titleEnd >= 0 ? eventText.slice(0, titleEnd) : '').trim()
      const parties = title.match(/^(.+?)\s+c\.\s+(.+)$/i)
      if (!parties) {
        throw new Error(`Parties du traité de paix non reconnues dans la chronologie (cycle ${turn}) : ${title.slice(0, 180)}`)
      }
      wars.push({
        turn,
        outcome: 'peace',
        winnerName: null,
        loserName: null,
        partyOneName: parties[1].trim(),
        partyTwoName: parties[2].trim(),
        territory: 0,
      })
    }
  }

  if (/(?:Victoire\s+de|Traité\s+de\s+paix\s+signé)/i.test(text) && wars.length === 0) {
    throw new Error('Le format des bilans de guerre de la chronologie Anathas a changé : aucun événement terminé n’a pu être interprété.')
  }

  // La page officielle est déjà ordonnée du plus récent au plus ancien ; le tri
  // stable conserve l'ordre des guerres présentées à l'intérieur d'un même cycle.
  return {
    wars: wars.sort((a, b) => b.turn - a.turn),
    aliases,
  }
}

async function getOfficialWarHistory(): Promise<OfficialWarHistory> {
  if (officialTimelineCache && Date.now() - officialTimelineCache.fetchedAt < OFFICIAL_TIMELINE_CACHE_MS) {
    return { wars: officialTimelineCache.wars, aliases: officialTimelineCache.aliases, available: true, stale: false }
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8_000)
  try {
    const response = await fetch(OFFICIAL_TIMELINE_URL, {
      method: 'GET',
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
      },
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`Chronologie Anathas indisponible (${response.status}).`)
    const html = await response.text()
    const parsed = parseOfficialWarHistory(html)
    officialTimelineCache = { fetchedAt: Date.now(), ...parsed }
    return { ...parsed, available: true, stale: false }
  } catch (error) {
    if (officialTimelineCache) {
      console.warn('[World] Chronologie Anathas inaccessible ; utilisation du dernier historique en cache.', error)
      return { wars: officialTimelineCache.wars, aliases: officialTimelineCache.aliases, available: false, stale: true }
    }
    console.warn('[World] Impossible de charger la chronologie officielle Anathas.', error)
    return { wars: [], aliases: [], available: false, stale: false }
  } finally {
    clearTimeout(timeout)
  }
}

function buildSnapshotNameIndex(
  snapshotsByTurn: Map<number, SnapshotCountry[]>,
): Map<number, Map<string, SnapshotCountry>> {
  const index = new Map<number, Map<string, SnapshotCountry>>()
  for (const [turn, countries] of snapshotsByTurn) {
    const byName = new Map<string, SnapshotCountry>()
    for (const country of countries) {
      const normalized = normalizeCountryName(country.country_name)
      if (normalized && !byName.has(normalized)) byName.set(normalized, country)
    }
    index.set(turn, byName)
  }
  return index
}

function findSnapshotForCountryName(
  name: string,
  turn: number,
  snapshotNameIndex: Map<number, Map<string, SnapshotCountry>>,
  turns: number[],
): SnapshotCountry | undefined {
  const normalized = normalizeCountryName(name)
  if (!normalized) return undefined
  const exact = snapshotNameIndex.get(turn)?.get(normalized)
  if (exact) return exact

  // Recherche binaire du premier tour strictement supérieur : le fallback
  // conserve l'ordre historique (dernier tour antérieur, puis premier suivant)
  // sans recréer deux tableaux filtrés/triés pour chaque protagoniste.
  let low = 0
  let high = turns.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (turns[middle] <= turn) low = middle + 1
    else high = middle
  }
  for (let index = low - 1; index >= 0; index -= 1) {
    const match = snapshotNameIndex.get(turns[index])?.get(normalized)
    if (match) return match
  }
  for (let index = low; index < turns.length; index += 1) {
    const match = snapshotNameIndex.get(turns[index])?.get(normalized)
    if (match) return match
  }
  return undefined
}

function resolveTimelineCountryAlias(name: string, aliasesByOldName: Map<string, string>): string {
  let resolved = name
  const visited = new Set<string>()
  while (true) {
    const key = normalizeCountryName(resolved)
    const next = aliasesByOldName.get(key)
    if (!next || visited.has(key)) return resolved
    visited.add(key)
    resolved = next
  }
}

function mapOfficialWarsToMovements(
  wars: OfficialWar[],
  snapshotsByTurn: Map<number, SnapshotCountry[]>,
  turns: number[],
  aliases: OfficialCountryAlias[],
): Movement[] {
  const snapshotNameIndex = buildSnapshotNameIndex(snapshotsByTurn)
  const aliasesByOldName = new Map(aliases.map((alias) => [normalizeCountryName(alias.oldName), alias.newName]))
  const resolveAlias = (name: string) => resolveTimelineCountryAlias(name, aliasesByOldName)

  return wars.map((war) => {
    const fromTimelineName = war.outcome === 'victory' ? war.loserName! : war.partyOneName!
    const toTimelineName = war.outcome === 'victory' ? war.winnerName! : war.partyTwoName!
    // On privilégie d'abord une correspondance historique directe. Si le nom a
    // été remplacé avant la première capture disponible, on suit la chaîne d'alias.
    const fromCountry = findSnapshotForCountryName(fromTimelineName, war.turn, snapshotNameIndex, turns)
      ?? findSnapshotForCountryName(resolveAlias(fromTimelineName), war.turn, snapshotNameIndex, turns)
    const toCountry = findSnapshotForCountryName(toTimelineName, war.turn, snapshotNameIndex, turns)
      ?? findSnapshotForCountryName(resolveAlias(toTimelineName), war.turn, snapshotNameIndex, turns)
    const fromName = fromCountry?.country_name ?? resolveAlias(fromTimelineName)
    const toName = toCountry?.country_name ?? resolveAlias(toTimelineName)
    const fromAllianceId = fromCountry?.alliance_id ?? null
    const toAllianceId = toCountry?.alliance_id ?? null
    return {
      turn: war.turn,
      fromId: fromCountry ? snapshotMovementId(fromCountry) : `country:${normalizeCountryName(fromName)}`,
      fromName,
      fromAllianceId,
      fromAllianceName: fromAllianceId ? normalizedAllianceName(fromCountry?.alliance_name) : 'Sans alliance',
      toId: toCountry ? snapshotMovementId(toCountry) : `country:${normalizeCountryName(toName)}`,
      toName,
      toAllianceId,
      toAllianceName: toAllianceId ? normalizedAllianceName(toCountry?.alliance_name) : 'Sans alliance',
      amount: Math.round(war.territory),
      outcome: war.outcome,
      source: 'official',
      classification: 'chronology_validated',
    }
  })
}

function buildAllianceRankings(countries: Array<any>) {
  const metrics = [
    ['economic', 'Potentiel économique', 'G'],
    ['technology', 'Productivité technologique', 'PTech / cycle'],
    ['military', 'Stockage militaire max', 'Mt - Soldats'],
    ['commodities', 'Commodités max', 'G'],
  ] as const

  return metrics.map(([key, label, unit]) => {
    const valueKey = key === 'economic' ? 'economic' : key === 'technology' ? 'techProductivity' : key
    const allianceTotals = new Map<string, { name: string; value: number; soldiers: number; members: number; allianceId: string; allianceName: string }>()
    const rows: Array<{
      id: string; name: string; value: number; soldiers: number; members: number;
      kind: 'alliance' | 'country'; allianceId: string | null; allianceName: string;
      playerHappiness?: string | number | null; happinessTriggerEnabled?: boolean; happinessTriggerThreshold?: number;
    }> = []

    for (const country of countries) {
      const value = n(country.values[valueKey])
      // Chaque pays reste visible même lorsqu'il appartient à une alliance.
      rows.push({
        id: `country:${country.playerId}`,
        name: country.name,
        value,
        soldiers: key === 'military' ? n(country.militarySoldiers) : 0,
        members: 1,
        kind: 'country',
        allianceId: country.allianceId ?? null,
        allianceName: country.allianceId ? normalizedAllianceName(country.allianceName) : 'Sans alliance',
        playerHappiness: country.playerHappiness ?? null,
        happinessTriggerEnabled: country.happinessTriggerEnabled !== false,
        happinessTriggerThreshold: n(country.happinessTriggerThreshold ?? 80),
      })

      if (country.allianceId) {
        const allianceId = String(country.allianceId)
        const existing = allianceTotals.get(allianceId) ?? {
          name: normalizedAllianceName(country.allianceName),
          value: 0,
          soldiers: 0,
          members: 0,
          allianceId,
          allianceName: normalizedAllianceName(country.allianceName),
        }
        existing.value += value
        if (key === 'military') existing.soldiers += n(country.militarySoldiers)
        existing.members += 1
        allianceTotals.set(allianceId, existing)
      }
    }

    for (const [allianceId, alliance] of allianceTotals) {
      rows.push({
        id: `alliance:${allianceId}`,
        name: alliance.name,
        value: alliance.value,
        soldiers: alliance.soldiers,
        members: alliance.members,
        kind: 'alliance',
        allianceId,
        allianceName: alliance.allianceName,
      })
    }

    rows.sort((a, b) => b.value - a.value || a.name.localeCompare(b.name, 'fr', { sensitivity: 'base', numeric: true }))
    return { key, label, unit, rows }
  })
}

function emptyAllianceRankings() {
  return [
    { key: 'economic', label: 'Potentiel économique', unit: 'G', rows: [] },
    { key: 'technology', label: 'Productivité technologique', unit: 'PTech / cycle', rows: [] },
    { key: 'military', label: 'Stockage militaire max', unit: 'Mt - Soldats', rows: [] },
    { key: 'commodities', label: 'Commodités max', unit: 'G', rows: [] },
  ]
}
