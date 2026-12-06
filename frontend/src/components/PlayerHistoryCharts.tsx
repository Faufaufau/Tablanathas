import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'

import type { PlayerHistoryPoint } from '../types/history'
import { formatNumber } from '../utils/numberFormat'
import { getRegularCycleTicks } from '../utils/chartTicks'
import { normalizeEconomicScenarioLabel } from '../utils/economicScenarioLabel'

type ChartPoint = { tour: number } & Record<string, number | null>
type Series = { key: string; label: string; color: string }

interface PlayerHistoryChartsProps {
  history: PlayerHistoryPoint[]
  playerName: string
  selectedTurn: string
  scenarioName: string
}

function numeric(input: unknown): number | null {
  if (input === null || input === undefined || input === '') return null
  const parsed = Number(input)
  return Number.isFinite(parsed) ? parsed : null
}

function formatValue(input: unknown, fractionDigits = 2): string {
  const parsed = numeric(input)
  if (parsed === null) return '—'
  return formatNumber(parsed, { maximumFractionDigits: fractionDigits })
}

function formatGiga(input: unknown): string {
  const parsed = numeric(input)
  return parsed === null ? '—' : `${formatNumber(parsed, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} G`
}

function compactAxis(input: number, maximumFractionDigits = 1): string {
  return formatNumber(input, { maximumFractionDigits })
}

// Les valeurs économiques source sont déjà exprimées en milliards : 1 000 G = 1 T.
function economicAxis(input: number): string {
  const scaled = Math.abs(input) >= 1_000 ? input / 1_000 : input
  const unit = Math.abs(input) >= 1_000 ? ' T' : ' G'
  return `${formatNumber(scaled, { maximumFractionDigits: 1 })}${unit}`
}

function cleanScenarioName(input: string | null | undefined): string {
  return normalizeEconomicScenarioLabel(input)
}

