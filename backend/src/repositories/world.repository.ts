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
  // Sous-part du gain total attribuée à une expédition estimée.
  // Elle est affichée dans le graphique sans être ajoutée une seconde fois au total observé.
  expeditionAmount: number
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
  outcome: 'victory' | 'peace' | 'expedition' | 'exchange' | 'unattributed'
  source: 'official' | 'inferred' | 'expedition' | 'snapshot'
  classification?: 'chronology_validated' | 'certain_pending' | 'assumed' | 'expedition' | 'unresolved'
  expeditionAction?: 'allocation'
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

type OfficialExpeditionAward = {
  turn: number
  allianceName: string
  amount: number
}

type ParsedOfficialTimeline = {
  wars: OfficialWar[]
  aliases: OfficialCountryAlias[]
  expeditionAwards: OfficialExpeditionAward[]
}

type MappedExpeditionAward = OfficialExpeditionAward & {
  allianceId: string
}

type OfficialWarHistory = ParsedOfficialTimeline & {
  available: boolean
  stale: boolean
}

const EXPEDITION_SOURCE_ID = 'system:expedition'
const UNATTRIBUTED_SNAPSHOT_SOURCE_ID = 'system:snapshot-unattributed'
const BASE_COUNTRY_TERRITORY_KM2 = 270_000
const TERRITORY_MOVEMENT_TOLERANCE_KM2 = 1
const TERRITORY_MOVEMENT_EPSILON_KM2 = 0.01

const OFFICIAL_TIMELINE_URL = 'https://www.anathas.com/timeline.php'
const OFFICIAL_TIMELINE_CACHE_MS = 5 * 60 * 1000
let officialTimelineCache: { fetchedAt: number; wars: OfficialWar[]; aliases: OfficialCountryAlias[]; expeditionAwards: OfficialExpeditionAward[] } | null = null

