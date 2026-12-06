import { useEffect, useMemo, useState } from 'react'
import type { DashboardPlayer } from '../types/dashboard'
import Pagination from './Pagination'
import HappinessFlag from './HappinessFlag'
import { formatFixedNumber, formatNumber } from '../utils/numberFormat'
import { economicPotentialRankingClass } from '../utils/rankingPresentation'

type RankingKey = 'economic' | 'technology' | 'military' | 'commodities'
type RankingConfig = {
  label: string
  description: string
  value: (player: DashboardPlayer) => number | null
  format: (player: DashboardPlayer) => string
}

function nullableNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function industrialCapacityDisplay(mtInput: unknown, soldiersInput?: unknown, materialDivisor?: unknown): string {
  if (mtInput === null || mtInput === undefined || mtInput === '') return '—'
  const mt = Number(mtInput)
  if (!Number.isFinite(mt)) return String(mtInput)
  const divisor = Number(materialDivisor)
  const effectiveDivisor = Number.isFinite(divisor) && divisor > 0 ? divisor : 132.5
  const soldiersRaw = soldiersInput === null || soldiersInput === undefined || soldiersInput === ''
    ? Math.max(0, Math.floor(1_000_000 * Math.pow(mt / effectiveDivisor, 1 / 1.3)))
    : Number(soldiersInput)
  const soldiersLabel = Number.isFinite(soldiersRaw) ? `${formatFixedNumber(soldiersRaw / 1_000_000, 1)}M Soldats` : '—'
  return `${formatFixedNumber(mt, 1)} Mt - ${soldiersLabel}`
}

const rankingOptions: { key: RankingKey; label: string }[] = [
  { key: 'economic', label: 'Potentiel économique' },
  { key: 'technology', label: 'Productivité technologique' },
  { key: 'military', label: 'Stockage militaire max' },
  { key: 'commodities', label: 'Commodités max' },
]

const rankingConfig: Record<RankingKey, RankingConfig> = {
  economic: {
    label: 'Potentiel économique', description: 'Potentiel économique maximal estimé, en G.',
    value: (p) => nullableNumber(p.max_economic_potential_billion),
    format: (p) => `${formatFixedNumber(p.max_economic_potential_billion, 1)} G`,
  },
  technology: {
    label: 'Productivité technologique', description: 'Production nette de PTech disponible au prochain cycle.',
    value: (p) => nullableNumber(p.next_turn_tech_production),
    format: (p) => formatFixedNumber(p.next_turn_tech_production, 1),
  },
  military: {
    label: 'Stockage militaire max', description: 'Capacité maximale de stockage militaire : Mt et équivalent en soldats.',
    value: (p) => nullableNumber(p.industrial_reserve_capacity_mt),
    format: (p) => industrialCapacityDisplay(
      p.industrial_reserve_capacity_mt,
      p.industrial_reserve_max_soldiers,
      p.soldier_material_divisor ?? (p.ultimate_warrior_wonder_enabled ? 66.25 : 132.5),
    ),
  },
  commodities: {
    label: 'Commodités max', description: 'Capacité maximale de stockage de commodités, exprimée en G.',
    value: (p) => nullableNumber(p.commerce_commodities_max),
    format: (p) => `${formatFixedNumber(p.commerce_commodities_max, 1)} G`,
  },
}

interface RankingSectionProps {
  players: DashboardPlayer[]
  onSelectPlayer: (playerId: string) => void
}

export default function RankingSection({ players, onSelectPlayer }: RankingSectionProps) {
  const [selected, setSelected] = useState<RankingKey>('economic')
  const [page, setPage] = useState(1)
  useEffect(() => setPage(1), [selected, players.length])
  const config = rankingConfig[selected]
  const pageSize = 20
  const rankedPlayers = useMemo(() => [...players].sort((a, b) => {
    const av = config.value(a), bv = config.value(b)
    if (av === null && bv !== null) return 1
    if (av !== null && bv === null) return -1
    if (av !== null && bv !== null && av !== bv) return bv - av
    return a.player_name.localeCompare(b.player_name, 'fr', { sensitivity: 'base', numeric: true })
  }), [players, config])
  const pageCount = Math.max(1, Math.ceil(rankedPlayers.length / pageSize))
  const currentPage = Math.min(page, pageCount)
  const visiblePlayers = rankedPlayers.slice((currentPage - 1) * pageSize, currentPage * pageSize)

  return (
    <section className="panel ranking-panel">
      <div className="panel-header"><div><h2>Classements détaillés</h2><p>{config.description}</p></div></div>
      <div className="ranking-tabs" role="tablist" aria-label="Type de classement">
        {rankingOptions.map((option) => <button key={option.key} type="button" role="tab" aria-selected={selected === option.key} className={`ranking-tab ${selected === option.key ? 'active' : ''}`} onClick={() => { setSelected(option.key); setPage(1) }}>{option.label}</button>)}
      </div>
      <div className="table-container">
        <table className="player-table"><thead><tr><th>Rang</th><th>Nom</th><th>Valeur</th></tr></thead>
          <tbody>{visiblePlayers.map((player, index) => <tr key={`${player.game_id}-${player.player_id}`}>
            <td><span className="rank-number">{formatNumber((currentPage - 1) * pageSize + index + 1)}</span></td>
            <td className="player-name"><span className="player-name__content"><button type="button" className="player-link" onClick={() => onSelectPlayer(String(player.player_id))}>{player.player_name}</button><HappinessFlag happiness={player.player_happiness} enabled={player.happiness_trigger_enabled} threshold={player.happiness_trigger_threshold} /></span></td>
            <td className="ranking-value">{selected === 'economic' ? <span className={economicPotentialRankingClass(player.max_economic_potential_billion)}>{config.format(player)}</span> : config.format(player)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <Pagination page={currentPage} pageSize={pageSize} totalItems={rankedPlayers.length} onPageChange={setPage} />
    </section>
  )
}
