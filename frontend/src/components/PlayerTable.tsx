import { useEffect, useMemo, useState } from 'react'
import type { DashboardPlayer } from '../types/dashboard'
import Pagination from './Pagination'
import HappinessFlag from './HappinessFlag'
import { formatFixedNumber, formatNumber } from '../utils/numberFormat'
import { normalizeEconomicScenarioLabel } from '../utils/economicScenarioLabel'
import { economicPotentialRankingClass, techSupRankingClass } from '../utils/rankingPresentation'

interface PlayerTableProps {
  players: DashboardPlayer[]
  onSelectPlayer: (playerId: string) => void
}

const PAGE_SIZE = 20

function numeric(value: string | number | null | undefined): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function cleanScenarioName(input: string | null | undefined): string {
  return normalizeEconomicScenarioLabel(input).replace(/\s*\([^()]*\)\s*$/, '').trim() || '—'
}

export default function PlayerTable({ players, onSelectPlayer }: PlayerTableProps) {
  const [page, setPage] = useState(1)
  const rankedPlayers = useMemo(() => {
    const sorted = [...players].sort((a, b) => {
      const delta = numeric(b.tech_progress_score) - numeric(a.tech_progress_score)
      if (delta !== 0) return delta
      return a.player_name.localeCompare(b.player_name, 'fr', { sensitivity: 'base', numeric: true })
    })
    let rank = 0
    let previousScore: number | null = null
    return sorted.map((player, index) => {
      const score = numeric(player.tech_progress_score)
      if (index === 0 || score !== previousScore) rank = index + 1
      previousScore = score
      return { player, rank }
    })
  }, [players])

  useEffect(() => setPage(1), [players])
  const pageCount = Math.max(1, Math.ceil(rankedPlayers.length / PAGE_SIZE))
  const currentPage = Math.min(page, pageCount)
  const visiblePlayers = rankedPlayers.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)

  return (
    <>
      <div className="table-container">
        <table className="player-table">
          <thead><tr><th>Rang</th><th>Nom</th><th>PRech</th><th>Progrès technologique</th><th>Lvl tech</th><th>Lvl tech sup</th><th>Potentiel économique</th><th>Meilleur scénario économique</th></tr></thead>
          <tbody>
            {visiblePlayers.map(({ player, rank }) => {
              const agriculture = Number(player.agriculture_tech)
              const industry = Number(player.industry_tech)
              const commerce = Number(player.commerce_tech)
              const allMax = agriculture >= 200 && industry >= 400 && commerce >= 400
              return <tr key={`${player.game_id}-${player.player_id}`}>
                <td><span className="rank-number">{formatNumber(rank)}</span></td>
                <td className="player-name"><span className="player-name__content"><button type="button" className="player-link" onClick={() => onSelectPlayer(String(player.player_id))}>{player.player_name}</button><HappinessFlag happiness={player.player_happiness} enabled={player.happiness_trigger_enabled} threshold={player.happiness_trigger_threshold} /></span></td>
                <td>{formatNumber(player.research_points, { maximumFractionDigits: 0 })}</td>
                <td>{formatNumber(player.tech_progress_score, { maximumFractionDigits: 2 })} PTech</td>
                <td title="Agriculture / Industrie / Commerce">{allMax ? <span className="ranking-level-max">Max</span> : <><span style={{ color: '#78cf8a' }}>{formatNumber(player.agriculture_tech, { maximumFractionDigits: 0 })}</span>/<span style={{ color: '#bf8a5e' }}>{formatNumber(player.industry_tech, { maximumFractionDigits: 0 })}</span>/<span style={{ color: '#8da8ff' }}>{formatNumber(player.commerce_tech, { maximumFractionDigits: 0 })}</span></>}</td>
                <td><span className={techSupRankingClass(player.estimated_tech_sup_level)}>{formatNumber(player.estimated_tech_sup_level, { maximumFractionDigits: 0 })}</span></td>
                <td><span className={economicPotentialRankingClass(player.max_economic_potential_billion)}>{formatFixedNumber(player.max_economic_potential_billion, 1)} G</span></td>
                <td>{cleanScenarioName(player.economic_best_scenario)}</td>
              </tr>
            })}
          </tbody>
        </table>
      </div>
      <Pagination page={currentPage} pageSize={PAGE_SIZE} totalItems={rankedPlayers.length} onPageChange={setPage} />
    </>
  )
}