export async function getWorldAnalytics(userId: string, requestedScenarioId?: string, requestedTurn?: number) {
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
  const snapshotRuns = await getSnapshotHistory(scenario.game_id)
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
  const officialWarHistory = await getOfficialWarHistory()
  const officialMovements = mapOfficialWarsToMovements(
    officialWarHistory.wars.filter((war) => historyThroughTurn !== null && war.turn + 10 <= historyThroughTurn),
    snapshotsByTurn,
    turns,
    officialWarHistory.aliases.filter((alias) => historyThroughTurn !== null && alias.turn <= historyThroughTurn),
  )
  const officialExpeditionAwards = mapOfficialExpeditionAwards(
    officialWarHistory.expeditionAwards.filter((award) => historyThroughTurn !== null && award.turn <= historyThroughTurn),
    snapshotsByTurn,
    turns,
  )
  if (currentTurn === null) {
    const gains = new Map<string, TerritoryChange>()
    const losses = new Map<string, TerritoryChange>()
    accumulateOfficialMovementChanges(gains, losses, officialMovements)
    return {
      currentTurn: null, previousTurn: null, firstCapturedTurn,
      alliances: [], countries: [], movements: deduplicateMovements(officialMovements), allianceExpeditionBalances: [], expeditionBlockedIntervals: [],
      warHistoryAvailable: officialWarHistory.available, warHistoryStale: officialWarHistory.stale,
      gains: [...gains.values()].sort((a, b) => b.amount - a.amount),
      losses: [...losses.values()].sort((a, b) => b.amount - a.amount),
      allianceRankings: emptyAllianceRankings(),
    }
  }
  const currentSnapshots = latestRunByTurn.get(currentTurn)?.countries ?? []
  const previousSnapshots = previousTurn === null ? [] : latestRunByTurn.get(previousTurn)?.countries ?? []

  const [currentPlayers, previousPlayers] = await Promise.all([
    getCurrentDashboard(userId, currentTurn, scenario.scenario_id),
    previousTurn === null ? Promise.resolve([]) : getCurrentDashboard(userId, previousTurn, scenario.scenario_id),
  ])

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
  const officialAssignments = assignOfficialMovementsToSnapshotIntervals(officialMovements, selectedSnapshotRuns)
  const expeditionBankBalances = new Map<string, number>()
  const appliedExpeditionAwards = new Set<MappedExpeditionAward>()
  const expeditionBlockedIntervals: Array<{ turn: number; unmatchedLossKm2: number }> = []
  const expeditionAllianceNames = new Map<string, string>()
  for (const award of officialExpeditionAwards) expeditionAllianceNames.set(award.allianceId, award.allianceName)

  const creditAwardsAvailableAt = (run: SnapshotRun) => {
    for (const award of officialExpeditionAwards) {
      if (appliedExpeditionAwards.has(award)) continue
      const awardAvailable = award.turn < run.gameTurn
        || (award.turn === run.gameTurn && run.snapshotPhase === 'end')
      if (!awardAvailable) continue
      expeditionBankBalances.set(award.allianceId,
        (expeditionBankBalances.get(award.allianceId) ?? 0) + award.amount)
      appliedExpeditionAwards.add(award)
    }
  }


  // Les crédits antérieurs à la première capture constituent le solde initial
  // connu des banques. Un prix du cycle courant n'est utilisable qu'après la
  // capture de clôture de ce cycle, jamais pour expliquer le mouvement qui
  // conduit à cette même capture.
  if (selectedSnapshotRuns[0]) {
    creditAwardsAvailableAt(selectedSnapshotRuns[0])
  }

  // Chaque paire de captures consécutives est traitée, même si les deux captures
  // appartiennent au même cycle (par exemple une capture « start » puis « end »).
  for (let index = 1; index < selectedSnapshotRuns.length; index += 1) {
    const previousRun = selectedSnapshotRuns[index - 1]
    const currentRun = selectedSnapshotRuns[index]
    const oldSnapshots = previousRun.countries
    const newSnapshots = currentRun.countries
    // Le solde est celui qui existait déjà au départ de l'intervalle. Le prix
    // annoncé dans le cycle courant ne sera crédité qu'au prochain intervalle.
    creditAwardsAvailableAt(previousRun)
    const officialInInterval = officialAssignments.byInterval.get(index) ?? []
    const knownBeforeInterval = new Set(
      selectedSnapshotRuns.slice(0, index).flatMap((run) => run.knownCountryIds.map((id) => `country:${id}`)),
    )
    const observation = {
      observedFromTurn: previousRun.gameTurn,
      observedFromSnapshotId: previousRun.snapshotId,
      observedToSnapshotId: currentRun.snapshotId,
      observedFromAt: toIsoString(previousRun.completedAt),
      observedAt: toIsoString(currentRun.completedAt),
    }

    // Les variations sont d'abord expliquées par les guerres officielles et
    // les transferts/échanges détectés. Les gains résiduels compatibles avec une
    // récompense et un solde de banque peuvent ensuite être expliqués par une
    // expédition. Les autres écarts, gains comme pertes, restent visibles comme
    // variations de snapshots non attribuées.
    const transfers = inferSnapshotTerritoryTransfers(
      oldSnapshots, newSnapshots, currentRun.gameTurn, officialInInterval, observation, knownBeforeInterval,
    )
    movements.push(...transfers.movements)
    const expeditionAllocations = allocateExpeditionBankTerritory(
      transfers.residualDeltas, expeditionBankBalances, currentRun.gameTurn, previousRun.gameTurn, observation,
      transfers.lossesFullyMatched,
    )
    movements.push(...expeditionAllocations)
    movements.push(...buildUnattributedSnapshotMovements(
      transfers.residualDeltas, currentRun.gameTurn, previousRun.gameTurn, observation,
    ))

    const explainedMovements = [...officialInInterval, ...transfers.movements, ...expeditionAllocations]
    const changes = summarizeTerritorialChanges(
      newSnapshots, oldSnapshots, explainedMovements, currentRun.gameTurn, knownBeforeInterval,
    )
    accumulateChanges(gainTotals, changes.gains)
    accumulateChanges(lossTotals, changes.losses)
  }

  // Créditer les dernières dotations connues pour afficher le solde calculé
  // même lorsqu’aucun intervalle de capture ultérieur ne les a encore consommées.
  const lastSnapshotRun = selectedSnapshotRuns.at(-1)
  if (lastSnapshotRun) {
    creditAwardsAvailableAt(lastSnapshotRun)
  }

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
  for (const award of officialExpeditionAwards) {
    allianceSet.set(award.allianceId, { allianceId: award.allianceId, allianceName: award.allianceName })
  }
  const alliances = [...allianceSet.entries()]
    .map(([id, value]) => ({ id, ...value }))
    .sort((a, b) => a.allianceName.localeCompare(b.allianceName, 'fr'))

  const allianceRankings = buildAllianceRankings(countries)
  const allianceExpeditionBalances = [...expeditionAllianceNames.entries()]
    .map(([allianceId, allianceName]) => ({
      allianceId, allianceName,
      remainingKm2: Math.max(0, expeditionBankBalances.get(allianceId) ?? 0),
    }))
    .sort((a, b) => a.allianceName.localeCompare(b.allianceName, 'fr'))

  return {
    currentTurn,
    previousTurn,
    firstCapturedTurn,
    alliances,
    countries,
    allianceExpeditionBalances,
    expeditionBlockedIntervals,
    movements: deduplicateMovements(movements).sort((a, b) => {
      const turnOrder = b.turn - a.turn
      if (turnOrder !== 0) return turnOrder
      const observedOrder = (b.observedAt ?? '').localeCompare(a.observedAt ?? '')
      if (observedOrder !== 0) return observedOrder
      const sourceOrder = { official: 0, inferred: 1, expedition: 2, snapshot: 3 } as const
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

async function getSnapshotHistory(gameId: string): Promise<SnapshotRun[]> {
  const result = await pool.query<SnapshotHistoryRow>(
    `SELECT r.snapshot_id::text AS snapshot_id, r.game_turn, r.snapshot_phase, r.status,
            r.scheduled_for, r.started_at, r.completed_at,
            r.expected_country_count, r.captured_country_count,
            c.country_id, c.player_id, c.country_name,
            c.alliance_id, c.alliance_name, c.land_size, c.raw_details, c.raw_ranking,
            c.military_victories, c.military_defeats, c.population, c.research_points
     FROM public.anathas_snapshot_runs r
     JOIN public.anathas_country_snapshots c ON c.snapshot_id = r.snapshot_id
     JOIN public.anathas_game_state gs ON gs.singleton = true
     WHERE gs.game_id = $1 AND r.status IN ('completed', 'partial')
       AND r.completed_at IS NOT NULL
       AND r.captured_country_count > 0
       AND r.snapshot_phase IN ('start', 'end')
       AND r.game_turn IS NOT NULL
     ORDER BY r.scheduled_for ASC, r.started_at ASC, r.snapshot_id ASC, c.country_id ASC`,
    [gameId],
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
    run.countries.push(country)
  }
  const orderedRuns = [...runs.values()].sort((a, b) =>
    compareSnapshotTimes(a.scheduledFor, b.scheduledFor)
      || compareSnapshotTimes(a.startedAt, b.startedAt)
      || compareSnapshotTimes(a.completedAt, b.completedAt)
      || a.snapshotId.localeCompare(b.snapshotId, undefined, { numeric: true }),
  )
  // La file contient aussi les pays attendus dont la fiche détaillée a échoué.
  // On conserve leur identité pour qu'une réapparition après une capture partielle
  // ne soit jamais prise pour la fondation d'un nouveau pays à 270 000 km².
  for (const run of orderedRuns) {
    run.knownCountryIds = run.countries.map((country) => String(country.country_id))
  }
  const queueCountryIds = await pool.query<{ snapshot_id: string; country_id: string }>(
    `SELECT q.snapshot_id::text AS snapshot_id, q.country_id
     FROM public.anathas_snapshot_country_queue q
     JOIN public.anathas_snapshot_runs r ON r.snapshot_id = q.snapshot_id
     JOIN public.anathas_game_state gs ON gs.singleton = true
     WHERE gs.game_id = $1 AND r.status IN ('completed', 'partial')
       AND r.completed_at IS NOT NULL AND r.captured_country_count > 0
       AND r.snapshot_phase IN ('start', 'end') AND r.game_turn IS NOT NULL
       AND q.country_id IS NOT NULL`,
    [gameId],
  )
  const knownIdsBySnapshot = new Map(orderedRuns.map((run) => [run.snapshotId, new Set(run.knownCountryIds)]))
  for (const row of queueCountryIds.rows) {
    knownIdsBySnapshot.get(row.snapshot_id)?.add(String(row.country_id))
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
    const missingTerritory = run.countries.filter((country) => parseTerritoryValue(country.land_size) === null)
    if (missingTerritory.length > 0) {
      console.warn(
        `[World] Capture ${run.snapshotId} (T${run.gameTurn}, ${run.snapshotPhase}) : `
        + `${missingTerritory.length}/${run.countries.length} pays sans superficie exploitable : `
        + `${missingTerritory.slice(0, 8).map((country) => country.country_name).join(', ')}`
        + (missingTerritory.length > 8 ? ', …' : ''),
      )
    }
  }
  return orderedRuns
}

function toIsoString(value: string | Date | null): string | undefined {
  if (value === null) return undefined
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function compareSnapshotTimes(left: string | Date | null, right: string | Date | null): number {
  if (left === null && right === null) return 0
  if (left === null) return -1
  if (right === null) return 1
  const leftTime = left instanceof Date ? left.getTime() : new Date(left).getTime()
  const rightTime = right instanceof Date ? right.getTime() : new Date(right).getTime()
  if (!Number.isFinite(leftTime) || !Number.isFinite(rightTime)) return 0
  return leftTime - rightTime
}

type ResidualTerritoryDelta = { amount: number; country: SnapshotCountry }

function getSnapshotTerritoryDeltas(
  previous: SnapshotCountry[],
  current: SnapshotCountry[],
  knownBeforeCountryIds: Set<string> = new Set(),
): Map<string, ResidualTerritoryDelta> {
  const previousById = new Map(previous.map((country) => [snapshotIdentityKey(country), country]))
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
): { movements: Movement[]; residualDeltas: Map<string, ResidualTerritoryDelta>; lossesFullyMatched: boolean } {
  const deltas = getSnapshotTerritoryDeltas(previous, current, knownBeforeCountryIds)
  const previousById = new Map(previous.map((country) => [snapshotIdentityKey(country), country]))
  const currentById = new Map(current.map((country) => [snapshotIdentityKey(country), country]))
  const allIntervalCountries = [...previous, ...current]
  const explainedGains = new Map<string, number>()
  const explainedLosses = new Map<string, number>()

  for (const movement of officialMovements) {
    if (movement.outcome !== 'victory' || movement.amount <= 0) continue
    const toIdentity = resolveSnapshotIdentityKey(movement.toId, allIntervalCountries)
    const fromIdentity = resolveSnapshotIdentityKey(movement.fromId, allIntervalCountries)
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
    const uniquePairs: Array<{ lossId: string; gainId: string }> = []
    for (const [lossId, loss] of availableLosses) {
      const matchingGains = [...availableGains.entries()].filter(([, gain]) =>
        Math.abs(Math.abs(loss.amount) - gain.amount) <= 0.01,
      )
      if (matchingGains.length !== 1) continue
      const [gainId] = matchingGains[0]
      const matchingLosses = [...availableLosses.entries()].filter(([, candidate]) =>
        Math.abs(Math.abs(candidate.amount) - availableGains.get(gainId)!.amount) <= 0.01,
      )
      if (matchingLosses.length === 1) uniquePairs.push({ lossId, gainId })
    }
    if (uniquePairs.length === 0) break
    const selectedPair = uniquePairs[0]
    pair(selectedPair.lossId, selectedPair.gainId)
  }

  // Certains échanges sont ventilés entre plusieurs pays. Première passe :
  // combinaison unique et quasi exacte (écart maximal de 0,01 km²). Les
  // combinaisons ambiguës restent en attente plutôt que d'inventer une source.
  const findUniqueSubset = (
    target: number,
    candidates: Array<[string, ResidualTerritoryDelta]>,
    toleranceKm2 = 0.01,
  ): string[] | null => {
    const scale = 1
    const targetUnits = Math.round(target * scale)
    const toleranceUnits = Math.round(toleranceKm2 * scale)
    const maxUnits = targetUnits + toleranceUnits
    const states = new Map<number, string[][]>([[0, [[]]]])
    for (const [id, item] of candidates) {
      const amountUnits = Math.round(Math.abs(item.amount) * scale)
      if (amountUnits <= 0 || amountUnits > maxUnits) continue
      const priorStates = [...states.entries()]
      for (const [sum, combinations] of priorStates) {
        const nextSum = sum + amountUnits
        if (nextSum > maxUnits) continue
        const existing = states.get(nextSum) ?? []
        for (const combination of combinations) {
          if (existing.length >= 2) break
          existing.push([...combination, id])
        }
        if (existing.length) states.set(nextSum, existing.slice(0, 2))
      }
      if (states.size > 25000) return null
    }
    const matching = [...states.entries()]
      .filter(([sum, combinations]) => Math.abs(sum - targetUnits) <= toleranceUnits)
      .flatMap(([, combinations]) => combinations.filter((combination) => combination.length >= 2))
    const unique = new Map(matching.map((combination) => [combination.slice().sort().join('|'), combination]))
    return unique.size === 1 ? [...unique.values()][0] : null
  }

  let groupedPairingProgress = true
  while (groupedPairingProgress) {
    groupedPairingProgress = false

    const lossMatches = new Map<string, string[]>()
    for (const [lossId, loss] of availableLosses) {
      const subset = findUniqueSubset(Math.abs(loss.amount), [...availableGains.entries()], 0)
      if (subset) lossMatches.set(lossId, subset)
    }
    const gainUsage = new Map<string, number>()
    for (const subset of lossMatches.values()) {
      for (const gainId of subset) gainUsage.set(gainId, (gainUsage.get(gainId) ?? 0) + 1)
    }
    for (const [lossId, subset] of lossMatches) {
      if (subset.some((gainId) => gainUsage.get(gainId) !== 1)) continue
      for (const gainId of subset) pair(lossId, gainId)
      groupedPairingProgress = true
    }

    const gainMatches = new Map<string, string[]>()
    for (const [gainId, gain] of availableGains) {
      const subset = findUniqueSubset(gain.amount, [...availableLosses.entries()], 0)
      if (subset) gainMatches.set(gainId, subset)
    }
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
    for (const [lossId, loss] of availableLosses) {
      for (const [gainId, gain] of availableGains) {
        const difference = Math.abs(Math.abs(loss.amount) - gain.amount)
        if (difference > TERRITORY_MOVEMENT_TOLERANCE_KM2 || difference <= 0.01) continue
        candidates.push({ lossId, gainId, difference })
      }
    }
    candidates.sort((a, b) => a.difference - b.difference)
    const selected = candidates.find((candidate) =>
      candidates.filter((other) => other.lossId === candidate.lossId).length === 1
      && candidates.filter((other) => other.gainId === candidate.gainId).length === 1,
    )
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
    const lossMatches = new Map<string, string[]>()
    for (const [lossId, loss] of availableLosses) {
      const subset = findUniqueSubset(Math.abs(loss.amount), [...availableGains.entries()], TERRITORY_MOVEMENT_TOLERANCE_KM2)
      if (subset) lossMatches.set(lossId, subset)
    }
    const gainUsage = new Map<string, number>()
    for (const subset of lossMatches.values()) for (const gainId of subset) gainUsage.set(gainId, (gainUsage.get(gainId) ?? 0) + 1)
    for (const [lossId, subset] of lossMatches) {
      if (subset.some((gainId) => gainUsage.get(gainId) !== 1)) continue
      for (const gainId of subset) pair(lossId, gainId, 'assumed')
      assumedGroupedProgress = true
    }

    const gainMatches = new Map<string, string[]>()
    for (const [gainId, gain] of availableGains) {
      const subset = findUniqueSubset(gain.amount, [...availableLosses.entries()], TERRITORY_MOVEMENT_TOLERANCE_KM2)
      if (subset) gainMatches.set(gainId, subset)
    }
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
        const candidates = [...availableGains.entries()].filter(([, gain]) => gain.amount > 0)
        if (!candidates.length) break
        candidates.sort((a, b) => {
          const evidence = counterEvidence(lossId, b[0]) - counterEvidence(lossId, a[0])
          if (evidence) return evidence
          const difference = Math.abs(Math.abs(loss.amount) - a[1].amount)
            - Math.abs(Math.abs(loss.amount) - b[1].amount)
          return difference || a[0].localeCompare(b[0])
        })
        const [gainId] = candidates[0]
        pair(lossId, gainId, counterEvidence(lossId, gainId) === 2 ? 'certain_pending' : 'assumed')
      }
    }
  }

  const lossesFullyMatched = availableLosses.size === 0
  for (const [id, item] of availableGains) residualDeltas.set(id, item)
  for (const [id, item] of availableLosses) residualDeltas.set(id, item)
  return { movements, residualDeltas, lossesFullyMatched }
}

function allocateExpeditionBankTerritory(
  residualDeltas: Map<string, ResidualTerritoryDelta>,
  bankBalances: Map<string, number>,
  turn: number,
  previousTurn: number,
  observation: Pick<Movement, 'observedFromTurn' | 'observedFromSnapshotId' | 'observedToSnapshotId' | 'observedFromAt' | 'observedAt'>,
  lossesFullyMatched = false,
): Movement[] {
  const movements: Movement[] = []

  // Verrou dur : aucune expédition n'est imputée si une perte reste sans
  // destinataire, ou si le volume de gains était insuffisant pour la couvrir.
  if (!lossesFullyMatched) return movements

  const positiveByAlliance = new Map<string, Array<[string, ResidualTerritoryDelta]>>()
  for (const [countryId, item] of residualDeltas) {
    if (item.amount <= TERRITORY_MOVEMENT_EPSILON_KM2 || !item.country.alliance_id) continue
    const members = positiveByAlliance.get(item.country.alliance_id) ?? []
    members.push([countryId, item])
    positiveByAlliance.set(item.country.alliance_id, members)
  }

  for (const [allianceId, members] of positiveByAlliance) {
    const available = bankBalances.get(allianceId) ?? 0
    const totalGain = members.reduce((sum, [, item]) => sum + item.amount, 0)
    const allocatable = Math.min(available, totalGain)
    if (allocatable <= TERRITORY_MOVEMENT_EPSILON_KM2 || totalGain <= TERRITORY_MOVEMENT_EPSILON_KM2) continue

    // Si plusieurs pays ont des gains résiduels et que la banque ne suffit pas
    // à les couvrir intégralement, la part reconnue est répartie au prorata de
    // leurs gains observés. Les parts inférieures au seuil de détection ne sont
    // pas forcées sur un autre bénéficiaire ; elles restent dans la banque.
    let plannedTotal = 0
    let allocatedTotal = 0
    for (let index = 0; index < members.length; index += 1) {
      const [countryId, item] = members[index]
      const isLastMember = index === members.length - 1
      const proportionalAmount = isLastMember
        ? allocatable - plannedTotal
        : Math.floor(allocatable * (item.amount / totalGain))
      const plannedAmount = Math.min(Math.round(item.amount), Math.max(0, Math.floor(proportionalAmount)))
      plannedTotal += plannedAmount
      if (plannedAmount <= 0) continue

      const allianceName = normalizedAllianceName(item.country.alliance_name)
      movements.push({
        turn,
        observedFromTurn: previousTurn,
        fromId: EXPEDITION_SOURCE_ID,
        fromName: 'Expédition',
        fromAllianceId: null,
        fromAllianceName: 'Expédition',
        toId: countryId,
        toName: item.country.country_name,
        toAllianceId: allianceId,
        toAllianceName: allianceName,
        amount: plannedAmount,
        outcome: 'expedition',
        source: 'expedition',
        classification: 'expedition',
        expeditionAction: 'allocation',
        ...observation,
      })
      allocatedTotal += plannedAmount

      const unexplainedRemainder = Math.round(item.amount) - plannedAmount
      if (unexplainedRemainder <= 0) residualDeltas.delete(countryId)
      else residualDeltas.set(countryId, { ...item, amount: unexplainedRemainder })
    }

    if (allocatedTotal > 0) {
      bankBalances.set(allianceId, Math.max(0, available - allocatedTotal))
    }
  }
  return movements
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
    const key = `${movement.turn}:${normalizeCountryName(movement.fromName)}>${normalizeCountryName(movement.toName)}:${movement.amount}:${movement.outcome}:${movement.source}:${movement.expeditionAction ?? ''}:${observationKey}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function assignOfficialMovementsToSnapshotIntervals(
  officialMovements: Movement[],
  snapshotRuns: SnapshotRun[],
): { byInterval: Map<number, Movement[]>; unassigned: Movement[] } {
  const byInterval = new Map<number, Movement[]>()
  const unassigned: Movement[] = []

  for (const movement of officialMovements) {
    if (movement.outcome !== 'victory' || movement.amount <= 0) {
      unassigned.push(movement)
      continue
    }

    const candidates: Array<{ index: number; score: number }> = []
    for (let index = 1; index < snapshotRuns.length; index += 1) {
      const previous = snapshotRuns[index - 1]
      const current = snapshotRuns[index]
      if (movement.turn < previous.gameTurn || movement.turn > current.gameTurn) continue

      const knownBeforeInterval = new Set(
        snapshotRuns.slice(0, index).flatMap((run) => run.knownCountryIds.map((id) => `country:${id}`)),
      )
      const intervalDeltas = getSnapshotTerritoryDeltas(previous.countries, current.countries, knownBeforeInterval)
      const intervalCountries = [...previous.countries, ...current.countries]
      const fromIdentity = resolveSnapshotIdentityKey(movement.fromId, intervalCountries)
      const toIdentity = resolveSnapshotIdentityKey(movement.toId, intervalCountries)
      const fromDelta = intervalDeltas.get(fromIdentity)?.amount ?? null
      const toDelta = intervalDeltas.get(toIdentity)?.amount ?? null

      // Une partie peut sortir du classement pendant l'intervalle. La variation
      // de l'autre partie suffit alors à rattacher la guerre au snapshot, sans
      // transformer la superficie entière du pays absent en perte.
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
      candidates.push({ index, score })
    }

    if (candidates.length) {
      candidates.sort((a, b) => a.score - b.score || b.index - a.index)
      const index = candidates[0].index
      byInterval.set(index, [...(byInterval.get(index) ?? []), movement])
      continue
    }

    // Sans variation concordante chez au moins un des deux protagonistes,
    // le cycle seul ne permet pas de choisir une paire de captures : plusieurs
    // captures peuvent exister dans le même cycle. Si le cycle est couvert par
    // l'historique, les captures alimentent déjà les graphiques ; on ne rattache
    // donc pas la guerre à un intervalle arbitraire et on ne l'ajoute pas une
    // seconde fois. Hors de toute couverture, la chronologie reste la source.
    const isCoveredBySnapshots = snapshotRuns.some((run, runIndex) =>
      runIndex > 0
      && movement.turn >= snapshotRuns[runIndex - 1].gameTurn
      && movement.turn <= run.gameTurn,
    )
    if (!isCoveredBySnapshots) unassigned.push(movement)
  }

  return { byInterval, unassigned }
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

function resolveSnapshotIdentityKey(movementId: string, countries: SnapshotCountry[]): string {
  const country = countries.find((item) =>
    snapshotMovementId(item) === movementId || String(item.country_id) === movementId,
  )
  return country ? snapshotIdentityKey(country) : movementId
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
      expeditionAmount: 0,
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
      expeditionAmount: 0,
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
) {
  const previousByCountry = new Map(previous.map((country) => [snapshotIdentityKey(country), country]))
  const currentByCountry = new Map(current.map((country) => [snapshotIdentityKey(country), country]))
  const deltasById = getSnapshotTerritoryDeltas(previous, current, knownBeforeCountryIds)
  const explainedGainTotals = new Map<string, number>()
  const explainedExpeditionGainTotals = new Map<string, number>()
  const explainedLossTotals = new Map<string, number>()
  const gainCounterparts = new Map<string, Set<string>>()
  const lossCounterparts = new Map<string, Set<string>>()
  const metadataById = new Map<string, SnapshotCountry>()
  const allSnapshotCountries = [...previous, ...current]
  for (const country of allSnapshotCountries) metadataById.set(snapshotIdentityKey(country), country)

  const explainedMovements = knownMovements.filter((movement) =>
    movement.amount > 0 && (
      movement.outcome === 'victory'
      || movement.outcome === 'exchange'
      || (movement.outcome === 'expedition' && movement.expeditionAction === 'allocation')
    ),
  )
  for (const movement of explainedMovements) {
    const toIdentity = resolveSnapshotIdentityKey(movement.toId, allSnapshotCountries)
    const fromIdentity = resolveSnapshotIdentityKey(movement.fromId, allSnapshotCountries)
    explainedGainTotals.set(toIdentity, (explainedGainTotals.get(toIdentity) ?? 0) + movement.amount)
    if (movement.outcome === 'expedition' && movement.expeditionAction === 'allocation') {
      explainedExpeditionGainTotals.set(
        toIdentity,
        (explainedExpeditionGainTotals.get(toIdentity) ?? 0) + movement.amount,
      )
    }
    const gainNames = gainCounterparts.get(toIdentity) ?? new Set<string>()
    gainNames.add(movement.fromName)
    gainCounterparts.set(toIdentity, gainNames)
    // Le territoire d'expédition provient d'une banque externe aux pays :
    // il explique le gain du bénéficiaire, mais ne crée aucune ligne de perte.
    if (movement.outcome !== 'expedition') {
      explainedLossTotals.set(fromIdentity, (explainedLossTotals.get(fromIdentity) ?? 0) + movement.amount)
      const lossNames = lossCounterparts.get(fromIdentity) ?? new Set<string>()
      lossNames.add(movement.toName)
      lossCounterparts.set(fromIdentity, lossNames)
    }
    if (!metadataById.has(toIdentity)) {
      metadataById.set(toIdentity, {
        game_turn: turn, country_id: movement.toId, player_id: movement.toId,
        country_name: movement.toName, alliance_id: movement.toAllianceId,
        alliance_name: movement.toAllianceName, land_size: null,
        military_victories: null, military_defeats: null, population: null, research_points: null,
      })
    }
    if (movement.outcome !== 'expedition' && !metadataById.has(fromIdentity)) {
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
        expeditionAmount: Math.min(gainAmount, explainedExpeditionGainTotals.get(id) ?? 0),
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
        expeditionAmount: 0,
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
      expeditionAmount: previous.expeditionAmount + change.expeditionAmount,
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

function parseOfficialWarHistory(html: string): ParsedOfficialTimeline {
  const text = extractVisibleTimelineText(html)
  const cycleMarkers = [...text.matchAll(/\bCycle(?:\s+actuel)?\s*:?\s+(\d+)\b/gi)]
  const wars: OfficialWar[] = []
  const aliases: OfficialCountryAlias[] = []
  const expeditionAwards: OfficialExpeditionAward[] = []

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
    const palmaresMarker = /Palmarès final des Terres Anciennes/i.exec(cycleSegment)
    if (palmaresMarker) {
      const start = (palmaresMarker.index ?? 0) + palmaresMarker[0].length
      const afterPalmares = cycleSegment.slice(start)
      const detailsIndex = afterPalmares.search(/\bDétails\b/i)
      const awardText = detailsIndex >= 0 ? afterPalmares.slice(0, detailsIndex) : afterPalmares.slice(0, 1_500)
      const entries = [...awardText.matchAll(/[•·]\s*([^:•·]+?)\s*:\s*([\d\s'’.,]+)\s*VP\s*\(\s*([\d\s'’.,]+)\s*km(?:²|2)\s*\)/gi)]
      if (entries.length === 0) {
        throw new Error(`Le palmarès des Terres Anciennes du cycle ${turn} ne contient aucune attribution d'alliance reconnue.`)
      }
      for (const entry of entries) {
        const allianceName = entry[1]?.trim()
        const amount = Math.round(parseTimelineTerritoryAmount(entry[3] ?? ''))
        if (!allianceName || !Number.isFinite(amount) || amount < 0) continue
        if (amount > TERRITORY_MOVEMENT_TOLERANCE_KM2) expeditionAwards.push({ turn, allianceName, amount })
      }
    }

    const warMarkers = [...cycleSegment.matchAll(/\bGuerre\s*:\s*/gi)]

    for (let warIndex = 0; warIndex < warMarkers.length; warIndex += 1) {
      const warMarker = warMarkers[warIndex]
      const eventStart = (warMarker.index ?? 0) + warMarker[0].length
      const eventEnd = warMarkers[warIndex + 1]?.index ?? cycleSegment.length
      const eventText = cycleSegment.slice(eventStart, eventEnd)
      const victory = eventText.match(/Victoire\s+de\s+(.+?)\s+contre\s+(.+?)\s+après\s+\d+\s+cycles?\b/i)

      if (victory) {
        const territoryMatch = eventText.match(/Territoire\s+conquis\s*:\s*([\d\s'’.,\u00a0\u202f]+)\s*km(?:²|2)/i)
        if (!territoryMatch) {
          throw new Error(`Le bilan de guerre du cycle ${turn} ne précise pas la superficie conquise : ${eventText.slice(0, 180)}`)
        }
        const territory = parseTimelineTerritoryAmount(territoryMatch[1])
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
    expeditionAwards: expeditionAwards.sort((a, b) => a.turn - b.turn),
  }
}

async function getOfficialWarHistory(): Promise<OfficialWarHistory> {
  if (officialTimelineCache && Date.now() - officialTimelineCache.fetchedAt < OFFICIAL_TIMELINE_CACHE_MS) {
    return { wars: officialTimelineCache.wars, aliases: officialTimelineCache.aliases, expeditionAwards: officialTimelineCache.expeditionAwards, available: true, stale: false }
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
      return { wars: officialTimelineCache.wars, aliases: officialTimelineCache.aliases, expeditionAwards: officialTimelineCache.expeditionAwards, available: false, stale: true }
    }
    console.warn('[World] Impossible de charger la chronologie officielle Anathas.', error)
    return { wars: [], aliases: [], expeditionAwards: [], available: false, stale: false }
  } finally {
    clearTimeout(timeout)
  }
}

function findSnapshotForCountryName(
  name: string,
  turn: number,
  snapshotsByTurn: Map<number, SnapshotCountry[]>,
  turns: number[],
): SnapshotCountry | undefined {
  const normalized = normalizeCountryName(name)
  if (!normalized) return undefined
  const exact = (snapshotsByTurn.get(turn) ?? []).find((country) => normalizeCountryName(country.country_name) === normalized)
  if (exact) return exact

  // En cas de capture manquante sur le cycle de clôture, reprend le dernier nom
  // connu à un cycle antérieur, ce qui gère aussi les pays renommés.
  for (const candidateTurn of [...turns].filter((value) => value <= turn).sort((a, b) => b - a)) {
    const match = (snapshotsByTurn.get(candidateTurn) ?? []).find((country) => normalizeCountryName(country.country_name) === normalized)
    if (match) return match
  }
  // Si le pays a été renommé avant la première capture disponible après la
  // guerre, une capture ultérieure permet encore de retrouver son identifiant.
  for (const candidateTurn of [...turns].filter((value) => value > turn).sort((a, b) => a - b)) {
    const match = (snapshotsByTurn.get(candidateTurn) ?? []).find((country) => normalizeCountryName(country.country_name) === normalized)
    if (match) return match
  }
  return undefined
}

function findSnapshotForAllianceName(
  name: string,
  turn: number,
  snapshotsByTurn: Map<number, SnapshotCountry[]>,
  turns: number[],
): SnapshotCountry | undefined {
  const normalized = normalizeCountryName(name)
  if (!normalized) return undefined
  const matches = (candidateTurn: number) => (snapshotsByTurn.get(candidateTurn) ?? []).find((country) =>
    country.alliance_id && normalizeCountryName(country.alliance_name ?? '') === normalized,
  )
  const atTurn = matches(turn)
  if (atTurn) return atTurn
  for (const candidateTurn of [...turns].filter((value) => value <= turn).sort((a, b) => b - a)) {
    const match = matches(candidateTurn)
    if (match) return match
  }
  for (const candidateTurn of [...turns].filter((value) => value > turn).sort((a, b) => a - b)) {
    const match = matches(candidateTurn)
    if (match) return match
  }
  return undefined
}

function mapOfficialExpeditionAwards(
  awards: OfficialExpeditionAward[],
  snapshotsByTurn: Map<number, SnapshotCountry[]>,
  turns: number[],
): MappedExpeditionAward[] {
  return awards.map((award) => {
    const allianceCountry = findSnapshotForAllianceName(award.allianceName, award.turn, snapshotsByTurn, turns)
    const allianceId = allianceCountry?.alliance_id ?? `timeline:${normalizeCountryName(award.allianceName)}`
    return {
      ...award,
      allianceId,
    }
  })
}

function resolveTimelineCountryAlias(name: string, aliases: OfficialCountryAlias[]): string {

  const aliasesByOldName = new Map(aliases.map((alias) => [normalizeCountryName(alias.oldName), alias.newName]))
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
  return wars.map((war) => {
    const fromTimelineName = war.outcome === 'victory' ? war.loserName! : war.partyOneName!
    const toTimelineName = war.outcome === 'victory' ? war.winnerName! : war.partyTwoName!
    // On privilégie d'abord une correspondance historique directe. Si le nom a
    // été remplacé avant la première capture disponible, on suit ensuite la chaîne
    // de renommages de la chronologie pour retrouver l'identité actuelle.
    const fromCountry = findSnapshotForCountryName(fromTimelineName, war.turn, snapshotsByTurn, turns)
      ?? findSnapshotForCountryName(resolveTimelineCountryAlias(fromTimelineName, aliases), war.turn, snapshotsByTurn, turns)
    const toCountry = findSnapshotForCountryName(toTimelineName, war.turn, snapshotsByTurn, turns)
      ?? findSnapshotForCountryName(resolveTimelineCountryAlias(toTimelineName, aliases), war.turn, snapshotsByTurn, turns)
    const fromName = fromCountry?.country_name ?? resolveTimelineCountryAlias(fromTimelineName, aliases)
    const toName = toCountry?.country_name ?? resolveTimelineCountryAlias(toTimelineName, aliases)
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
