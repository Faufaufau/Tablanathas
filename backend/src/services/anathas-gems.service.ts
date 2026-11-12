import {
  getAnathasGlobalGemStatsHistory,
  getStoredAnathasGlobalGemStatsTurns,
  hasAnathasGlobalGemStats,
  saveAnathasGlobalGemStats,
} from '../repositories/anathas.repository.js'
import {
  getAnathasGlobalStatsForTurn,
  getAvailableAnathasStatsTurns,
  getLatestAnathasStats,
  type IndexedAnathasStatsTurn,
} from './anathas.service.js'

const GEM_BACKFILL_BATCH_SIZE = 4
const GEM_BACKFILL_INDEX_CACHE_MS = 60_000
const GEM_BACKFILL_RECHECK_MS = 5 * 60_000
let cachedIndex: { fetchedAt: number; turns: IndexedAnathasStatsTurn[] } | null = null
let backfillInFlight: Promise<{ archived: number; remaining: number; failedTurns: number[] }> | null = null
let gemBackfillComplete = false
let gemBackfillCompletedAt = 0
const deferredBackfillTurns = new Set<number>()

async function getCachedStatsIndex(): Promise<IndexedAnathasStatsTurn[]> {
  if (cachedIndex && Date.now() - cachedIndex.fetchedAt < GEM_BACKFILL_INDEX_CACHE_MS) {
    return cachedIndex.turns
  }
  const turns = await getAvailableAnathasStatsTurns()
  cachedIndex = { fetchedAt: Date.now(), turns }
  return turns
}

export async function captureGlobalGemStatsForTurn(expectedTurn: number) {
  if (await hasAnathasGlobalGemStats(expectedTurn)) return null
  const latest = await getLatestAnathasStats()
  // Aucune statistique ne doit être enregistrée sous le mauvais tour.
  if (latest.turn !== expectedTurn) return null
  await saveAnathasGlobalGemStats(latest)
  return latest
}

/**
 * Rattrape progressivement les cycles de statistiques encore accessibles chez Anathas.
 * Quatre détails maximum sont chargés par tick pour éviter un pic de requêtes API.
 * Les tours déjà présents sont intouchés ; les INSERT sont aussi protégés par l'UPSERT.
 */
export async function backfillMissingGlobalGemStats() {
  if (gemBackfillComplete && Date.now() - gemBackfillCompletedAt < GEM_BACKFILL_RECHECK_MS) {
    return { archived: 0, remaining: 0, failedTurns: [] as number[] }
  }
  if (gemBackfillComplete) gemBackfillComplete = false
  if (backfillInFlight) return backfillInFlight
  backfillInFlight = (async () => {
    const [availableTurns, storedTurns] = await Promise.all([
      getCachedStatsIndex(),
      getStoredAnathasGlobalGemStatsTurns(),
    ])
    const stored = new Set(storedTurns)
    const missing = availableTurns.filter((entry) => !stored.has(entry.turn))
    if (missing.length === 0) {
      gemBackfillComplete = true
      gemBackfillCompletedAt = Date.now()
      deferredBackfillTurns.clear()
      console.info(`[Anathas stats] Rattrapage historique terminé : ${stored.size} tour(s) déjà archivés.`)
      return { archived: 0, remaining: 0, failedTurns: [] as number[] }
    }
    // Un tour temporairement indisponible ne doit pas empêcher le rattrapage
    // des suivants. Les tours en échec sont retentés après les autres.
    let candidates = missing.filter((entry) => !deferredBackfillTurns.has(entry.turn))
    if (candidates.length === 0) {
      candidates = missing
      deferredBackfillTurns.clear()
    }
    const batch = candidates.slice(0, GEM_BACKFILL_BATCH_SIZE)
    const failedTurns: number[] = []
    let archived = 0

    for (const entry of batch) {
      try {
        const stats = entry.stats ?? await getAnathasGlobalStatsForTurn(entry.turn, entry.timestamp)
        if (stats.turn !== entry.turn) {
          throw new Error(`Le détail retourné correspond au tour ${stats.turn}, attendu ${entry.turn}.`)
        }
        await saveAnathasGlobalGemStats(stats)
        deferredBackfillTurns.delete(entry.turn)
        archived += 1
      } catch (error) {
        deferredBackfillTurns.add(entry.turn)
        failedTurns.push(entry.turn)
        console.warn(`[Anathas stats] Rattrapage des pierres impossible pour le tour ${entry.turn}.`, error)
      }
    }

    const remaining = Math.max(0, missing.length - archived)
    if (remaining === 0 && failedTurns.length === 0) {
      gemBackfillComplete = true
      gemBackfillCompletedAt = Date.now()
    }
    if (archived > 0 || failedTurns.length > 0) {
      console.info(`[Anathas stats] Rattrapage historique : ${archived} tour(s) archivé(s), ${remaining} restant(s), ${failedTurns.length} échec(s) dans ce lot.`)
    }
    return { archived, remaining, failedTurns }
  })().finally(() => {
    backfillInFlight = null
  })
  return backfillInFlight
}

export async function getGlobalGemStatsHistory() {
  return getAnathasGlobalGemStatsHistory(1000)
}
