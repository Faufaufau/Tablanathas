import { useEffect, useRef, useState } from 'react'
import { Clock3, Globe2, LayoutDashboard, LogOut, Settings2, ShieldCheck, Swords, UserRound, Users } from 'lucide-react'
import { getAvailableDashboardTurns, getCurrentDashboard, getPlayerDirectory } from './api/dashboard'
import { getUserConfig, type UserScenario } from './api/config'
import type { AuthUser } from './api/auth'
import type { DashboardPlayer, PlayerDirectoryEntry } from './types/dashboard'
import StatCard from './components/StatCard'
import PlayerTable from './components/PlayerTable'
import RankingSection from './components/RankingSection'
import HistoryPage from './pages/HistoryPage'
import ConfigPage from './pages/ConfigPage'
import PlayerDetailsPage from './pages/PlayerDetailsPage'
import AdminPage from './pages/AdminPage'
import WorldPage from './pages/WorldPage'
import WarPage from './pages/WarPage'
import { formatFixedNumber, formatNumber } from './utils/numberFormat'

type PageKey = 'index' | 'history' | 'config' | 'details' | 'world' | 'war' | 'admin'
const validPages: PageKey[] = ['index', 'history', 'config', 'details', 'world', 'war', 'admin']
function initialPage(): PageKey {
  const requested = new URLSearchParams(window.location.search).get('page') as PageKey | null
  return requested && validPages.includes(requested) ? requested : 'index'
}
const navigation: { key: PageKey; label: string; icon: typeof LayoutDashboard }[] = [
  { key: 'index', label: 'Vue générale', icon: LayoutDashboard },
  { key: 'history', label: 'Historique', icon: Clock3 },
  { key: 'config', label: 'Config', icon: Settings2 },
  { key: 'details', label: 'Détails', icon: UserRound },
  { key: 'world', label: 'Le monde', icon: Globe2 },
  { key: 'war', label: 'Guerre', icon: Swords },
  { key: 'admin', label: 'Administration', icon: ShieldCheck },
]

