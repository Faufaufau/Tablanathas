import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Bar, BarChart, CartesianGrid, Cell, Legend, Line, LineChart, ResponsiveContainer,
  Tooltip, XAxis, YAxis,
} from 'recharts'
import { getAnathasGlobalGemStatsHistory, type GlobalGemStatsPoint } from '../api/anathas'
import {
  getWorldAnalytics, type WorldCountry, type WorldData, type WorldMetric,
  type AllianceTrackingEvent, type WorldMovement, type WorldRankingRow, type WorldTerritoryChange,
} from '../api/world'
import Pagination from '../components/Pagination'
import HappinessFlag from '../components/HappinessFlag'
import { formatFixedNumber, formatNumber } from '../utils/numberFormat'
import { getRegularCycleTicks } from '../utils/chartTicks'

const resourceOptions: Array<{ key: WorldMetric; label: string; unit: string }> = [
  { key: 'economic', label: 'Potentiel économique', unit: 'G' },
  { key: 'research', label: 'PRech', unit: 'PRech' },
  { key: 'territory', label: 'Territoire', unit: 'km²' },
  { key: 'military', label: 'Capacité militaire max', unit: 'Mt - Soldats' },
  { key: 'commodities', label: 'Commodités max', unit: 'G' },
  { key: 'population', label: 'Population', unit: 'habitants' },
]
const gemSeries = [
  { key: 'amethyst', label: 'Améthyste', color: '#a970d6' },
  { key: 'emerald', label: 'Émeraude', color: '#2fbf71' },
  { key: 'onyx', label: 'Onyx', color: '#9aa4b2' },
  { key: 'gold', label: 'Or', color: '#e4b83f' },
  { key: 'platinum', label: 'Platine', color: '#d4dbe3' },
  { key: 'ruby', label: 'Rubis', color: '#e34b5b' },
  { key: 'sapphire', label: 'Saphir', color: '#438fe0' },
  { key: 'topaz', label: 'Topaze', color: '#df9147' },
] as const
const alliancePalette = [
  '#6ea6e8', '#b18be8', '#e5a35d', '#54c4b1', '#d982a6', '#88b96d',
  '#d0bd63', '#7b91d8', '#c47bc9', '#5fa1b6', '#d27d69', '#88a0a8',
]
const WAR_PAGE_SIZE = 5
const TERRITORY_PAGE_SIZE = 10
const RANKING_PAGE_SIZE = 10
const ALLIANCE_TRACKING_PAGE_SIZE = 15

type AggregateTile = {
  key: string
  label: string
  value: number
  previous: number | null
  delta: number | null
  share: number
  soldiers?: number
}
type TreemapLayout = {
  item: AggregateTile
  x: number
  y: number
  width: number
  height: number
}
type AreaItem = AggregateTile & { area: number }
type ChartRow = WorldTerritoryChange & { color: string }

function n(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}
function metricFormat(value: number, unit: string, soldiers?: number): string {
  if (unit === 'Mt - Soldats') {
    const formattedMt = formatFixedNumber(value, 1)
    const formattedSoldiers = soldiers === undefined
      ? '—'
      : `${formatFixedNumber(soldiers / 1_000_000, 1)}M`
    return `${formattedMt} Mt - ${formattedSoldiers} Soldats`
  }
  const formatted = formatNumber(value, { maximumFractionDigits: unit === 'PRech' ? 0 : 1 })
  return `${formatted} ${unit}`
}
function formatShare(value: number): string {
  return `(${formatFixedNumber(value, 1)}% du total)`
}
function formatDelta(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  const sign = value > 0 ? '+' : ''
  return `${sign}${formatFixedNumber(value, 1)} %`
}
function formatMovementCycleTime(movement: WorldMovement): string {
  const timestamp = movement.observedAt ?? movement.observedFromAt
  if (!timestamp) return `C${formatNumber(movement.turn)} - --h--`

  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return `C${formatNumber(movement.turn)} - --h--`

  const parts = new Intl.DateTimeFormat('fr-FR', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const hour = parts.find((part) => part.type === 'hour')?.value ?? '--'
  const minute = parts.find((part) => part.type === 'minute')?.value ?? '--'
  return `C${formatNumber(movement.turn)} - ${hour}h${minute}`
}
function formatAllianceEventTime(event: AllianceTrackingEvent): string {
  if (!event.observedAt) return `C${formatNumber(event.turn)} - --h--`
  const date = new Date(event.observedAt)
  if (Number.isNaN(date.getTime())) return `C${formatNumber(event.turn)} - --h--`
  const parts = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date)
  const hour = parts.find((part) => part.type === 'hour')?.value ?? '--'
  const minute = parts.find((part) => part.type === 'minute')?.value ?? '--'
  return `C${formatNumber(event.turn)} - ${hour}h${minute}`
}
function allianceColor(allianceId: string | null): string {
  if (!allianceId) return '#81909b'
  let hash = 0
  for (let index = 0; index < allianceId.length; index += 1) {
    hash = ((hash << 5) - hash + allianceId.charCodeAt(index)) | 0
  }
  return alliancePalette[Math.abs(hash) % alliancePalette.length] ?? '#81909b'
}
function performanceColor(delta: number | null): string {
  const stops: Array<{ value: number; color: [number, number, number] }> = [
    { value: -4, color: [103, 0, 10] },
    { value: -1.5, color: [235, 0, 19] },
    { value: -0.6, color: [224, 91, 108] },
    { value: -0.1, color: [163, 143, 155] },
    { value: 0, color: [135, 153, 160] },
    { value: 0.1, color: [139, 166, 162] },
    { value: 0.5, color: [112, 190, 160] },
    { value: 1, color: [80, 207, 144] },
    { value: 1.5, color: [43, 174, 111] },
    { value: 2, color: [30, 139, 84] },
    { value: 3, color: [23, 112, 66] },
  ]
  if (delta === null || !Number.isFinite(delta)) return 'rgb(135,153,160)'
  const bounded = Math.max(stops[0].value, Math.min(stops[stops.length - 1].value, delta))
  const upperIndex = stops.findIndex((stop) => stop.value >= bounded)
  if (upperIndex <= 0) return `rgb(${stops[0].color.join(',')})`
  const lower = stops[upperIndex - 1]
  const upper = stops[upperIndex]
  const ratio = (bounded - lower.value) / (upper.value - lower.value)
  const rgb = lower.color.map((channel, index) => Math.round(channel + (upper.color[index] - channel) * ratio))
  return `rgb(${rgb.join(',')})`
}

