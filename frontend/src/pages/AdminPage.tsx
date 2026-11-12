import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { Activity, Database, Pencil, ShieldCheck, Trash2, UserPlus, Users, X, Save, Gauge } from 'lucide-react'
import { createManagedUser, deleteManagedUser, getAdminUsage, getManagedUsers, updateManagedUser, type AdminUsage, type ManagedUser } from '../api/admin'
import { formatNumber } from '../utils/numberFormat'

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

  async function refresh() {
    const [userResult, usageResult] = await Promise.all([getManagedUsers(), getAdminUsage()])
    setUsers(userResult.users)
    setUsage(usageResult)
  }

  useEffect(() => {
    let active = true
    Promise.all([getManagedUsers(), getAdminUsage()]).then(([userResult, usageResult]) => {
      if (!active) return
      setUsers(userResult.users); setUsage(usageResult)
    }).catch((err: unknown) => { if (active) setError(err instanceof Error ? err.message : 'Impossible de charger les données administratives.') })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [])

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

  async function handleDelete(user: ManagedUser) {
    if (!window.confirm(`Supprimer le compte « ${user.username} » ? Cette action est irréversible.`)) return
    setError(null); setSuccess(null); setBusy(true)
    try { await deleteManagedUser(user.user_id); await refresh(); setSuccess(`Le compte « ${user.username} » a été supprimé.`) }
    catch (err: unknown) { setError(err instanceof Error ? err.message : 'Impossible de supprimer cet utilisateur.') }
    finally { setBusy(false) }
  }

  const today = usage?.today
  const limits = usage?.freeLimits

  return <div className="page-content">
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