function HistoryChart({
  title,
  data,
  series,
  reversedRank = false,
  compact = false,
  compactFractionDigits = 1,
  yAxisFormatter,
  valueFormatter,
  yMin,
  yMax,
}: {
  title: string
  data: ChartPoint[]
  series: Series[]
  reversedRank?: boolean
  compact?: boolean
  compactFractionDigits?: number
  yAxisFormatter?: (value: number) => string
  valueFormatter?: (value: number) => string
  yMin?: number
  yMax?: number
}) {
  const hasValues = series.some((item) => data.some((point) => typeof point[item.key] === 'number'))
  const cycleTicks = getRegularCycleTicks(data.map((point) => point.tour))
  return (
    <article className="history-chart">
      <h3>{title}</h3>
      {!hasValues ? <p className="history-empty">Aucune donnée historique pour ce graphique.</p> : (
        <ResponsiveContainer width="100%" height={260}>
          <LineChart data={data} margin={{ top: 12, right: 18, bottom: 8, left: 4 }}>
            <CartesianGrid stroke="#293550" strokeDasharray="3 3" />
            <XAxis dataKey="tour" type="number" domain={['dataMin', 'dataMax']} ticks={cycleTicks} allowDecimals={false} interval={0} stroke="#98a5c1" tickFormatter={(v) => `C${formatNumber(v)}`} />
            <YAxis
              stroke="#98a5c1"
              reversed={reversedRank}
              allowDecimals={!reversedRank}
              domain={reversedRank ? [yMin ?? 1, yMax ?? 'auto'] : [yMin ?? 'auto', yMax ?? 'auto']}
              allowDataOverflow={yMin !== undefined || yMax !== undefined}
              tickFormatter={yAxisFormatter ?? (compact ? (v) => compactAxis(v, compactFractionDigits) : undefined)}
              width={compact || yAxisFormatter ? 104 : 72}
            />
            <Tooltip
              contentStyle={{ background: '#000000', border: '1px solid #42102f' }}
              labelFormatter={(v) =>
  `C${formatNumber(
    typeof v === "string" || typeof v === "number" ? v : null
  )}`
}
              formatter={(v, name) => [v === null || v === undefined ? '—' : valueFormatter ? valueFormatter(Number(v)) : formatValue(v, 3), name]}
            />
            {series.map((item) => (
              <Line
                key={item.key}
                type="monotone"
                dataKey={item.key}
                name={item.label}
                stroke={item.color}
                strokeWidth={2}
                dot={{ r: 3 }}
                connectNulls
                activeDot={{ r: 5 }}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      )}
    </article>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return <div className="detail-stat history-stat"><span>{label}</span><strong>{value}</strong></div>
}

export default function PlayerHistoryCharts({ history, playerName, selectedTurn, scenarioName }: PlayerHistoryChartsProps) {
  const orderedHistory = [...history].sort((a, b) => Number(a.game_turn) - Number(b.game_turn))
  const selectedTurnNumber = selectedTurn.trim() === '' ? Number.NaN : Number(selectedTurn)
  const hasSelectedTurn = Number.isFinite(selectedTurnNumber)
  // En vue historique, une courbe ne doit jamais montrer de données postérieures au tour consulté.
  const visibleHistory = hasSelectedTurn
    ? orderedHistory.filter((point) => Number(point.game_turn) <= selectedTurnNumber)
    : orderedHistory
  const data: ChartPoint[] = visibleHistory.map((point) => ({
    tour: Number(point.game_turn),
    potentielEco: numeric(point.max_economic_potential_billion),
    rangEco: numeric(point.economic_potential_rank) !== null && Number(point.economic_potential_rank) > 0 ? numeric(point.economic_potential_rank) : null,
    progresTech: numeric(point.tech_progress_score),
    rangProgresTech: numeric(point.tech_progress_rank) !== null && Number(point.tech_progress_rank) > 0 ? numeric(point.tech_progress_rank) : null,
    agricultureTech: numeric(point.agriculture_tech),
    industrieTech: numeric(point.industry_tech),
    commerceTech: numeric(point.commerce_tech),
    techSup: numeric(point.estimated_tech_sup_level),
    educationPrimaire: numeric(point.education_primary_pct),
    educationSecondaire: numeric(point.education_secondary_pct),
    educationSuperieure: numeric(point.education_higher_pct),
    population: numeric(point.population),
    bonheur: numeric(point.happiness),
    territoire: numeric(point.land_size),
    pollution: numeric(point.pollution),
  }))
  const selectedPoint = hasSelectedTurn
    ? orderedHistory.find((point) => Number(point.game_turn) === selectedTurnNumber) ?? null
    : orderedHistory[orderedHistory.length - 1] ?? null

  const scenarioValues = selectedPoint ? [
    { label: 'Agriculture', value: selectedPoint.agriculture_scenario_billion },
    { label: 'Industrie', value: selectedPoint.industry_scenario_billion },
    { label: 'Agro-industrie (Agriculture + Industrie)', value: selectedPoint.mixed_agriculture_industry_scenario_billion },
    { label: 'Commerce', value: selectedPoint.commerce_scenario_billion },
    { label: 'Industrie commerciale (Industrie + Commerce)', value: selectedPoint.war_scenario_billion },
    { label: 'Agro-industrie militarisée (Agriculture + Industrie)', value: selectedPoint.militarized_agro_industry_scenario_billion },
    ...(selectedPoint.custom_scenario_enabled ? [{ label: selectedPoint.custom_scenario_name || 'Scénario personnalisé', value: selectedPoint.custom_economic_scenario_billion }] : []),
  ] : []

  return (
    <>
      <section className="panel history-panel history-section">
        <div className="panel-header">
          <div>
            <p className="eyebrow">POTENTIEL ÉCONOMIQUE</p>
            <h2>Économie</h2>
            <p>{playerName} · tour sélectionné : {selectedTurn ? formatNumber(selectedTurn) : '—'} · hypothèses : {scenarioName || 'scénario par défaut'}</p>
            <p>Les courbes s’arrêtent au tour consulté ; les indicateurs et scénarios correspondent à ce tour.</p>
          </div>
        </div>
        <div className="detail-stat-grid history-summary-grid">
          <Stat label="Potentiel économique maximal" value={formatGiga(selectedPoint?.max_economic_potential_billion)} />
          <Stat label="Rang économique" value={formatValue(selectedPoint?.economic_potential_rank, 0)} />
          <Stat label="Meilleur scénario" value={cleanScenarioName(selectedPoint?.economic_best_scenario)} />
        </div>
        <div className="economic-scenario-list">
          <div className="economic-scenario-list__header"><h3>Scénarios économiques du tour {selectedTurn ? formatNumber(selectedTurn) : '—'}</h3><span>Valeurs en G</span></div>
          {scenarioValues.every((scenario) => numeric(scenario.value) === null) ? <p className="history-empty">Les résultats détaillés des scénarios ne sont pas disponibles pour ce tour.</p> : (
            <div className="economic-scenario-list__grid">
              {scenarioValues.map((scenario) => {
                const bestLabel = cleanScenarioName(selectedPoint?.economic_best_scenario)
                const isBest = bestLabel === scenario.label
                return <div className={`economic-scenario-value ${isBest ? 'economic-scenario-value--best' : ''}`} key={scenario.label}>
                  <span>{scenario.label}{isBest ? ' · meilleur' : ''}</span>
                  <strong>{formatGiga(scenario.value)}</strong>
                </div>
              })}
            </div>
          )}
        </div>
        {visibleHistory.length === 0 ? <p className="history-empty">Aucune donnée historique disponible jusqu’à ce tour.</p> : (
          <div className="history-grid">
            <HistoryChart title="Évolution du potentiel économique" data={data} series={[{ key: 'potentielEco', label: 'Potentiel économique (G)', color: '#ffbd69' }]} yAxisFormatter={economicAxis} valueFormatter={economicAxis} yMin={0} />
            <HistoryChart title="Évolution du rang économique" data={data} series={[{ key: 'rangEco', label: 'Rang économique', color: '#c49bff' }]} reversedRank yMin={1} />
          </div>
        )}
      </section>

      <section className="panel history-panel history-section">
        <div className="panel-header">
          <div>
            <p className="eyebrow">RENDEMENT ET RECHERCHE</p>
            <h2>Technologie</h2>
            <p>Progrès technologique pondéré et classement parmi les pays, avec les trois branches technologiques.</p>
          </div>
        </div>
        <div className="detail-stat-grid history-summary-grid">
          <Stat label="Progrès technologique" value={`${formatValue(selectedPoint?.tech_progress_score, 2)} PTech`} />
          <Stat label="Rang par progrès technologique" value={formatValue(selectedPoint?.tech_progress_rank, 0)} />
        </div>
        {visibleHistory.length === 0 ? <p className="history-empty">Aucune donnée historique disponible jusqu’à ce tour.</p> : (
          <div className="history-grid">
            <HistoryChart title="Évolution du progrès technologique" data={data} series={[{ key: 'progresTech', label: 'Progrès technologique (PTech)', color: '#8da8ff' }]} yMin={0} />
            <HistoryChart title="Évolution du classement par progrès technologique" data={data} series={[{ key: 'rangProgresTech', label: 'Rang par progrès technologique', color: '#67d6b3' }]} reversedRank yMin={1} />
            <HistoryChart title="Évolution des niveaux technologiques" data={data} series={[
              { key: 'agricultureTech', label: 'Agriculture', color: '#78cf8a' },
              { key: 'industrieTech', label: 'Industrie', color: '#8da8ff' },
              { key: 'commerceTech', label: 'Commerce', color: '#ffbd69' },
              { key: 'techSup', label: 'Technologie supérieure', color: '#c49bff' },
            ]} compact yMin={0} />
          </div>
        )}
      </section>

      <section className="panel history-panel history-section">
        <div className="panel-header">
          <div>
            <p className="eyebrow">INDICATEURS DU PAYS</p>
            <h2>Général</h2>
            <p>Évolution des paramètres démographiques, sociaux et territoriaux.</p>
          </div>
        </div>
        {visibleHistory.length === 0 ? <p className="history-empty">Aucune donnée historique disponible jusqu’à ce tour.</p> : (
          <div className="history-grid">
            <HistoryChart title="Évolution des taux d’éducation" data={data} series={[
              { key: 'educationPrimaire', label: 'Primaire (%)', color: '#8da8ff' },
              { key: 'educationSecondaire', label: 'Secondaire (%)', color: '#67d6b3' },
              { key: 'educationSuperieure', label: 'Supérieure (%)', color: '#ffbd69' },
            ]} yMin={0} />
            <HistoryChart title="Évolution de la population" data={data} series={[{ key: 'population', label: 'Population', color: '#8da8ff' }]} compact yMin={0} />
            <HistoryChart title="Évolution du bonheur" data={data} series={[{ key: 'bonheur', label: 'Bonheur', color: '#ffbd69' }]} yMin={0} yMax={100} />
            <HistoryChart title="Évolution du territoire" data={data} series={[{ key: 'territoire', label: 'Superficie', color: '#67d6b3' }]} compact />
            <HistoryChart title="Évolution de la pollution" data={data} series={[{ key: 'pollution', label: 'Pollution', color: '#c49bff' }]} compact compactFractionDigits={2} yMin={0} />
          </div>
        )}
      </section>
    </>
  )
}