function aggregateCountries(countries: WorldCountry[], allianceMode: boolean, metric: WorldMetric): Array<Omit<AggregateTile, 'delta' | 'share'>> {
  if (!allianceMode) return countries.map((country) => ({
    key: country.playerId,
    label: country.name,
    value: n(country.values[metric]),
    previous: country.previousValues ? n(country.previousValues[metric]) : null,
    soldiers: metric === 'military' ? n(country.militarySoldiers) : undefined,
  }))

  const grouped = new Map<string, { key: string; label: string; value: number; previous: number | null; soldiers: number }>()
  for (const country of countries) {
    const key = country.allianceId ? `alliance:${country.allianceId}` : 'independent'
    const label = country.allianceId ? country.allianceName : 'Sans alliance'
    const existing = grouped.get(key) ?? { key, label, value: 0, previous: country.previousValues ? 0 : null, soldiers: 0 }
    existing.value += n(country.values[metric])
    if (metric === 'military') existing.soldiers += n(country.militarySoldiers)
    if (existing.previous !== null) {
      if (!country.previousValues) existing.previous = null
      else existing.previous += n(country.previousValues[metric])
    }
    grouped.set(key, existing)
  }
  return [...grouped.values()]
}

function filterTerritoryChanges(items: WorldTerritoryChange[], allianceFilter: string, countryFilter: string): ChartRow[] {
  return items
    .filter((item) => (allianceFilter === 'all'
      || (allianceFilter === 'independent' ? !item.allianceId : item.allianceId === allianceFilter))
      && (countryFilter === 'all' || item.countryId === countryFilter))
    .map((item) => ({ ...item, color: allianceColor(item.allianceId) }))
}

function isSystemMovementId(id: string): boolean {
  return id === 'system:snapshot-unattributed'
}