function Dashboard({ onLogout, user }: { onLogout: () => void; user: AuthUser }) {
  const [players, setPlayers] = useState<DashboardPlayer[]>([])
  const [playerDirectory, setPlayerDirectory] = useState<PlayerDirectoryEntry[]>([])
  const [scenarios, setScenarios] = useState<UserScenario[]>([])
  const [selectedScenarioId, setSelectedScenarioId] = useState(() => new URLSearchParams(window.location.search).get('scenario') ?? '')
  const [scenarioLoaded, setScenarioLoaded] = useState(false)
  const [selectedPlayerId, setSelectedPlayerId] = useState(() => new URLSearchParams(window.location.search).get('player') ?? '')
  const [page, setPage] = useState<PageKey>(initialPage)
  const initialUrlWriteRef = useRef(false)
  const historyNavigationRef = useRef(false)
  const [availableTurns, setAvailableTurns] = useState<number[]>([])
  const [selectedTurn, setSelectedTurn] = useState(() => new URLSearchParams(window.location.search).get('turn') ?? '')
  const [currentGameTurn, setCurrentGameTurn] = useState(0)
  const [turnsLoaded, setTurnsLoaded] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [directoryWarning, setDirectoryWarning] = useState<string | null>(null)

  useEffect(() => {
    if (page === 'admin' && user.role !== 'admin') setPage('index')
  }, [page, user.role])

  useEffect(() => {
    const readLocation = () => {
      historyNavigationRef.current = true
      const params = new URLSearchParams(window.location.search)
      const requested = params.get('page') as PageKey | null
      const defaultScenario = scenarios.find((scenario) => scenario.is_default) ?? scenarios[0]
      setPage(requested && validPages.includes(requested) && (requested !== 'admin' || user.role === 'admin') ? requested : 'index')
      setSelectedTurn(params.get('turn') ?? '')
      setSelectedPlayerId(params.get('player') ?? '')
      setSelectedScenarioId(params.get('scenario') ?? String(defaultScenario?.scenario_id ?? ''))
    }
    window.addEventListener('popstate', readLocation)
    return () => window.removeEventListener('popstate', readLocation)
  }, [user.role, scenarios])

  useEffect(() => {
    const params = new URLSearchParams()
    if (page !== 'index') params.set('page', page)
    if (selectedTurn) params.set('turn', selectedTurn)
    if (selectedPlayerId) params.set('player', selectedPlayerId)
    if (selectedScenarioId) params.set('scenario', selectedScenarioId)
    const query = params.toString()
    const nextUrl = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`
    if (nextUrl === currentUrl) {
      historyNavigationRef.current = false
      initialUrlWriteRef.current = true
      return
    }
    if (historyNavigationRef.current || !initialUrlWriteRef.current) {
      // Une navigation arrière/avant doit restaurer l'état sans créer une nouvelle entrée.
      window.history.replaceState({ page }, '', nextUrl)
      historyNavigationRef.current = false
      initialUrlWriteRef.current = true
    } else {
      window.history.pushState({ page }, '', nextUrl)
    }
  }, [page, selectedTurn, selectedPlayerId, selectedScenarioId])

  useEffect(() => {
    const controller = new AbortController()
    getUserConfig(controller.signal).then((config) => {
      if (controller.signal.aborted) return
      setScenarios(config.scenarios)
      const defaultScenario = config.scenarios.find((scenario) => scenario.is_default) ?? config.scenarios[0]
      if (defaultScenario) {
        setSelectedScenarioId((current) => config.scenarios.some((scenario) => String(scenario.scenario_id) === current)
          ? current
          : String(defaultScenario.scenario_id))
      } else {
        setError('Aucun scénario économique n’est configuré pour cette partie.')
        setLoading(false)
      }
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : 'Impossible de charger les scénarios.')
        setLoading(false)
      }
    }).finally(() => {
      if (!controller.signal.aborted) setScenarioLoaded(true)
    })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    getAvailableDashboardTurns().then((data) => {
      if (controller.signal.aborted) return
      const turns = [...new Set(data.turns.map(Number).filter((turn) => Number.isInteger(turn) && turn >= 0))]
        .sort((a, b) => b - a)
      setCurrentGameTurn(Number(data.current_turn) || 0)
      setAvailableTurns(turns)
      setSelectedTurn((current) => turns.some((turn) => String(turn) === current)
        ? current
        : String(turns.includes(Number(data.current_turn)) ? Number(data.current_turn) : turns[0] ?? ''))
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Impossible de charger les tours disponibles.')
    }).finally(() => {
      if (!controller.signal.aborted) setTurnsLoaded(true)
    })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (page !== 'index' || !turnsLoaded || !scenarioLoaded || !selectedScenarioId) return
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    const requestedTurn = selectedTurn === '' ? undefined : Number(selectedTurn)
    getCurrentDashboard(requestedTurn, selectedScenarioId, controller.signal).then((data) => {
      if (controller.signal.aborted) return
      setPlayers(data)
      setSelectedPlayerId((current) => data.some((player) => String(player.player_id) === current)
        ? current
        : String(data[0]?.player_id ?? ''))
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Erreur lors du chargement du dashboard.')
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [page, selectedTurn, turnsLoaded, scenarioLoaded, selectedScenarioId])

  // L'accès direct à Détails n'a besoin que d'un annuaire léger pour le sélecteur.
  // Éviter de calculer toutes les métriques économiques de tous les pays dans ce cas.
  useEffect(() => {
    if (page !== 'details' || players.length > 0 || playerDirectory.length > 0 || !turnsLoaded || !scenarioLoaded || !selectedScenarioId) return
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    getPlayerDirectory(controller.signal).then((data) => {
      if (controller.signal.aborted) return
      setDirectoryWarning(null)
      setPlayerDirectory(data)
      if (data.length === 0 && !selectedPlayerId) {
        setDirectoryWarning('Aucun pays n’est disponible pour cette partie. Retour à la Vue générale.')
        setPage('index')
        return
      }
      setSelectedPlayerId((current) => data.some((player) => String(player.player_id) === current)
        ? current
        : current || String(data[0]?.player_id ?? ''))
    }).catch((err: unknown) => {
      if (controller.signal.aborted) return
      const message = err instanceof Error ? err.message : 'Erreur lors du chargement de la liste des pays.'
      // L’annuaire ne doit pas bloquer une fiche ouverte par son identifiant.
      // PlayerDetailsPage charge la fiche individuelle de façon indépendante.
      setDirectoryWarning(message)
      // Une 404 d'annuaire invalide le point d'entrée Détails : revenir à l'index.
      // Pour une erreur réseau temporaire, une fiche déjà identifiée peut continuer à charger.
      if (!selectedPlayerId || /\b404\b|not found/i.test(message)) setPage('index')
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [page, players.length, playerDirectory.length, turnsLoaded, scenarioLoaded, selectedScenarioId, selectedPlayerId])

  function showPlayerDetails(playerId: string) {
    setDirectoryWarning(null)
    setSelectedPlayerId(playerId)
    setPage('details')
  }

  const currentTurn = currentGameTurn || Number(players[0]?.current_game_turn ?? 0)
  const displayedTurn = selectedTurn === '' ? currentTurn : Number(selectedTurn)
  const isHistoricalView = displayedTurn !== currentTurn
  const finite = (value: unknown) => value === null || value === undefined || value === ''
    ? null
    : Number.isFinite(Number(value)) ? Number(value) : null
  const progressValues = players.map((player) => finite(player.tech_progress_score)).filter((value): value is number => value !== null)
  const bestProgressValue = progressValues.length ? Math.max(...progressValues) : null
  const bestProgressNames = bestProgressValue === null ? [] : players.filter((player) => finite(player.tech_progress_score) === bestProgressValue).map((player) => player.player_name)
  const economicValues = players.map((player) => finite(player.max_economic_potential_billion)).filter((value): value is number => value !== null)
  const bestEconomicValue = economicValues.length ? Math.max(...economicValues) : null
  const bestEconomicNames = bestEconomicValue === null ? [] : players.filter((player) => finite(player.max_economic_potential_billion) === bestEconomicValue).map((player) => player.player_name)
  const globalEconomicPotential = economicValues.reduce((sum, value) => sum + value, 0)
  const happinessValues = players.map((player) => finite(player.player_happiness)).filter((value): value is number => value !== null)
  const smallestHappiness = happinessValues.length ? Math.min(...happinessValues) : null
  const smallestHappinessNames = smallestHappiness === null ? [] : players.filter((player) => finite(player.player_happiness) === smallestHappiness).map((player) => player.player_name)
  const activePage = navigation.find((item) => item.key === page)

  // En Détails, conserver le composant monté pendant le rafraîchissement du dashboard :
  // il possède son propre chargement de fiche/historique et doit garder le tour sélectionné.
  if (loading && (page === 'index' || (page === 'details' && !selectedPlayerId && players.length === 0 && playerDirectory.length === 0))) return <main className="page"><p className="page-message">Chargement de Tablanathas…</p></main>
  if (error && (page === 'index' || (page === 'details' && !selectedPlayerId && players.length === 0 && playerDirectory.length === 0))) return <main className="page"><p className="notice notice--error">{error}</p></main>

  return <main className="page">
    <header className="app-header">
      <div className="brand-lockup"><div className="brand-mark"><img src="/logo.png" alt="Logo Tablanathas" /></div><div><p className="eyebrow">TABLEAU DE BORD STRATÉGIQUE</p><h1>Tablanathas</h1><p className="subtitle">Analyse de la partie · tour {formatNumber(displayedTurn)}{isHistoricalView ? ' · vue historique' : ''}</p></div></div>
      <div className="header-actions">
        <label className="turn-badge turn-badge--select" htmlFor="dashboard-turn"><span>Tour consulté</span>
          <select id="dashboard-turn" value={selectedTurn || String(currentTurn)} onChange={(event) => setSelectedTurn(event.target.value)} disabled={!availableTurns.length}>
            {availableTurns.length ? availableTurns.map((turn) => <option key={turn} value={String(turn)}>Tour {formatNumber(turn)}{turn === currentTurn ? ' · actuel' : ''}</option>) : <option value={String(currentTurn)}>Tour {formatNumber(currentTurn)} · actuel</option>}
          </select>
        </label>
        <button className="logout-button" type="button" onClick={onLogout}><LogOut size={15} /> Déconnexion</button>
      </div>
    </header>

    <nav className="app-nav" aria-label="Navigation principale">
      {navigation.filter((item) => item.key !== 'admin' || user.role === 'admin').map(({ key, label, icon: Icon }) => <button type="button" key={key} className={`app-nav__item ${page === key ? 'active' : ''}`} aria-current={page === key ? 'page' : undefined} onClick={() => setPage(key)}><Icon size={17} />{label}{key === 'war' && <span className="nav-beta">BETA</span>}{key === 'index' && <span className="nav-count">{formatNumber(players.length)}</span>}</button>)}
    </nav>

    <div className="page-title-row"><div><p className="eyebrow">{activePage?.label.toUpperCase()}</p><h2>{({ index: 'Vue générale', history: 'Historique des captures', config: 'Configuration personnelle', details: 'Détails du joueur', world: 'Le monde', war: 'Simulateur de guerre', admin: 'Administration des utilisateurs' })[page]}</h2></div>{page === 'index' && <span className="page-meta"><Users size={15} /> {formatNumber(players.length)} joueurs · tour {formatNumber(displayedTurn)} · scénario {scenarios.find((scenario) => String(scenario.scenario_id) === selectedScenarioId)?.scenario_name ?? '—'}</span>}</div>
    {page === 'index' && directoryWarning && <p className="notice notice--warning" role="status">Retour à la Vue générale : {directoryWarning}</p>}
    {page === 'details' && directoryWarning && selectedPlayerId && <p className="notice notice--warning" role="status">La liste complète des pays est momentanément indisponible. La fiche du pays demandé reste accessible. ({directoryWarning})</p>}
    {page === 'details' && error && <p className="notice notice--error" role="alert">{error}</p>}

    {page === 'index' && <div className="page-content">
      {isHistoricalView && <p className="notice historical-view-notice" role="status">Tu consultes les données enregistrées au tour {formatNumber(displayedTurn)}. Les calculs personnels sont appliqués aux données historiques de ce tour.</p>}
      <section className="stats-grid">
        <StatCard label="Meilleur progrès technologique" value={bestProgressNames.join(' / ') || '—'} description={bestProgressValue === null ? 'Aucune donnée disponible' : `${formatNumber(bestProgressValue, { maximumFractionDigits: 2 })} PTech`} />
        <StatCard label="Meilleur potentiel économique" value={bestEconomicNames.join(' / ') || '—'} description={bestEconomicValue === null ? undefined : `${formatFixedNumber(bestEconomicValue, 1)} G`} />
        <StatCard label="Potentiel économique mondial" value={`${formatFixedNumber(globalEconomicPotential, 1)} G`} description="Somme des potentiels économiques individuels" />
        <StatCard label="Plus petit bonheur" value={smallestHappinessNames.join(' / ') || '—'} description={smallestHappiness === null ? 'Aucune donnée disponible' : `${formatFixedNumber(smallestHappiness, 1)} / 100`} />
      </section>
      <section className="panel">
        <div className="panel-header"><div><h2>Classement par progrès technologique</h2><p>Clique sur un nom pour ouvrir sa fiche.</p></div><span className="player-count"><Users size={16} /> {formatNumber(players.length)}</span></div>
        <PlayerTable players={players} onSelectPlayer={showPlayerDetails} />
      </section>
      <RankingSection players={players} onSelectPlayer={showPlayerDetails} />
    </div>}
    {page === 'history' && <HistoryPage onSelectPlayer={showPlayerDetails} />}
    {page === 'config' && <ConfigPage />}
    {page === 'details' && <PlayerDetailsPage
      players={players.length > 0 ? players : playerDirectory}
      selectedPlayerId={selectedPlayerId}
      onSelectPlayer={setSelectedPlayerId}
      preferredTurn={selectedTurn}
      onSelectTurn={setSelectedTurn}
      scenarios={scenarios}
      selectedScenarioId={selectedScenarioId}
      onSelectScenario={setSelectedScenarioId}
    />}
    {page === 'world' && <WorldPage scenarioId={selectedScenarioId} turn={displayedTurn} />}
    {page === 'war' && <WarPage scenarioId={selectedScenarioId} />}
    {page === 'admin' && user.role === 'admin' && <AdminPage currentUserId={user.user_id} />}

    <footer className="app-footer"><span>Tablanathas</span><span>Captures automatiques · Fuseau Europe/Paris</span></footer>
  </main>
}

export default Dashboard
