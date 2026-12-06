import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { Activity, Database, Pencil, ShieldCheck, Trash2, UserPlus, Users, X, Save, Gauge, RefreshCw } from 'lucide-react'
import { createManagedUser, deleteManagedUser, getAdminUsage, getAdminSnapshotStatus, getManagedUsers, resumeAdminSnapshot, updateManagedUser, type AdminUsage, type AdminSnapshotStatus, type ManagedUser } from '../api/admin'
import { formatNumber } from '../utils/numberFormat'
import ConfirmDialog from '../components/ConfirmDialog'

function formatDate(input: string | null | undefined) {
  if (!input) return 'Jamais'
  const date = new Date(input)
  return Number.isNaN(date.getTime()) ? input : date.toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })
}
function count(value: string | number | null | undefined) { return formatNumber(value ?? 0) }
function percent(value: string | number | null | undefined, limit: number) {
  const ratio = Number(value) / limit * 100
  return Number.isFinite(ratio) ? `${ratio.toLocaleString('fr-FR', { maximumFractionDigits: 2 })} %` : '—'
}

export default function AdminPage({ currentUserId }: { currentUserId: string | number }) {
  const [users, setUsers] = useState<ManagedUser[]>([])
  const [usage, setUsage] = useState<AdminUsage | null>(null)
  const [snapshotStatus, setSnapshotStatus] = useState<AdminSnapshotStatus | null>(null)
  const [snapshotBusy, setSnapshotBusy] = useState(false)
  const [username, setUsername] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editUsername, setEditUsername] = useState('')
  const [editRole, setEditRole] = useState<'admin' | 'user'>('user')
  const [editPassword, setEditPassword] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [pendingDeleteUser, setPendingDeleteUser] = useState<ManagedUser | null>(null)

  async function refresh() {
    const [userResult, usageResult, snapshotResult] = await Promise.all([getManagedUsers(), getAdminUsage(), getAdminSnapshotStatus()])
    setUsers(userResult.users)
    setUsage(usageResult)
    setSnapshotStatus(snapshotResult.snapshot)
  }

  useEffect(() => {
    let active = true
    Promise.all([getManagedUsers(), getAdminUsage(), getAdminSnapshotStatus()]).then(([userResult, usageResult, snapshotResult]) => {
      if (!active) return
      setUsers(userResult.users); setUsage(usageResult); setSnapshotStatus(snapshotResult.snapshot)
    }).catch((err: unknown) => { if (active) setError(err instanceof Error ? err.message : 'Impossible de charger les données administratives.') })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (snapshotStatus?.status !== 'running') return
    let active = true
    const timer = window.setInterval(() => {
      void getAdminSnapshotStatus().then((result) => {
        if (active) setSnapshotStatus(result.snapshot)
      }).catch(() => undefined)
    }, 5000)
    return () => { active = false; window.clearInterval(timer) }
  }, [snapshotStatus?.snapshot_id, snapshotStatus?.status])

  async function handleResumeSnapshot() {
    setError(null); setSuccess(null); setSnapshotBusy(true)
    try {
      await resumeAdminSnapshot()
      setSnapshotStatus((current) => current ? { ...current, status: 'running', worker_lease_until: null } : current)
      setSuccess('Un lot de reprise a été lancé. La progression sera actualisée automatiquement ; les lots suivants restent pris en charge par le planificateur.')
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Impossible de reprendre cette snapshot.')
    } finally { setSnapshotBusy(false) }
  }

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(null); setSuccess(null); setBusy(true)
    try {
      await createManagedUser({ username: username.trim(), email: email.trim() || null, password })
      await refresh(); setUsername(''); setEmail(''); setPassword('')
      setSuccess('Utilisateur créé. Son rôle initial est « utilisateur ».')
    } catch (err: unknown) { setError(err instanceof Error ? err.message : 'Impossible de créer cet utilisateur.') }
    finally { setBusy(false) }
  }

  function startEditing(user: ManagedUser) {
    setEditingId(String(user.user_id)); setEditUsername(user.username); setEditRole(user.role); setEditPassword('')
    setError(null); setSuccess(null)
  }

  async function handleUpdate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editingId) return
    setError(null); setSuccess(null); setBusy(true)
    try {
      await updateManagedUser(editingId, {
        username: editUsername.trim(), role: editRole,
        ...(editPassword ? { password: editPassword } : {}),
      })
      await refresh(); setEditingId(null); setEditPassword('')
      setSuccess('Compte utilisateur mis à jour.')
    } catch (err: unknown) { setError(err instanceof Error ? err.message : 'Impossible de modifier cet utilisateur.') }
    finally { setBusy(false) }
  }

  function handleDelete(user: ManagedUser) {
    if (String(user.user_id) === String(currentUserId) || busy) return
    setPendingDeleteUser(user)
  }

  async function confirmDeleteUser() {
    const user = pendingDeleteUser
    if (!user || busy) return
    setError(null); setSuccess(null); setBusy(true)
    try {
      await deleteManagedUser(user.user_id)
      await refresh()
      setSuccess(`Le compte « ${user.username} » a été supprimé.`)
      setPendingDeleteUser(null)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Impossible de supprimer cet utilisateur.')
      setPendingDeleteUser(null)
    } finally { setBusy(false) }
  }

  const today = usage?.today
  const limits = usage?.freeLimits
  const snapshotLeaseActive = Boolean(snapshotStatus?.worker_lease_until && new Date(snapshotStatus.worker_lease_until).getTime() > Date.now())
  const snapshotCanResume = Boolean(snapshotStatus && ['running', 'partial', 'failed'].includes(snapshotStatus.status) && !snapshotLeaseActive)

  return <div className="page-content">
    <ConfirmDialog
      open={pendingDeleteUser !== null}
      title="Supprimer ce compte ?"
      message={pendingDeleteUser ? `Le compte « ${pendingDeleteUser.username} » sera définitivement supprimé. Cette action est irréversible.` : ''}
      confirmLabel="Supprimer le compte"
      busy={busy}
      onCancel={() => setPendingDeleteUser(null)}
      onConfirm={confirmDeleteUser}
    />
    <section className="panel page-panel">
      <div className="panel-header page-panel-header"><div><p className="eyebrow">ACCÈS RESTREINT</p><h2>Administration des utilisateurs</h2><p>Créer, modifier les comptes, attribuer les rôles et suivre l’activité applicative.</p></div><ShieldCheck size={24} /></div>
      <form className="admin-create-form" onSubmit={(event) => void handleCreate(event)}>
        <div className="form-grid form-grid--three">
          <label className="form-field"><span>Identifiant</span><input autoComplete="off" minLength={3} maxLength={100} value={username} onChange={(e) => setUsername(e.target.value)} required /></label>
          <label className="form-field"><span>E-mail (facultatif)</span><input type="email" maxLength={320} value={email} onChange={(e) => setEmail(e.target.value)} /></label>
          <label className="form-field"><span>Mot de passe initial</span><input type="password" minLength={12} maxLength={1024} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required /><small>12 caractères minimum.</small></label>
        </div>
        <div className="form-actions"><button type="submit" className="primary-button" disabled={busy || username.trim().length < 3 || password.length < 12}><UserPlus size={16} /> Créer l’utilisateur</button></div>
      </form>
      {error && <p className="notice notice--error" role="alert">{error}</p>}
      {success && <p className="notice notice--success" role="status">{success}</p>}
    </section>

    <section className="panel page-panel">
      <div className="panel-header page-panel-header"><div><p className="eyebrow">CONSOMMATION OBSERVÉE</p><h2>Utilisation des ressources</h2><p>Compteurs applicatifs authentifiés, par rapport aux plafonds gratuits des fournisseurs.</p></div><Gauge size={24} /></div>
      {loading ? <p className="page-message">Chargement des métriques…</p> : usage && limits ? <>
        <div className="admin-usage-grid">
          <article className="admin-usage-card"><span><Activity size={15} /> Requêtes API aujourd’hui</span><strong>{count(today?.api_requests)}</strong><small>{percent(today?.api_requests, limits.cloudflareWorkerRequestsPerDay)} du plafond théorique (100 000/jour) · minimum observé</small></article>
          <article className="admin-usage-card"><span><Database size={15} /> Instructions SQL aujourd’hui</span><strong>{count(today?.db_statements)}</strong><small>{percent(today?.db_statements, limits.hyperdriveStatementsPerDay)} du plafond théorique (100 000/jour) · hors Cron</small></article>
          <article className="admin-usage-card"><span><Gauge size={15} /> Calculs métier sollicités</span><strong>{count(today?.analysis_requests)}</strong><small>{count(today?.active_users)} utilisateur(s) actif(s), {count(today?.errors)} erreur(s) HTTP</small></article>
        </div>
        <div className="admin-quota-notes">
          <p><strong>Cloudflare Workers Free :</strong> 100 000 requêtes/jour, 10 ms de CPU par invocation HTTP ou Cron, {limits.cloudflareSubrequestsPerInvocation} sous-requêtes maximum par invocation et {limits.cloudflareCronTriggersPerAccount} déclencheurs Cron par compte. <strong>Hyperdrive Free :</strong> 100 000 instructions SQL/jour.</p>
          <p><strong>Neon Free :</strong> 100 CU-heures/projet/mois, 1 Go de stockage par projet et 5 Go de transfert public/mois. Ces trois derniers compteurs, ainsi que le CPU Worker réel, ne sont pas exposés à l’application.</p>
          <small>{usage.measurementNotes.apiRequests} {usage.measurementNotes.dbStatements} {usage.measurementNotes.analysisRequests} {usage.measurementNotes.cpuAndNeon}</small>
        </div>
        <div className="admin-usage-month"><span>Depuis le début du mois UTC</span><strong>{count(usage.month.api_requests)} requêtes API</strong><strong>{count(usage.month.db_statements)} instructions SQL</strong><strong>{count(usage.month.analysis_requests)} appels de calcul</strong></div>
      </> : <p className="page-message">Les métriques sont indisponibles.</p>}
    </section>

    <section className="panel page-panel admin-snapshot-panel">
      <div className="panel-header page-panel-header"><div><p className="eyebrow">CAPTURES DU MONDE</p><h2>Snapshots Anathas</h2><p>Consulter l'état de la dernière capture et reprendre manuellement un créneau incomplet.</p></div><Database size={24} /></div>
      {snapshotStatus ? <div className="admin-snapshot-status">
        <div className="admin-snapshot-status__main">
          <span className={`anathas-status anathas-status--${snapshotStatus.status}`}>
            {snapshotStatus.status === 'completed' ? 'Terminée' : snapshotStatus.status === 'running' ? 'En cours' : snapshotStatus.status === 'partial' ? 'Partielle' : 'Échec'}
          </span>
          <strong>{snapshotStatus.game_turn == null ? 'Tour non attribué' : `Tour ${formatNumber(snapshotStatus.game_turn)}`} · {snapshotStatus.snapshot_phase === 'start' ? 'Début de tour' : 'Fin de tour'}</strong>
          <span>Snapshot #{snapshotStatus.snapshot_id} · démarrée le {formatDate(snapshotStatus.started_at)}</span>
        </div>
        <div className="admin-snapshot-status__stats">
          <div><span>Pays capturés</span><strong>{count(snapshotStatus.captured_country_count)} / {count(snapshotStatus.expected_country_count)}</strong></div>
          <div><span>Fiches en échec</span><strong>{count(snapshotStatus.details_failed_count)}</strong></div>
          <div><span>Dernière finalisation</span><strong>{formatDate(snapshotStatus.completed_at)}</strong></div>
        </div>
        {snapshotStatus.error_message && <p className="notice notice--error" role="status">{snapshotStatus.error_message}</p>}
      </div> : <p className="page-message">Aucune snapshot n'a encore été enregistrée.</p>}
      <div className="form-actions admin-snapshot-actions">
        <button type="button" className="primary-button" disabled={snapshotBusy || !snapshotCanResume} onClick={() => void handleResumeSnapshot()}><RefreshCw size={16} /> {snapshotBusy ? 'Reprise demandée…' : 'Reprendre la snapshot manuellement'}</button>
        <button type="button" className="secondary-button" disabled={snapshotBusy} onClick={() => void getAdminSnapshotStatus().then((result) => setSnapshotStatus(result.snapshot)).catch((err: unknown) => setError(err instanceof Error ? err.message : 'Impossible d’actualiser la snapshot.'))}><RefreshCw size={15} /> Actualiser</button>
      </div>
      <p className="page-footnote">La reprise cible le créneau incomplet le plus récent, respecte le verrou anti-doublon et ne traite qu’un lot par invocation afin de rester sous les limites de requêtes externes. Le planificateur poursuit ensuite les lots suivants.</p>
    </section>

    <section className="panel page-panel">
      <div className="panel-header page-panel-header"><div><p className="eyebrow">COMPTES EXISTANTS</p><h2>Utilisateurs</h2><p>{formatNumber(users.length)} compte{users.length === 1 ? '' : 's'} enregistré{users.length === 1 ? '' : 's'} · activité cumulée sur 30 jours.</p></div><Users size={24} /></div>
      {loading ? <p className="page-message">Chargement des utilisateurs…</p> : users.length === 0 ? <p className="page-message">Aucun utilisateur.</p> : <div className="admin-user-list">
        {users.map((user) => <article className="admin-user-row admin-user-row--extended" key={String(user.user_id)}>
          <div className="admin-user-row__identity"><strong>{user.username}</strong><span>{user.email || 'Aucun e-mail'} · créé le {formatDate(user.created_at)} · dernière activité : {formatDate(user.last_activity)}</span><small>{count(user.api_requests_30d)} requêtes API · {count(user.db_statements_30d)} requêtes SQL · {count(user.analysis_requests_30d)} calculs · {count(user.errors_30d)} erreurs</small></div>
          <span className={`role-tag ${user.role === 'admin' ? 'role-tag--admin' : ''}`}>{user.role === 'admin' ? 'Administrateur' : 'Utilisateur'}</span>
          <div className="admin-user-actions">
            <button type="button" className="secondary-button admin-edit-button" disabled={busy} onClick={() => startEditing(user)}><Pencil size={14} /> Modifier</button>
            <button type="button" className="danger-button" disabled={busy || String(user.user_id) === String(currentUserId)} onClick={() => void handleDelete(user)} title={String(user.user_id) === String(currentUserId) ? 'Tu ne peux pas supprimer ton propre compte' : `Supprimer ${user.username}`}><Trash2 size={15} /> Supprimer</button>
          </div>
          {editingId === String(user.user_id) && <form className="admin-user-editor" onSubmit={(event) => void handleUpdate(event)}>
            <label className="form-field"><span>Pseudo</span><input value={editUsername} minLength={3} maxLength={100} onChange={(event) => setEditUsername(event.target.value)} required /></label>
            <label className="form-field"><span>Rôle</span><select value={editRole} onChange={(event) => setEditRole(event.target.value as 'admin' | 'user')}><option value="user">Utilisateur</option><option value="admin">Administrateur</option></select></label>
            <label className="form-field"><span>Nouveau mot de passe (facultatif)</span><input type="password" autoComplete="new-password" placeholder="Laisser vide pour conserver" value={editPassword} minLength={12} maxLength={1024} onChange={(event) => setEditPassword(event.target.value)} /></label>
            <div className="form-actions"><button type="submit" className="primary-button" disabled={busy || editUsername.trim().length < 3 || (editPassword.length > 0 && editPassword.length < 12)}><Save size={15} /> Enregistrer</button><button type="button" className="secondary-button" disabled={busy} onClick={() => setEditingId(null)}><X size={15} /> Annuler</button></div>
          </form>}
        </article>)}
      </div>}
      <p className="page-footnote">La mesure par utilisateur porte sur les requêtes API authentifiées. Les accès aux fichiers statiques, les connexions anonymes et les métriques système Cloudflare/Neon doivent être consultés dans les consoles fournisseurs. Le dernier administrateur ne peut être ni supprimé ni rétrogradé.</p>
    </section>
  </div>
}