function squarify(items: AggregateTile[]): TreemapLayout[] {
  const positiveItems = items.filter((item) => item.value > 0)
  const total = positiveItems.reduce((sum, item) => sum + item.value, 0)
  if (!positiveItems.length || total <= 0) return []

  const remaining: AreaItem[] = [...positiveItems]
    .sort((a, b) => b.value - a.value)
    .map((item) => ({ ...item, area: (item.value / total) * 10_000 }))
  const output: TreemapLayout[] = []
  const rectangle = { x: 0, y: 0, width: 100, height: 100 }

  const worstRatio = (row: AreaItem[], side: number): number => {
    if (!row.length || side <= 0) return Number.POSITIVE_INFINITY
    const sum = row.reduce((value, item) => value + item.area, 0)
    const smallest = Math.min(...row.map((item) => item.area))
    const largest = Math.max(...row.map((item) => item.area))
    if (smallest <= 0 || sum <= 0) return Number.POSITIVE_INFINITY
    return Math.max((side * side * largest) / (sum * sum), (sum * sum) / (side * side * smallest))
  }

  const placeRow = (row: AreaItem[]) => {
    if (!row.length || rectangle.width <= 0 || rectangle.height <= 0) return
    const rowArea = row.reduce((sum, item) => sum + item.area, 0)
    if (rectangle.width >= rectangle.height) {
      const stripWidth = Math.min(rectangle.width, rowArea / rectangle.height)
      let y = rectangle.y
      for (const item of row) {
        const height = stripWidth > 0 ? item.area / stripWidth : 0
        output.push({ item, x: rectangle.x, y, width: stripWidth, height })
        y += height
      }
      rectangle.x += stripWidth
      rectangle.width = Math.max(0, rectangle.width - stripWidth)
    } else {
      const stripHeight = Math.min(rectangle.height, rowArea / rectangle.width)
      let x = rectangle.x
      for (const item of row) {
        const width = stripHeight > 0 ? item.area / stripHeight : 0
        output.push({ item, x, y: rectangle.y, width, height: stripHeight })
        x += width
      }
      rectangle.y += stripHeight
      rectangle.height = Math.max(0, rectangle.height - stripHeight)
    }
  }

  let row: AreaItem[] = []
  while (remaining.length > 0) {
    const next = remaining[0]
    const side = Math.min(rectangle.width, rectangle.height)
    if (row.length === 0 || worstRatio([...row, next], side) <= worstRatio(row, side)) {
      row.push(remaining.shift()!)
    } else {
      placeRow(row)
      row = []
    }
  }
  placeRow(row)
  return output
}

function TwoLineAxisTick({ x = 0, y = 0, payload }: { x?: number; y?: number; payload?: { value?: string | number } }) {
  const label = String(payload?.value ?? '')
  const words = label.split(/\s+/)
  let firstLine = label
  let secondLine = ''
  if (label.length > 14) {
    if (words.length > 1) {
      let bestSplit = 1
      let bestDifference = Number.POSITIVE_INFINITY
      for (let index = 1; index < words.length; index += 1) {
        const left = words.slice(0, index).join(' ')
        const right = words.slice(index).join(' ')
        const difference = Math.abs(left.length - right.length)
        if (difference < bestDifference) { bestDifference = difference; bestSplit = index }
      }
      firstLine = words.slice(0, bestSplit).join(' ')
      secondLine = words.slice(bestSplit).join(' ')
    } else {
      const splitAt = Math.ceil(label.length / 2)
      firstLine = label.slice(0, splitAt)
      secondLine = label.slice(splitAt)
    }
  }
  return <text x={x - 8} y={y} textAnchor="end" fill="#98a5c1" fontSize={11}>
    <tspan x={x - 8} dy={secondLine ? '-0.15em' : '0.35em'}>{firstLine}</tspan>
    {secondLine && <tspan x={x - 8} dy="1.2em">{secondLine}</tspan>}
  </text>
}

