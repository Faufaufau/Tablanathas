
import type { DashboardPlayer, PlayerDirectoryEntry } from '../types/dashboard'
import type { PlayerHistoryPoint } from '../types/history'

import { API_URL } from './base'

export async function getAvailableDashboardTurns(): Promise<{ current_turn: number; turns: number[] }> {
  const response = await fetch(`${API_URL}/api/dashboard/turns`, { credentials: 'include' })
  if (!response.ok) throw new Error(`Impossible de charger les tours disponibles (${response.status}).`)
  return response.json() as Promise<{ current_turn: number; turns: number[] }>
}


export async function getPlayerDirectory(signal?: AbortSignal): Promise<PlayerDirectoryEntry[]> {
  const response = await fetch(`${API_URL}/api/players`, { credentials: 'include', signal })
  if (!response.ok) throw new Error(`Impossible de charger la liste des pays (${response.status}).`)
  return response.json() as Promise<PlayerDirectoryEntry[]>
}

export async function getCurrentDashboard(
  gameTurn?: number,
  scenarioId?: string,
  signal?: AbortSignal,
): Promise<DashboardPlayer[]> {
  const query = new URLSearchParams()
  if (gameTurn !== undefined) query.set('game_turn', String(gameTurn))
  if (scenarioId) query.set('scenario_id', scenarioId)
  const queryString = query.toString()
  const suffix = queryString ? `?${queryString}` : ''
  const response = await fetch(`${API_URL}/api/dashboard/current${suffix}`, {
    credentials: 'include',
    signal,
  })

  if (!response.ok) {
    throw new Error(`Erreur API : ${response.status} ${response.statusText}`)
  }

  return response.json() as Promise<DashboardPlayer[]>
}



export async function getPlayerHistory(
  playerId: string,
  signal?: AbortSignal,
  scenarioId?: string,
): Promise<PlayerHistoryPoint[]> {
  const query = scenarioId ? `?scenario_id=${encodeURIComponent(scenarioId)}` : ''
  const url = `${API_URL}/api/players/${encodeURIComponent(playerId)}/history${query}`
  const startedAt = Date.now()
  const maxWaitMs = 15 * 60_000
  let retryDelayMs = 5_000

  while (Date.now() - startedAt < maxWaitMs) {
    if (signal?.aborted) throw new DOMException('Requête annulée.', 'AbortError')
    const response = await fetch(url, { signal, credentials: 'include', cache: 'no-store' })

    if (response.status === 202) {
      const pending = await response.json() as { retry_after_ms?: number }
      const waitMs = Math.max(5_000, Math.min(60_000, Math.max(retryDelayMs, pending.retry_after_ms ?? 0)))
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException('Requête annulée.', 'AbortError'))
          return
        }
        const timeout = window.setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }, waitMs)
        const onAbort = () => {
          window.clearTimeout(timeout)
          signal?.removeEventListener('abort', onAbort)
          reject(new DOMException('Requête annulée.', 'AbortError'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
      })
      retryDelayMs = Math.min(60_000, Math.round(retryDelayMs * 1.7))
      continue
    }

    if (!response.ok) {
      const payload = await response.json().catch(() => null) as { error?: string } | null
      throw new Error(payload?.error ?? `Impossible de charger l'historique (${response.status}).`)
    }
    return (await response.json()) as PlayerHistoryPoint[]
  }

  throw new Error("Le calcul de l'historique est toujours en attente après 15 minutes. Tu peux réessayer dans quelques instants.")
}

export async function retryPlayerHistory(playerId: string, scenarioId?: string): Promise<void> {
  const response = await fetch(`${API_URL}/api/players/${encodeURIComponent(playerId)}/history/retry`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(scenarioId ? { scenario_id: scenarioId } : {}),
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: string } | null
    throw new Error(payload?.error ?? `Impossible de relancer le calcul (${response.status}).`)
  }
}
