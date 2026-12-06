import { API_URL } from './base'

export type ManagedUser = {
  user_id: string | number
  username: string
  email: string | null
  role: 'admin' | 'user'
  created_at: string
  api_requests_30d: string | number
  db_statements_30d: string | number
  analysis_requests_30d: string | number
  errors_30d: string | number
  last_activity: string | null
}

export type AdminUsage = {
  today: { api_requests: string; db_statements: string; analysis_requests: string; errors: string; active_users: string }
  month: { api_requests: string; db_statements: string; analysis_requests: string; errors: string }
  daily: Array<{ day: string; api_requests: string; db_statements: string; analysis_requests: string }>
  freeLimits: {
    cloudflareWorkerRequestsPerDay: number
    cloudflareCpuMsPerHttpRequest: number
    cloudflareCpuMsPerCron: number
    cloudflareSubrequestsPerInvocation: number
    cloudflareCronTriggersPerAccount: number
    hyperdriveStatementsPerDay: number
    neonCuHoursPerMonth: number
    neonStorageGbPerProject: number
    neonPublicTransferGbPerMonth: number
  }
  measurementNotes: { apiRequests: string; dbStatements: string; analysisRequests: string; cpuAndNeon: string }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, {
    credentials: 'include',
    headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
    ...init,
  })
  if (!response.ok) {
    let message = `Erreur API : ${response.status} ${response.statusText}`
    try { const body = await response.json() as { error?: string }; if (body.error) message = body.error } catch { /* réponse vide */ }
    throw new Error(message)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

export function getManagedUsers() { return request<{ users: ManagedUser[] }>('/api/admin/users') }
export function getAdminUsage() { return request<AdminUsage>('/api/admin/usage') }
export function createManagedUser(input: { username: string; email: string | null; password: string }) {
  return request<{ user: ManagedUser }>('/api/admin/users', { method: 'POST', body: JSON.stringify(input) })
}
export function updateManagedUser(userId: string | number, input: { username?: string; role?: 'admin' | 'user'; password?: string }) {
  return request<{ user: ManagedUser }>('/api/admin/users/' + encodeURIComponent(String(userId)), { method: 'PATCH', body: JSON.stringify(input) })
}
export function deleteManagedUser(userId: string | number) {
  return request<{ deleted: boolean; user_id: string }>('/api/admin/users/' + encodeURIComponent(String(userId)), { method: 'DELETE' })
}


export type AdminSnapshotStatus = {
  snapshot_id: string
  game_turn: number | null
  snapshot_phase: 'start' | 'end'
  status: 'running' | 'completed' | 'partial' | 'failed'
  expected_country_count: number
  captured_country_count: number
  details_failed_count: number
  started_at: string
  completed_at: string | null
  retry_after: string | null
  worker_lease_until: string | null
  error_message: string | null
}

export function getAdminSnapshotStatus() {
  return request<{ snapshot: AdminSnapshotStatus | null }>('/api/admin/snapshots/latest')
}
export function resumeAdminSnapshot() {
  return request<{ accepted: boolean; snapshot_id: string }>('/api/admin/snapshots/resume', { method: 'POST' })
}