function ResourceTile({ rectangle, unit }: { rectangle: TreemapLayout; unit: string }) {
  const tileRef = useRef<HTMLElement | null>(null)
  const [box, setBox] = useState({ width: 0, height: 0 })
  const { item } = rectangle
  const valueText = metricFormat(item.value, unit, item.soldiers)
  const deltaText = formatDelta(item.delta)
  const shareText = formatShare(item.share)

  useEffect(() => {
    const node = tileRef.current
    if (!node) return

    const measure = () => {
      const bounds = node.getBoundingClientRect()
      const width = Math.round(bounds.width)
      const height = Math.round(bounds.height)
      setBox((previous) => previous.width === width && previous.height === height
        ? previous
        : { width, height })
    }

    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  // Les tuiles étroites ne doivent jamais grossir leur texte pour remplir
  // l'espace : la taille est plafonnée, puis les lignes secondaires sont
  // masquées lorsque la hauteur disponible ne permet plus de les afficher.
  const width = box.width || 0
  const height = box.height || 0
  const tiny = width > 0
    ? width < 66 || height < 43
    : rectangle.width < 4.8 || rectangle.height < 5.2
  const compact = !tiny && (width > 0
    ? width < 132 || height < 82
    : rectangle.width < 10 || rectangle.height < 10)
  const padding = width > 0 ? (width < 90 ? 1 : width < 150 ? 2 : 4) : 3
  const availableWidth = Math.max(8, width - padding * 2 - 6)
  const fitFont = (text: string, glyphRatio: number, min: number, max: number) => {
    if (!width) return undefined
    const widthFit = availableWidth / Math.max(1, text.length * glyphRatio)
    return `${Math.max(min, Math.min(max, widthFit))}px`
  }

  const nameMax = tiny ? 8 : compact ? 11 : 17
  const valueMax = tiny ? 7 : compact ? 9.5 : 12.5
  const deltaMax = 11
  // Le nom reste affiché dans toutes les tuiles. Dans les plus petites,
  // on préfère une police compacte avec ellipse plutôt que masquer l'identité.
  const nameFontSize = fitFont(item.label, 0.58, tiny ? 6 : 7, nameMax)
  const valueFontSize = fitFont(valueText, 0.57, 5.2, valueMax)
  const deltaFontSize = fitFont(deltaText, 0.56, 5.2, deltaMax)
  const backgroundColor = performanceColor(item.delta)

  return <article
    ref={tileRef}
    className={`world-resource-tile${compact ? ' world-resource-tile--compact' : ''}${tiny ? ' world-resource-tile--tiny' : ''}`}
    style={{
      left: `${rectangle.x}%`, top: `${rectangle.y}%`,
      width: `${rectangle.width}%`, height: `${rectangle.height}%`,
      padding: `${padding}px`,
      gap: tiny ? 0 : compact ? 1 : 3,
      backgroundColor,
      backgroundImage: 'none',
    }}
    title={`${item.label}\n${valueText}\n${shareText}\nÉvolution : ${deltaText}`}
  >
    <span className="world-tile-name" style={nameFontSize ? { fontSize: nameFontSize } : undefined}>{item.label}</span>
    {!tiny && <span className="world-tile-value" style={valueFontSize ? { fontSize: valueFontSize } : undefined}>{valueText}</span>}
    {!compact && !tiny && <span className="world-tile-delta" style={deltaFontSize ? { fontSize: deltaFontSize } : undefined}>{deltaText}</span>}
  </article>
}
function RankingTable({ title, rows, unit }: { title: string; rows: WorldRankingRow[]; unit: string }) {
  const [page, setPage] = useState(1)
  const pageCount = Math.max(1, Math.ceil(rows.length / RANKING_PAGE_SIZE))
  const safePage = Math.min(page, pageCount)
  const visibleRows = rows.slice((safePage - 1) * RANKING_PAGE_SIZE, safePage * RANKING_PAGE_SIZE)

  useEffect(() => setPage(1), [rows])

  return <section className="panel world-ranking-card">
    <div className="panel-header"><div><h3>{title}</h3><p>Classement des alliances et de chaque pays membre · {unit}</p></div></div>
    {rows.length ? <>
      <div className="table-container"><table className={`player-table world-ranking-table${unit === 'Mt - Soldats' ? ' world-ranking-table--military' : ''}`}><colgroup><col className="world-ranking-col-rank" /><col className="world-ranking-col-kind" /><col className="world-ranking-col-name" /><col className="world-ranking-col-members" /><col className="world-ranking-col-value" /></colgroup><thead><tr><th>Rang</th><th>Type</th><th>Alliance / pays</th><th>Membres</th><th>Valeur</th></tr></thead><tbody>
        {visibleRows.map((row, index) => <tr key={row.id} className={row.kind === 'alliance' ? 'world-ranking-row--alliance' : 'world-ranking-row--country'} style={{ borderLeft: `3px solid ${allianceColor(row.allianceId)}`, backgroundColor: row.kind === 'alliance' ? `${allianceColor(row.allianceId)}18` : undefined }}>
          <td>{(safePage - 1) * RANKING_PAGE_SIZE + index + 1}</td>
          <td><span className={`world-ranking-kind world-ranking-kind--${row.kind}`} style={{ borderColor: `${allianceColor(row.allianceId)}b0`, backgroundColor: `${allianceColor(row.allianceId)}28`, color: '#f2f5fb' }}>{row.kind === 'alliance' ? 'Alliance' : 'Pays'}</span></td>
          <td><span className="world-ranking-name" title={row.name}><i className="world-alliance-swatch" style={{ backgroundColor: allianceColor(row.allianceId) }} /><span>{row.name}</span>{row.kind === 'country' && <HappinessFlag happiness={row.playerHappiness} enabled={row.happinessTriggerEnabled} threshold={row.happinessTriggerThreshold} />}</span></td>
          <td>{row.kind === 'alliance' ? formatNumber(row.members) : '—'}</td>
          <td>{unit === 'Mt - Soldats'
            ? `${formatFixedNumber(row.value, 1)} Mt - ${formatFixedNumber(row.soldiers / 1_000_000, 1)}M Soldats`
            : `${formatNumber(row.value, { maximumFractionDigits: 1 })} ${unit}`}</td>
        </tr>)}
      </tbody></table></div>
      <Pagination page={safePage} pageSize={RANKING_PAGE_SIZE} totalItems={rows.length} onPageChange={setPage} />
    </> : <p className="history-empty">Aucune donnée disponible.</p>}
  </section>
}

export default function WorldPage({ scenarioId, turn }: { scenarioId: string; turn: number }) {
  const [world, setWorld] = useState<WorldData | null>(null)
  const [gems, setGems] = useState<GlobalGemStatsPoint[]>([])
  const [metric, setMetric] = useState<WorldMetric>('economic')
  const [allianceMode, setAllianceMode] = useState(false)
  const [allianceFilter, setAllianceFilter] = useState('all')
  const [countryFilter, setCountryFilter] = useState('all')
  const [warsPage, setWarsPage] = useState(1)
  const [gainsPage, setGainsPage] = useState(1)
  const [lossesPage, setLossesPage] = useState(1)
  const [allianceTrackingPage, setAllianceTrackingPage] = useState(1)
  const [allianceTrackingSearch, setAllianceTrackingSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    Promise.all([getWorldAnalytics(scenarioId, turn, controller.signal), getAnathasGlobalGemStatsHistory(controller.signal)])
      .then(([worldData, gemData]) => {
        if (controller.signal.aborted) return
        setWorld(worldData)
        setGems(gemData.stats)
      })
      .catch((err: unknown) => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Erreur lors du chargement du monde.') })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [scenarioId, turn])

  useEffect(() => { setWarsPage(1); setGainsPage(1); setLossesPage(1); setAllianceTrackingPage(1) }, [allianceFilter, countryFilter, turn, allianceTrackingSearch])

  const selectedOption = resourceOptions.find((item) => item.key === metric) ?? resourceOptions[0]
  const tiles = useMemo<AggregateTile[]>(() => {
    if (!world) return []
    const aggregated = aggregateCountries(world.countries, allianceMode, metric)
    const total = aggregated.reduce((sum, item) => sum + Math.max(0, item.value), 0)
    return aggregated
      .sort((a, b) => b.value - a.value)
      .map((item) => ({
        ...item,
        share: total > 0 ? (Math.max(0, item.value) / total) * 100 : 0,
        delta: item.previous === null || item.previous === 0
          ? null
          : ((item.value - item.previous) / Math.abs(item.previous)) * 100,
      }))
  }, [world, allianceMode, metric])
  const treemapTiles = useMemo(() => squarify(tiles), [tiles])

  const gainRows = useMemo(() => world ? filterTerritoryChanges(world.gains, allianceFilter, countryFilter) : [], [world, allianceFilter, countryFilter])
  const lossRows = useMemo(() => world ? filterTerritoryChanges(world.losses, allianceFilter, countryFilter) : [], [world, allianceFilter, countryFilter])
  const movementRows = useMemo(() => (world?.movements ?? []).filter((movement) => {
    const allianceMatches = allianceFilter === 'all'
      || (allianceFilter === 'independent'
        ? !movement.fromAllianceId && !movement.toAllianceId
        : movement.fromAllianceId === allianceFilter || movement.toAllianceId === allianceFilter)
    const countryMatches = countryFilter === 'all'
      || (!isSystemMovementId(movement.fromId) && movement.fromId === countryFilter)
      || (!isSystemMovementId(movement.toId) && movement.toId === countryFilter)
    return allianceMatches && countryMatches
  }), [world, allianceFilter, countryFilter])
  const warPageCount = Math.max(1, Math.ceil(movementRows.length / WAR_PAGE_SIZE))
  const currentWarsPage = Math.min(warsPage, warPageCount)
  const visibleMovements = movementRows.slice((currentWarsPage - 1) * WAR_PAGE_SIZE, currentWarsPage * WAR_PAGE_SIZE)
  const allianceTrackingRows = useMemo(() => {
    const search = allianceTrackingSearch.trim().toLocaleLowerCase('fr-FR')
    return (world?.allianceTracking ?? []).filter((event) => !search
      || event.playerName?.toLocaleLowerCase('fr-FR').includes(search)
      || event.allianceName.toLocaleLowerCase('fr-FR').includes(search)
      || event.fromAllianceName.toLocaleLowerCase('fr-FR').includes(search)
      || event.toAllianceName.toLocaleLowerCase('fr-FR').includes(search))
  }, [world, allianceTrackingSearch])
  const allianceTrackingPageCount = Math.max(1, Math.ceil(allianceTrackingRows.length / ALLIANCE_TRACKING_PAGE_SIZE))
  const currentAllianceTrackingPage = Math.min(allianceTrackingPage, allianceTrackingPageCount)
  const visibleAllianceTracking = allianceTrackingRows.slice(
    (currentAllianceTrackingPage - 1) * ALLIANCE_TRACKING_PAGE_SIZE,
    currentAllianceTrackingPage * ALLIANCE_TRACKING_PAGE_SIZE,
  )

  const countriesSorted = useMemo(() => {
    const options = new Map<string, { playerId: string; name: string }>()
    for (const country of world?.countries ?? []) options.set(country.playerId, { playerId: country.playerId, name: country.name })
    for (const movement of world?.movements ?? []) {
      if (!isSystemMovementId(movement.fromId) && !options.has(movement.fromId)) {
        options.set(movement.fromId, { playerId: movement.fromId, name: movement.fromName })
      }
      if (!isSystemMovementId(movement.toId) && !options.has(movement.toId)) {
        options.set(movement.toId, { playerId: movement.toId, name: movement.toName })
      }
    }
    return [...options.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base', numeric: true }))
  }, [world])
  const territoryLegend = useMemo(() => {
    const unique = new Map<string, { id: string; name: string; color: string }>()
    for (const row of [...gainRows, ...lossRows]) {
      const id = row.allianceId ?? 'independent'
      const name = row.allianceName
      unique.set(id, { id, name, color: row.color })
    }
    return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr'))
  }, [gainRows, lossRows])
  const gemChartData = gems.map((point) => ({ ...point, turn: Number(point.game_turn) })).filter((point) => point.turn <= (world?.currentTurn ?? turn)).sort((a, b) => a.turn - b.turn)
  const gemCycleTicks = getRegularCycleTicks(gemChartData.map((point) => point.turn))

  if (loading) return <div className="panel"><p className="page-message">Chargement des données mondiales…</p></div>
  if (error) return <div className="notice notice--error">{error}</div>
  if (!world) return null

  const renderTerritoryChart = (title: string, rows: ChartRow[], label: string, page: number, setPage: (next: number) => void) => {
    const pageCount = Math.max(1, Math.ceil(rows.length / TERRITORY_PAGE_SIZE))
    const safePage = Math.min(page, pageCount)
    const visibleRows = rows.slice((safePage - 1) * TERRITORY_PAGE_SIZE, safePage * TERRITORY_PAGE_SIZE)
    const chartHeight = Math.max(320, visibleRows.length * 48 + 76)
    return <article className="history-chart world-territory-chart">
      <h3>{title}</h3>
      {rows.length ? <>
        <ResponsiveContainer width="100%" height={chartHeight}>
          <BarChart data={visibleRows} layout="vertical" margin={{ left: 8, right: 18, top: 8, bottom: 8 }} barCategoryGap="14%">
            <CartesianGrid strokeDasharray="3 3" stroke="#293550" />
            <XAxis type="number" stroke="#98a5c1" />
            <YAxis type="category" dataKey="country" stroke="#98a5c1" width={190} tickMargin={12} interval={0} tick={<TwoLineAxisTick />} />
            <Tooltip contentStyle={{ background: '#141c30', border: '1px solid #34415f' }} formatter={(value, name) => [`${formatNumber(n(value), { maximumFractionDigits: 1 })} km²`, String(name ?? label)]} />
            <Bar dataKey="amount" name={label} barSize={36} radius={[0, 4, 4, 0]}>
              {visibleRows.map((row) => <Cell key={row.countryId} fill={row.color} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
        <Pagination page={safePage} pageSize={TERRITORY_PAGE_SIZE} totalItems={rows.length} onPageChange={setPage} />
      </> : <p className="history-empty">Aucune variation correspondant aux filtres.</p>}
    </article>
  }

  return <div className="page-content world-page">
    <section className="panel world-section">
      <div className="panel-header"><div><p className="eyebrow">HISTORIQUE DES CAPTURES</p><h2>Mouvements de territoire</h2><p>{world.currentTurn === null
        ? 'Les guerres terminées de la chronologie sont prises en compte même sans capture mondiale archivée.'
        : `Évolutions relevées entre chaque capture jusqu'au tour ${formatNumber(turn)}. Les correspondances exactes simples sont recherchées avant les échanges composés ; les rapprochements approximatifs sont signalés comme supposés. Les sources disponibles sont indiquées pour chaque mouvement. Les créations/suppressions de pays ne sont pas comptées comme des mouvements.`}</p></div></div>
      {world.currentTurn !== turn && <p className="field-note">{world.currentTurn === null
        ? `Aucune capture mondiale complète n'est disponible au tour ${formatNumber(turn)} ; les échanges connus restent consultables depuis la chronologie.`
        : `Le tour ${formatNumber(turn)} n'a pas encore de capture mondiale complète ; les classements et données de pays s'arrêtent au tour ${formatNumber(world.currentTurn)}, tandis que les guerres terminées proviennent de la chronologie jusqu'au tour demandé.`}</p>}
      <div className="world-filter-row world-filter-row--movement">
        <label>Filtrer par alliance<select value={allianceFilter} onChange={(event) => setAllianceFilter(event.target.value)}>
          <option value="all">Toutes les alliances</option>
          {world.alliances.map((alliance) => <option key={alliance.id} value={alliance.id}>{alliance.allianceName}</option>)}
        </select></label>
        <label>Filtrer par pays<select value={countryFilter} onChange={(event) => setCountryFilter(event.target.value)}>
          <option value="all">Tous les pays</option>
          {countriesSorted.map((country) => <option key={country.playerId} value={country.playerId}>{country.name}</option>)}
        </select></label>
      </div>
      <div className="world-chart-grid">
        {renderTerritoryChart('Territoires gagnés', gainRows, 'Territoire gagné', gainsPage, setGainsPage)}
        {renderTerritoryChart('Territoires perdus', lossRows, 'Territoire perdu', lossesPage, setLossesPage)}
      </div>
      {territoryLegend.length > 0 && <div className="world-alliance-legend" aria-label="Légende des couleurs par alliance">
        {territoryLegend.map((item) => <span key={item.id}><i style={{ backgroundColor: item.color }} />{item.name}</span>)}
      </div>}

      <div className="world-war-history">
        <div className="world-war-history__heading"><h3>Échanges de territoire</h3><span>Chronologie officielle, rapprochements entre captures et écarts non attribués · Plus récents en premier · 5 par page</span></div>
        {!world.warHistoryAvailable && <p className="field-note">La chronologie officielle est momentanément inaccessible{world.warHistoryStale ? ' : dernier historique disponible affiché.' : ' ; la liste sera disponible au prochain chargement.'}</p>}
        {visibleMovements.length ? <div className="table-container"><table className="player-table world-war-table"><thead><tr><th>Cycle / heure</th><th>Origine</th><th>Destination</th><th>Territoire</th><th>Alliance d'origine</th><th>Alliance de destination</th><th>Source</th></tr></thead><tbody>
          {visibleMovements.map((movement, index) => <tr key={`${movement.turn}-${movement.fromId}-${movement.toId}-${movement.outcome}-${index}`}>
            <td>{formatMovementCycleTime(movement)}</td>
            <td>{movement.outcome === 'peace'
              ? '—'
              : <span className="world-ranking-name"><i className="world-alliance-swatch" style={{ backgroundColor: allianceColor(movement.fromAllianceId) }} />{movement.fromId === 'system:snapshot-unattributed' ? 'Origine non identifiée' : movement.fromName}</span>}</td>
            <td>{movement.outcome === 'peace'
              ? <span className="world-peace-result" title={`Traité entre ${movement.fromName} et ${movement.toName}`}>Paix négociée <small>{movement.fromName} / {movement.toName}</small></span>
              : <span className="world-ranking-name"><i className="world-alliance-swatch" style={{ backgroundColor: allianceColor(movement.toAllianceId) }} />{movement.toId === 'system:snapshot-unattributed' ? 'Destination non identifiée' : movement.toName}</span>}</td>
            <td>{movement.outcome !== 'peace' && movement.amount > 0 ? `${formatNumber(movement.amount, { maximumFractionDigits: 1 })} km²` : '—'}</td>
            <td>{movement.fromAllianceId ? movement.fromAllianceName : '—'}</td>
            <td>{movement.toAllianceId ? movement.toAllianceName : '—'}</td>
            <td><span className={`world-war-source world-war-source--${movement.source}`}>{movement.source === 'official' ? 'Chronologie officielle' : movement.source === 'inferred' ? 'Rapprochement entre captures' : 'Snapshots Anathas'}</span>
              {movement.classification && <small className="world-movement-classification">{movement.classification === 'chronology_validated'
                ? (movement.outcome === 'peace' ? 'Paix confirmée' : 'Guerre confirmée')
                : movement.classification === 'certain_pending'
                  ? 'Certain · en attente de validation'
                  : movement.classification === 'assumed'
                    ? 'Montant supposé'
                    : 'Écart non rapproché'}</small>}
            </td>
          </tr>)}
        </tbody></table></div> : <p className="history-empty">Aucun échange de territoire ne correspond aux filtres.</p>}
        <Pagination page={currentWarsPage} pageSize={WAR_PAGE_SIZE} totalItems={movementRows.length} onPageChange={setWarsPage} />
      </div>
    </section>


    <section className="panel world-section">
      <div className="panel-header"><div><p className="eyebrow">HISTORIQUE DES ALLIANCES</p><h2>Suivis d'alliance</h2><p>Départs, arrivées, changements d'alliance et créations reconstitués à partir des snapshots Anathas successifs.</p></div></div>
      <p className="field-note">Le suivi commence à la première capture disponible : les appartenances déjà en place à cette date servent de référence et les événements antérieurs ne peuvent pas être reconstitués. Une capture partielle ne suffit pas, à elle seule, à conclure au départ d'un joueur.</p>
      <div className="world-filter-row">
        <label>Rechercher un joueur ou une alliance<input className="world-alliance-search" type="search" value={allianceTrackingSearch} onChange={(event) => setAllianceTrackingSearch(event.target.value)} placeholder="Nom du joueur ou de l'alliance" /></label>
      </div>
      {visibleAllianceTracking.length ? <>
        <div className="table-container"><table className="player-table world-war-table world-alliance-tracking-table"><thead><tr><th>Cycle / heure</th><th>Événement</th><th>Joueur</th><th>Alliance</th><th>Parcours</th><th>Source</th></tr></thead><tbody>
          {visibleAllianceTracking.map((event) => <tr key={event.id}>
            <td>{formatAllianceEventTime(event)}</td>
            <td><span className={`world-alliance-event world-alliance-event--${event.kind}`}>{event.kind === 'creation' ? 'Création' : event.kind === 'departure' ? 'Départ' : 'Arrivée'}</span></td>
            <td>{event.playerName ?? '—'}</td>
            <td>{event.allianceName}</td>
            <td>{event.kind === 'creation' ? 'Nouvelle alliance' : <span className="world-alliance-path"><span>{event.fromAllianceName}</span><span aria-hidden="true">→</span><strong>{event.toAllianceName}</strong></span>}</td>
            <td><span className="world-war-source world-war-source--snapshot">Snapshots Anathas</span></td>
          </tr>)}
        </tbody></table></div>
        <Pagination page={currentAllianceTrackingPage} pageSize={ALLIANCE_TRACKING_PAGE_SIZE} totalItems={allianceTrackingRows.length} onPageChange={setAllianceTrackingPage} />
      </> : <p className="history-empty">{allianceTrackingSearch.trim() ? 'Aucun événement ne correspond à la recherche.' : 'Aucun changement d’alliance n’a été observé depuis le début des captures.'}</p>}
    </section>

    <section className="panel world-section world-section--resource-distribution">
      <div className="panel-header"><div><p className="eyebrow">POIDS ÉCONOMIQUE ET STRATÉGIQUE</p><h2>Répartition des ressources stratégiques</h2><p>Surface strictement proportionnelle aux valeurs ; couleur selon l'évolution au cycle précédent.</p></div></div>
      <div className="world-controls">
        <label>Ressource<select value={metric} onChange={(event) => setMetric(event.target.value as WorldMetric)}>{resourceOptions.map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}</select></label>
        <label className="world-toggle"><input type="checkbox" checked={allianceMode} onChange={(event) => setAllianceMode(event.target.checked)} /> Alliance (fusionner les pays)</label>
      </div>
      {treemapTiles.length ? <div className="world-treemap" role="img" aria-label={`Répartition de ${selectedOption.label}, surfaces proportionnelles aux valeurs`}>
        {treemapTiles.map((rectangle) => <ResourceTile key={rectangle.item.key} rectangle={rectangle} unit={selectedOption.unit} />)}
      </div> : <p className="history-empty">Aucune valeur positive à répartir pour cette ressource.</p>}
      <div className="world-treemap-legend"><span><i className="world-treemap-legend__scale" /> En baisse ← Évolution en % → En hausse</span><span>La surface représente la part de la ressource ; la couleur représente son évolution.</span></div>
    </section>

    <section className="world-rankings-grid">
      {world.allianceRankings.map((ranking) => <RankingTable key={ranking.key} title={ranking.label} rows={ranking.rows} unit={ranking.unit} />)}
    </section>

    <section className="panel world-section">
      <div className="panel-header"><div><p className="eyebrow">MARCHÉ DES PIERRES PRÉCIEUSES</p><h2>Évolution des pierres précieuses en circulation</h2><p>Quantités mondiales issues des statistiques Anathas, par cycle.</p></div></div>
      {gemChartData.length ? <ResponsiveContainer width="100%" height={360}><LineChart data={gemChartData} margin={{ top: 10, right: 42, bottom: 10, left: 10 }}><CartesianGrid strokeDasharray="3 3" stroke="#293550" /><XAxis dataKey="turn" type="number" domain={['dataMin', 'dataMax']} ticks={gemCycleTicks} allowDecimals={false} interval={0} padding={{ left: 8, right: 18 }} stroke="#98a5c1" tickFormatter={(value) => `C${formatNumber(value)}`} /><YAxis stroke="#98a5c1" tickFormatter={(value) => formatNumber(Number(value), { maximumFractionDigits: 0 })} /><Tooltip contentStyle={{ background: '#141c30', border: '1px solid #34415f' }} labelFormatter={(value) => `Cycle ${value}`} formatter={(value, name) => [formatNumber(n(value), { maximumFractionDigits: 0 }), name]} /><Legend />{gemSeries.map((series) => <Line key={series.key} type="monotone" dataKey={series.key} name={series.label} stroke={series.color} strokeWidth={2.5} dot={false} activeDot={{ r: 4, strokeWidth: 0 }} connectNulls />)}</LineChart></ResponsiveContainer> : <p className="history-empty">Aucune série de pierres précieuses n'a encore été archivée. Elle commencera à se remplir au prochain cycle Anathas capturé.</p>}
    </section>
  </div>
}
