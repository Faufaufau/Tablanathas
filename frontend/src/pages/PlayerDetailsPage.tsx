import { lazy, Suspense, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Save, UserRound, SlidersHorizontal, RotateCcw } from 'lucide-react'
import { getPlayerDetails, savePlayerSettings, savePlayerCountryNote, type PersonalSettings, type PlayerDetailResponse, type UserScenario } from '../api/config'
import { getPlayerHistory, retryPlayerHistory } from '../api/dashboard'
import type { PlayerDirectoryEntry } from '../types/dashboard'
import type { PlayerHistoryPoint } from '../types/history'
import HappinessFlag from '../components/HappinessFlag'
import { formatFixedNumber, formatNumber } from '../utils/numberFormat'

const PlayerHistoryCharts = lazy(() => import('../components/PlayerHistoryCharts'))

function value(input: unknown, suffix = ''): string {
  if (input === null || input === undefined || input === '') return '—'
  const source = String(input)
  const num = Number(source)
  if (source.trim() !== '' && Number.isFinite(num)) return `${formatNumber(num, { maximumFractionDigits: 3 })}${suffix}`
  return `${source}${suffix}`
}
function exact(input: unknown): string {
  if (input === null || input === undefined || input === '') return '—'
  const source = String(input)
  return formatNumber(source)
}
const WONDER_CATEGORY_LABELS: Record<string, string> = {
  x: 'Scientifique',
  c: 'Écologique',
  e: 'Économique',
  h: 'Humaniste',
  g: 'Guerrière',
  d: 'Diplomatique',
}

function wonderDisplayName(input: unknown): string {
  if (input === null || input === undefined || input === '') return '—'
  const code = String(input).trim().toLowerCase()
  const match = code.match(/^([xcehgd])([+*#])?$/)
  if (!match) return String(input)

  const [, categoryCode, suffix = ''] = match
  const category = WONDER_CATEGORY_LABELS[categoryCode]
  const type = suffix === '#' ? 'Ultime Merveille' : suffix === '*' ? 'Grande Merveille' : suffix === '+' ? 'Merveille' : 'Monument'
  return `${type} ${category}`
}

function isUltimateWonder(input: unknown, category: string): boolean {
  return String(input ?? '').trim().toLowerCase() === `${category}#`
}

const MILITARY_STATUS_LABELS: Record<string, string> = {
  none: 'Aucun',
  newbie: 'Débutant',
  inexperienced: 'Inexpérimenté',
  experienced: 'Expérimenté',
}

function militaryStatusLabel(input: unknown): string {
  if (input === null || input === undefined || input === '') return '—'
  const raw = String(input).trim()
  const key = raw.toLowerCase().replace(/[\s-]+/g, '_')
  return MILITARY_STATUS_LABELS[key] ?? raw
}

function scoreDisplay(input: unknown): ReactNode {
  if (input === null || input === undefined || input === '') return '—'
  const score = Number(input)
  if (!Number.isFinite(score)) return String(input)

  const completeScore = exact(input)
  let divisions = 0
  let divisor = 1

  // Chaque cristal représente une division supplémentaire par 1 000.
  // On tient compte de l'arrondi pour garantir un résultat sur trois chiffres maximum.
  while (Math.round(Math.abs(score) / divisor) >= 1_000) {
    divisor *= 1_000
    divisions += 1
  }

  const shortenedScore = Math.round(score / divisor)
  return (
    <span
      className="score-display"
      title={`Score complet : ${completeScore}`}
      aria-label={`Score complet : ${completeScore}`}
    >
      <span>{formatNumber(shortenedScore)}</span>
      <span aria-hidden="true">×</span>
      <img
        src={`/cristal_${divisions}.svg`}
        alt=""
        aria-hidden="true"
        onError={(event) => {
          event.currentTarget.hidden = true
          const fallback = event.currentTarget.nextElementSibling
          if (fallback instanceof HTMLElement) fallback.hidden = false
        }}
      />
      <span className="score-display__fallback" hidden aria-hidden="true">💎</span>
    </span>
  )
}

function roundedWonderSize(input: unknown): ReactNode {
  if (input === null || input === undefined || input === '') return '—'
  const number = Number(input)
  if (!Number.isFinite(number)) return String(input)
  return (
    <span title={`Valeur exacte : ${exact(input)}`}>
      {formatNumber(Math.round(number))}
    </span>
  )
}

function humanizeDescriptionKey(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\p{L}/u, (letter) => letter.toLocaleUpperCase('fr-FR'))
}

function renderDescriptionValue(input: unknown, keyPrefix = 'description'): ReactNode {
  if (input === null || input === undefined) return <span className="description-empty">—</span>
  if (typeof input === 'boolean') return input ? 'Oui' : 'Non'
  if (typeof input === 'number') return formatNumber(input)
  if (Array.isArray(input)) {
    if (input.length === 0) return <span className="description-empty">Aucun élément</span>
    return <ul className="raw-description-list">{input.map((item, index) => <li key={`${keyPrefix}-${index}`}>{renderDescriptionValue(item, `${keyPrefix}-${index}`)}</li>)}</ul>
  }
  if (typeof input === 'object') {
    const entries = Object.entries(input as Record<string, unknown>)
    if (entries.length === 0) return <span className="description-empty">Aucune information</span>
    return <dl className="raw-description-fields">{entries.map(([key, nestedValue]) => (
      <div className="raw-description-field" key={`${keyPrefix}-${key}`}>
        <dt>{humanizeDescriptionKey(key)}</dt>
        <dd>{renderDescriptionValue(nestedValue, `${keyPrefix}-${key}`)}</dd>
      </div>
    ))}</dl>
  }
  if (typeof input === 'string') {
    if (/<\/?[a-z][\s\S]*>/i.test(input)) return renderDescriptionHtml(input)
    const lines = input.split(/\r?\n/).filter((line) => line.length > 0)
    if (lines.length > 1) return <div className="raw-description-text">{lines.map((line, index) => <p key={`${keyPrefix}-${index}`}>{line}</p>)}</div>
    return input || '—'
  }
  return String(input)
}

function safeDescriptionColor(input: string | null): string | undefined {
  const value = input?.trim() ?? ''
  if (!value) return undefined
  return /^(#[0-9a-f]{3,8}|[a-z]{3,24}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\))$/i.test(value)
    ? value
    : undefined
}

function descriptionElementStyle(element: HTMLElement): CSSProperties | undefined {
  const style: CSSProperties = {}
  const source = element.getAttribute('style') ?? ''
  const declarations = new Map<string, string>()
  for (const declaration of source.split(';')) {
    const separator = declaration.indexOf(':')
    if (separator <= 0) continue
    declarations.set(declaration.slice(0, separator).trim().toLowerCase(), declaration.slice(separator + 1).trim())
  }

  const color = safeDescriptionColor(element.getAttribute('color') ?? declarations.get('color') ?? null)
  const backgroundColor = safeDescriptionColor(declarations.get('background-color') ?? null)
  if (color) style.color = color
  if (backgroundColor) style.backgroundColor = backgroundColor

  const textAlign = declarations.get('text-align')
  if (textAlign && ['left', 'center', 'right', 'justify'].includes(textAlign.toLowerCase())) {
    style.textAlign = textAlign.toLowerCase() as CSSProperties['textAlign']
  }
  const fontSize = declarations.get('font-size')
  if (fontSize && /^(?:\d{1,2}(?:\.\d+)?)(?:px|pt|em|rem|%)$/i.test(fontSize)) style.fontSize = fontSize
  const fontWeight = declarations.get('font-weight')
  if (fontWeight && (/^(?:normal|bold)$/i.test(fontWeight) || /^[1-9]00$/.test(fontWeight))) style.fontWeight = fontWeight as CSSProperties['fontWeight']
  const fontStyle = declarations.get('font-style')
  if (fontStyle && /^(?:normal|italic|oblique)$/i.test(fontStyle)) style.fontStyle = fontStyle as CSSProperties['fontStyle']
  const textDecoration = declarations.get('text-decoration')
  if (textDecoration && /^(?:none|underline|line-through|overline)$/i.test(textDecoration)) style.textDecoration = textDecoration as CSSProperties['textDecoration']

  const classes = element.classList
  if (classes.contains('ql-align-center')) style.textAlign = 'center'
  else if (classes.contains('ql-align-right')) style.textAlign = 'right'
  else if (classes.contains('ql-align-justify')) style.textAlign = 'justify'
  else if (classes.contains('ql-align-left')) style.textAlign = 'left'

  if (classes.contains('ql-size-small')) style.fontSize ??= '0.78em'
  else if (classes.contains('ql-size-large')) style.fontSize ??= '1.35em'
  else if (classes.contains('ql-size-huge')) style.fontSize ??= '1.8em'

  if (classes.contains('ql-font-serif')) style.fontFamily = 'Georgia, "Times New Roman", serif'
  else if (classes.contains('ql-font-monospace')) style.fontFamily = 'ui-monospace, "Courier New", monospace'
  else if (classes.contains('ql-font-sans-serif')) style.fontFamily = 'Arial, sans-serif'

  const indent = [...classes].map((name) => name.match(/^ql-indent-([1-8])$/)).find(Boolean)
  if (indent?.[1]) style.marginLeft = `${Number(indent[1]) * 1.5}rem`

  if (element.tagName.toLowerCase() === 'font') {
    const sizes: Record<string, string> = { '1': '0.78em', '2': '0.88em', '3': '0.96em', '4': '1em', '5': '1.2em', '6': '1.45em', '7': '1.8em' }
    const legacySize = element.getAttribute('size')
    if (legacySize && sizes[legacySize]) style.fontSize ??= sizes[legacySize]
  }

  return Object.keys(style).length ? style : undefined
}

function renderDescriptionHtmlNode(node: Node, key: string): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  if (node.nodeType !== Node.ELEMENT_NODE) return null

  const element = node as HTMLElement
  const tag = element.tagName.toLowerCase()
  const style = descriptionElementStyle(element)
  const children = Array.from(element.childNodes).map((child, index) => renderDescriptionHtmlNode(child, `${key}-${index}`))

  switch (tag) {
    case 'br': return <br key={key} />
    case 'hr': return <hr key={key} />
    case 'b': case 'strong': return <strong key={key} style={style}>{children}</strong>
    case 'i': case 'em': return <em key={key} style={style}>{children}</em>
    case 'u': return <u key={key} style={style}>{children}</u>
    case 's': case 'strike': case 'del': return <s key={key} style={style}>{children}</s>
    case 'p': return <p key={key} style={style}>{children}</p>
    case 'div': return <div key={key} style={style}>{children}</div>
    case 'center': return <div key={key} style={{ ...style, textAlign: 'center' }}>{children}</div>
    case 'span': case 'font': return <span key={key} style={style}>{children}</span>
    case 'small': return <small key={key} style={style}>{children}</small>
    case 'big': return <span key={key} className="raw-description-big" style={style}>{children}</span>
    case 'sup': return <sup key={key} style={style}>{children}</sup>
    case 'sub': return <sub key={key} style={style}>{children}</sub>
    case 'ul': return <ul key={key} style={style}>{children}</ul>
    case 'ol': return <ol key={key} style={style}>{children}</ol>
    case 'li': return <li key={key} style={style}>{children}</li>
    case 'h1': return <h3 key={key} style={style}>{children}</h3>
    case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return <h4 key={key} style={style}>{children}</h4>
    case 'blockquote': return <blockquote key={key} style={style}>{children}</blockquote>
    case 'code': return <code key={key} style={style}>{children}</code>
    case 'pre': return <pre key={key} style={style}>{children}</pre>
    case 'table': return <table key={key} style={style}>{children}</table>
    case 'thead': return <thead key={key}>{children}</thead>
    case 'tbody': return <tbody key={key}>{children}</tbody>
    case 'tr': return <tr key={key}>{children}</tr>
    case 'td': return <td key={key} style={style}>{children}</td>
    case 'th': return <th key={key} style={style}>{children}</th>
    case 'img': {
      const source = element.getAttribute('src') ?? ''
      try {
        const parsed = new URL(source, window.location.origin)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          const widthAttribute = element.getAttribute('width')?.trim() ?? ''
          const pixelWidth = widthAttribute.match(/^([1-9]\d{0,3})(?:px)?$/i)
          const percentWidth = widthAttribute.match(/^([1-9]?\d|100)%$/)
          const width = pixelWidth ? `${pixelWidth[1]}px` : percentWidth ? `${percentWidth[1]}%` : undefined
          return <img key={key} src={parsed.href} alt={element.getAttribute('alt') ?? ''} title={element.getAttribute('title') ?? undefined} loading="lazy" referrerPolicy="no-referrer" style={{ display: 'block', maxWidth: '100%', height: 'auto', margin: '.5rem auto', ...(width ? { width } : {}) }} />
        }
      } catch {
        // Les images sans URL HTTP(S) valide sont ignorées.
      }
      return null
    }
    case 'script': case 'style': case 'iframe': case 'object': case 'embed': return null
    case 'a': {
      const href = element.getAttribute('href') ?? ''
      try {
        const parsed = new URL(href, window.location.origin)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          return <a key={key} href={parsed.href} target="_blank" rel="noopener noreferrer" style={style}>{children}</a>
        }
      } catch {
        // Un lien invalide ou un protocole non web est rendu comme du texte.
      }
      return <>{children}</>
    }
    // Les balises non autorisées (script, iframe, object, styles, etc.) sont
    // supprimées, mais leur texte utile reste visible.
    default: return <>{children}</>
  }
}

function renderDescriptionHtml(input: string): ReactNode {
  const parsed = new DOMParser().parseFromString(input, 'text/html')
  return Array.from(parsed.body.childNodes).map((node, index) => renderDescriptionHtmlNode(node, `html-${index}`))
}

function readableDescription(input: unknown): ReactNode {
  if (typeof input === 'string') {
    try {
      const parsed: unknown = JSON.parse(input)
      if (parsed !== null && typeof parsed === 'object') return renderDescriptionValue(parsed)
    } catch {
      // La description n'est pas du JSON : on vérifie ensuite si elle contient du HTML.
    }
    if (/<\/?[a-z][\s\S]*>/i.test(input)) return renderDescriptionHtml(input)
    return renderDescriptionValue(input)
  }
  return renderDescriptionValue(input)
}
function registeredDate(input: unknown): string {
  if (input === null || input === undefined || input === '') return '—'
  const seconds = Number(input)
  if (!Number.isFinite(seconds)) return String(input)
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeZone: 'Europe/Paris' }).format(new Date(seconds * 1000))
}
function dayMonthDate(input: unknown): string {
  if (input === null || input === undefined || input === '') return '—'
  const source = String(input).trim()
  let date: Date
  if (/^\d{9,10}(?:\.0+)?$/.test(source)) date = new Date(Number(source) * 1000)
  else if (/^\d{13}(?:\.0+)?$/.test(source)) date = new Date(Number(source))
  else {
    // Une date ISO sans heure est lue comme une date de calendrier, sans conversion de fuseau.
    const isoDate = source.match(/^(\d{4})-(\d{2})-(\d{2})$/)
    date = isoDate ? new Date(Number(isoDate[1]), Number(isoDate[2]) - 1, Number(isoDate[3])) : new Date(source)
  }
  if (Number.isNaN(date.getTime())) return source
  return new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: '2-digit', timeZone: 'Europe/Paris' }).format(date)
}
function educationRatio(input: unknown): string {
  if (input === null || input === undefined || input === '') return '—'
  const ratio = Number(input)
  return Number.isFinite(ratio)
    ? `${formatNumber(ratio * 100, { maximumFractionDigits: 2 })} %`
    : String(input)
}

type Assumptions = {
  population_in_economy_pct: string
  agricultural_zones: string
  habitable_zones: string
  industrial_zones: string
  commercial_zones: string
  tech_sup_cohesion_level: string
  tech_sup_productivity_level: string
  tech_sup_profit_level: string
  industry_pillar_bonus_i_count: string
  industry_pillar_bonus_ii_count: string
  industry_pillar_bonus_iii_count: string
  commerce_pillar_bonus_i_count: string
  commerce_pillar_bonus_ii_count: string
  pillar_bonuses_customized: boolean
  budget_200_enabled: boolean
  dense_residential_zones_enabled: boolean
  social_integration_pact_enabled: boolean
  reduced_holidays_enabled: boolean
  forest_exploitation_enabled: boolean
  industrial_zone_housing_enabled: boolean
}

type ZoneCountKey = 'habitable_zones' | 'agricultural_zones' | 'industrial_zones' | 'commercial_zones'
type ZonePercentageKey = 'habitable_zones_pct' | 'agricultural_zones_pct' | 'industrial_zones_pct' | 'commercial_zones_pct'
const zoneCountKeys: ZoneCountKey[] = ['habitable_zones', 'agricultural_zones', 'industrial_zones', 'commercial_zones']

function availableZoneCount(detail: PlayerDetailResponse): number {
  const regionsValue = detail.snapshot?.habitable_regions ?? detail.player.habitable_regions
  const regions = Number(regionsValue)
  if (regionsValue !== null && regionsValue !== undefined && Number.isFinite(regions) && regions >= 0) {
    return Math.floor(regions / 20_000)
  }
  const storedTotal = Number(detail.player.total_zones)
  return Number.isFinite(storedTotal) && storedTotal >= 0 ? Math.floor(storedTotal) : 0
}

function defaultZonePercentages(settings: PersonalSettings | null | undefined): Record<ZonePercentageKey, number> {
  return {
    agricultural_zones_pct: Number(settings?.default_agricultural_zones_pct ?? 10),
    habitable_zones_pct: Number(settings?.default_habitable_zones_pct ?? 40),
    industrial_zones_pct: Number(settings?.default_industrial_zones_pct ?? 20),
    commercial_zones_pct: Number(settings?.default_commercial_zones_pct ?? 30),
  }
}

function effectiveZonePercentages(
  settings: PersonalSettings | null | undefined,
  playerSettings: PlayerDetailResponse['player_settings'],
): Record<ZonePercentageKey, number> {
  const defaults = defaultZonePercentages(settings)
  return {
    agricultural_zones_pct: Number(playerSettings?.agricultural_zones_pct ?? defaults.agricultural_zones_pct),
    habitable_zones_pct: Number(playerSettings?.habitable_zones_pct ?? defaults.habitable_zones_pct),
    industrial_zones_pct: Number(playerSettings?.industrial_zones_pct ?? defaults.industrial_zones_pct),
    commercial_zones_pct: Number(playerSettings?.commercial_zones_pct ?? defaults.commercial_zones_pct),
  }
}

// Même ordre et mêmes arrondis que les CTE SQL : habitables, agricoles,
// industrielles, puis commerciales. Les zones restantes ne sont pas affectées.
function allocateZonesFromPercentages(total: number, percentages: Record<ZonePercentageKey, unknown>): Record<ZoneCountKey, number> {
  const allocation = {} as Record<ZoneCountKey, number>
  const percentageByCount: Record<ZoneCountKey, ZonePercentageKey> = {
    habitable_zones: 'habitable_zones_pct',
    agricultural_zones: 'agricultural_zones_pct',
    industrial_zones: 'industrial_zones_pct',
    commercial_zones: 'commercial_zones_pct',
  }
  let remaining = Math.max(0, Math.floor(total))
  for (const key of zoneCountKeys) {
    const raw = Number(String(percentages[percentageByCount[key]] ?? 0).replace(',', '.'))
    const percentage = Number.isFinite(raw) ? Math.max(0, raw) : 0
    const requested = Math.max(0, Math.round(Math.max(0, total) * percentage / 100))
    allocation[key] = Math.min(remaining, requested)
    remaining -= allocation[key]
  }
  return allocation
}

function fitPillarBonusCounts(
  capacity: number | null,
  requested: Array<{ key: PillarBonusKey; cost: number; count: unknown }>,
): Record<PillarBonusKey, number> {
  const result = {} as Record<PillarBonusKey, number>
  let remaining = capacity === null ? 0 : Math.max(0, Math.floor(capacity))
  for (const bonus of [...requested].sort((a, b) => a.cost - b.cost)) {
    const wanted = Number.isFinite(Number(bonus.count)) && Number(bonus.count) > 0 ? 1 : 0
    const selected = wanted && remaining >= bonus.cost ? 1 : 0
    result[bonus.key] = selected
    remaining -= selected * bonus.cost
  }
  return result
}

function assumptionsFromDetail(detail: PlayerDetailResponse): Assumptions {
  const percentages = effectiveZonePercentages(detail.settings, detail.player_settings)
  const allocation = allocateZonesFromPercentages(availableZoneCount(detail), percentages)
  const saved = detail.player_settings
  const pillarBonusesCustomized = Boolean(saved?.pillar_bonuses_customized ?? false)
  const defaultIndustryPillars = fitPillarBonusCounts(
    educationPillarCapacity(detail, 'secondary'),
    industryPillarBonuses.map((bonus) => ({ key: bonus.key, cost: bonus.cost, count: detail.settings?.[`default_${bonus.key}` as keyof PersonalSettings] ?? 0 })),
  )
  const defaultCommercePillars = fitPillarBonusCounts(
    educationPillarCapacity(detail, 'higher'),
    commercePillarBonuses.map((bonus) => ({ key: bonus.key, cost: bonus.cost, count: detail.settings?.[`default_${bonus.key}` as keyof PersonalSettings] ?? 0 })),
  )
  return {
    population_in_economy_pct: String(saved?.population_in_economy_pct ?? detail.settings?.population_in_economy_pct ?? 80),
    agricultural_zones: String(allocation.agricultural_zones),
    habitable_zones: String(allocation.habitable_zones),
    industrial_zones: String(allocation.industrial_zones),
    commercial_zones: String(allocation.commercial_zones),
    tech_sup_cohesion_level: String(saved?.tech_sup_cohesion_level ?? 0),
    tech_sup_productivity_level: String(saved?.tech_sup_productivity_level ?? 0),
    tech_sup_profit_level: String(saved?.tech_sup_profit_level ?? 0),
    industry_pillar_bonus_i_count: String(pillarBonusesCustomized ? (Number(saved?.industry_pillar_bonus_i_count) > 0 ? 1 : 0) : defaultIndustryPillars.industry_pillar_bonus_i_count ?? 0),
    industry_pillar_bonus_ii_count: String(pillarBonusesCustomized ? (Number(saved?.industry_pillar_bonus_ii_count) > 0 ? 1 : 0) : defaultIndustryPillars.industry_pillar_bonus_ii_count ?? 0),
    industry_pillar_bonus_iii_count: String(pillarBonusesCustomized ? (Number(saved?.industry_pillar_bonus_iii_count) > 0 ? 1 : 0) : defaultIndustryPillars.industry_pillar_bonus_iii_count ?? 0),
    commerce_pillar_bonus_i_count: String(pillarBonusesCustomized ? (Number(saved?.commerce_pillar_bonus_i_count) > 0 ? 1 : 0) : defaultCommercePillars.commerce_pillar_bonus_i_count ?? 0),
    commerce_pillar_bonus_ii_count: String(pillarBonusesCustomized ? (Number(saved?.commerce_pillar_bonus_ii_count) > 0 ? 1 : 0) : defaultCommercePillars.commerce_pillar_bonus_ii_count ?? 0),
    pillar_bonuses_customized: pillarBonusesCustomized,
    budget_200_enabled: Boolean(saved?.budget_200_enabled ?? detail.settings?.default_budget_200_enabled ?? false),
    dense_residential_zones_enabled: Boolean(saved?.dense_residential_zones_enabled ?? detail.settings?.default_dense_residential_zones_enabled ?? true),
    social_integration_pact_enabled: Boolean(saved?.social_integration_pact_enabled ?? detail.settings?.default_social_integration_pact_enabled ?? false),
    reduced_holidays_enabled: Boolean(saved?.reduced_holidays_enabled ?? detail.settings?.default_reduced_holidays_enabled ?? false),
    forest_exploitation_enabled: Boolean(saved?.forest_exploitation_enabled ?? detail.settings?.default_forest_exploitation_enabled ?? false),
    industrial_zone_housing_enabled: Boolean(saved?.industrial_zone_housing_enabled ?? detail.settings?.default_industrial_zone_housing_enabled ?? false),
  }
}

type PillarBonusKey =
  | 'industry_pillar_bonus_i_count'
  | 'industry_pillar_bonus_ii_count'
  | 'industry_pillar_bonus_iii_count'
  | 'commerce_pillar_bonus_i_count'
  | 'commerce_pillar_bonus_ii_count'

const industryPillarBonuses: Array<{ key: PillarBonusKey; label: string; cost: number; bonus: number }> = [
  { key: 'industry_pillar_bonus_i_count', label: 'Industrie I', cost: 1, bonus: 30 },
  { key: 'industry_pillar_bonus_ii_count', label: 'Industrie II', cost: 2, bonus: 60 },
  { key: 'industry_pillar_bonus_iii_count', label: 'Industrie III', cost: 3, bonus: 90 },
]
const commercePillarBonuses: Array<{ key: PillarBonusKey; label: string; cost: number; bonus: number }> = [
  { key: 'commerce_pillar_bonus_i_count', label: 'Commerce I', cost: 1, bonus: 45 },
  { key: 'commerce_pillar_bonus_ii_count', label: 'Commerce II', cost: 2, bonus: 90 },
]

function educationPillarCapacity(detail: PlayerDetailResponse | null, level: 'primary' | 'secondary' | 'higher'): number | null {
  if (!detail) return null
  const slots = level === 'primary' ? 3 : level === 'secondary' ? 7 : 9
  const ratioField = `education_${level}_ratio`
  const percentageField = `education_${level}_pct`
  const ratioSource = detail.snapshot?.[ratioField] ?? detail.player[ratioField]
  const ratio = ratioSource === null || ratioSource === undefined || ratioSource === ''
    ? Number.NaN
    : Number(ratioSource)
  const percentageSource = detail.snapshot?.[percentageField] ?? detail.player[percentageField]
  const percentage = percentageSource === null || percentageSource === undefined || percentageSource === ''
    ? Number.NaN
    : Number(percentageSource)
  const normalized = Number.isFinite(ratio) ? ratio : Number.isFinite(percentage) ? percentage / 100 : Number.NaN
  if (!Number.isFinite(normalized) || normalized < 0) return null
  // Les piliers sont des unités entières : 33 % de 3 piliers représente 1 pilier.
  return Math.round(Math.min(1, normalized) * slots)
}

function validPillarCount(value: string): boolean {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) <= 1
}

function weightedPillarUse(assumptions: Assumptions, bonuses: Array<{ key: PillarBonusKey; cost: number }>): number {
  return bonuses.reduce((sum, bonus) => sum + (Number(assumptions[bonus.key]) || 0) * bonus.cost, 0)
}

function soldierEquivalentFromIndustrialMt(input: unknown, materialDivisor: unknown = 132.5): number | null {
  if (input === null || input === undefined || input === '') return null
  const mt = Number(input)
  if (!Number.isFinite(mt) || mt < 0) return null
  // Inversion du coût cumulé d'engagement avec Y = 0, comme dans la feuille Tech sup.
  const divisor = Number(materialDivisor)
  const effectiveDivisor = Number.isFinite(divisor) && divisor > 0 ? divisor : 132.5
  return Math.max(0, Math.floor(1_000_000 * Math.pow(mt / effectiveDivisor, 1 / 1.3)))
}

function industrialCapacityDisplay(mtInput: unknown, soldiersInput?: unknown, materialDivisor?: unknown): ReactNode {
  if (mtInput === null || mtInput === undefined || mtInput === '') return '—'
  const mt = Number(mtInput)
  if (!Number.isFinite(mt)) return String(mtInput)
  const soldiers = soldiersInput === null || soldiersInput === undefined || soldiersInput === ''
    ? soldierEquivalentFromIndustrialMt(mt, materialDivisor)
    : Number(soldiersInput)
  const soldierLabel = soldiers === null || soldiers === undefined || !Number.isFinite(soldiers)
    ? '—'
    : `${formatFixedNumber(soldiers / 1_000_000, 1)}M Soldats`
  return (
    <span title="Équivalent théorique calculé avec 0 soldat déjà engagé (Y = 0).">
      {formatFixedNumber(mt, 1)} Mt - {soldierLabel}
    </span>
  )
}

function DetailsLoadingSkeleton() {
  return (
    <section
      className="details-loading"
      role="status"
      aria-live="polite"
      aria-label="Chargement des données du joueur"
      aria-busy="true"
    >
      <div className="details-loading__status">
        <span className="details-loading__spinner" aria-hidden="true" />
        <div>
          <strong>Préparation de la fiche…</strong>
          <p>Chargement des données, des paramètres et de l’historique.</p>
        </div>
      </div>
      <div className="details-loading__grid">
        <div className="details-loading__card">
          <span className="details-loading__line details-loading__line--heading" />
          {Array.from({ length: 5 }, (_, index) => (
            <span className="details-loading__line" key={`basic-${index}`} />
          ))}
        </div>
        <div className="details-loading__card">
          <span className="details-loading__line details-loading__line--heading" />
          {Array.from({ length: 5 }, (_, index) => (
            <span className="details-loading__line" key={`economy-${index}`} />
          ))}
        </div>
      </div>
      <div className="details-loading__card details-loading__card--wide">
        <span className="details-loading__line details-loading__line--heading" />
        <div className="details-loading__chart" />
      </div>
    </section>
  )
}

export default function PlayerDetailsPage({ players, selectedPlayerId, onSelectPlayer, preferredTurn, onSelectTurn, scenarios, selectedScenarioId, onSelectScenario }: {
  players: PlayerDirectoryEntry[]
  selectedPlayerId: string
  onSelectPlayer: (playerId: string) => void
  preferredTurn: string
  onSelectTurn: (turn: string) => void
  scenarios: UserScenario[]
  selectedScenarioId: string
  onSelectScenario: (scenarioId: string) => void
}) {
  const [history, setHistory] = useState<PlayerHistoryPoint[]>([])
  const [selectedTurn, setSelectedTurn] = useState('')
  const [detail, setDetail] = useState<PlayerDetailResponse | null>(null)
  const scenarioId = selectedScenarioId
  const [assumptions, setAssumptions] = useState<Assumptions>({ population_in_economy_pct: '80', agricultural_zones: '0', habitable_zones: '0', industrial_zones: '0', commercial_zones: '0', tech_sup_cohesion_level: '0', tech_sup_productivity_level: '0', tech_sup_profit_level: '0', industry_pillar_bonus_i_count: '0', industry_pillar_bonus_ii_count: '0', industry_pillar_bonus_iii_count: '0', commerce_pillar_bonus_i_count: '0', commerce_pillar_bonus_ii_count: '0', pillar_bonuses_customized: false, budget_200_enabled: false, dense_residential_zones_enabled: true, social_integration_pact_enabled: false, reduced_holidays_enabled: false, forest_exploitation_enabled: false, industrial_zone_housing_enabled: false })
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [historyRequestedKey, setHistoryRequestedKey] = useState('')
  const [historyError, setHistoryError] = useState<string | null>(null)
  const historyTriggerRef = useRef<HTMLDivElement | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [historyLoadedKey, setHistoryLoadedKey] = useState('')
  const [detailLoadedKey, setDetailLoadedKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [countryNote, setCountryNote] = useState('')
  const [noteSaving, setNoteSaving] = useState(false)

  const historyRequestKey = selectedPlayerId ? `${selectedPlayerId}:${scenarioId || 'default'}` : ''
  const detailTurnForRequest = selectedTurn || preferredTurn
  const detailRequestKey = selectedPlayerId ? `${selectedPlayerId}:${detailTurnForRequest || 'latest'}:${scenarioId || 'default'}` : ''
  const historyReady = Boolean(selectedPlayerId) && historyLoadedKey === historyRequestKey
  const detailSettled = Boolean(selectedPlayerId) && detailLoadedKey === detailRequestKey
  // La fiche individuelle ne dépend plus du calcul de l'historique complet.
  // Celui-ci est demandé séparément lorsque le visiteur approche des graphiques.
  const detailsLoading = Boolean(selectedPlayerId) && (loadingDetail || !detailSettled)
  const detailsReady = detailSettled && !loadingDetail && Boolean(detail)

  useEffect(() => {
    setHistory([])
    setHistoryLoadedKey('')
    setHistoryRequestedKey('')
    setHistoryError(null)
    setLoadingHistory(false)
  }, [historyRequestKey])

  useEffect(() => {
    if (!selectedPlayerId || historyRequestedKey !== historyRequestKey || historyLoadedKey === historyRequestKey) return
    const controller = new AbortController()
    const requestKey = historyRequestKey
    setLoadingHistory(true)
    setHistoryError(null)
    getPlayerHistory(selectedPlayerId, controller.signal, scenarioId || undefined).then((data) => {
      if (controller.signal.aborted) return
      const sorted = [...data].sort((a, b) => Number(b.game_turn) - Number(a.game_turn))
      setHistory(sorted)
      const preferred = preferredTurn ? Number(preferredTurn) : Number.NaN
      const chosenPoint = (Number.isFinite(preferred)
        ? sorted.find((point) => Number(point.game_turn) === preferred)
          ?? sorted.find((point) => Number(point.game_turn) <= preferred)
        : undefined) ?? sorted[0]
      if (chosenPoint) {
        const chosenTurn = String(chosenPoint.game_turn)
        setSelectedTurn((current) => sorted.some((point) => String(point.game_turn) === current) ? current : chosenTurn)
        if (preferredTurn && chosenTurn !== preferredTurn) onSelectTurn(chosenTurn)
      }
      setHistoryLoadedKey(requestKey)
    }).catch((err: unknown) => {
      if (controller.signal.aborted) return
      setHistoryError(err instanceof Error ? err.message : 'Impossible de charger l’historique du joueur.')
      // Ne pas relancer automatiquement en boucle si l'observateur reste visible.
      setHistoryLoadedKey(requestKey)
    }).finally(() => {
      if (!controller.signal.aborted) setLoadingHistory(false)
    })
    return () => controller.abort()
  }, [historyRequestedKey, historyRequestKey, historyLoadedKey, selectedPlayerId, scenarioId, preferredTurn, onSelectTurn])

  useEffect(() => {
    if (!selectedPlayerId) {
      setDetail(null)
      setLoadingDetail(false)
      setDetailLoadedKey('')
      return
    }
    if (detailLoadedKey === detailRequestKey && detail) return
    const controller = new AbortController()
    const requestKey = detailRequestKey
    setLoadingDetail(true)
    setDetailLoadedKey('')
    setDetail(null)
    setError(null)
    setSuccess(null)
    const requestedTurn = detailTurnForRequest ? Number(detailTurnForRequest) : undefined
    getPlayerDetails(selectedPlayerId, requestedTurn, scenarioId || undefined, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      if (requestedTurn !== undefined && Number(result.game_turn) > requestedTurn) {
        throw new Error(`La fiche reçue correspond au tour ${formatNumber(result.game_turn)}, postérieur au tour ${formatNumber(requestedTurn)} demandé.`)
      }
      setDetail(result)
      setAssumptions(assumptionsFromDetail(result))
      setCountryNote(result.country_note ?? '')
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Impossible de charger la fiche du joueur.')
    }).finally(() => {
      if (!controller.signal.aborted) {
        setDetailLoadedKey(requestKey)
        setLoadingDetail(false)
      }
    })
    return () => controller.abort()
  }, [selectedPlayerId, detailRequestKey, detailTurnForRequest, scenarioId])

  useEffect(() => {
    if (!selectedPlayerId || !detailsReady || historyReady || loadingHistory || !historyTriggerRef.current) return
    if (typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setHistoryRequestedKey(historyRequestKey)
    }, { rootMargin: '520px 0px' })
    observer.observe(historyTriggerRef.current)
    return () => observer.disconnect()
  }, [selectedPlayerId, detailsReady, historyRequestKey, historyReady, loadingHistory])

  const selectedPlayer = players.find((player) => String(player.player_id) === selectedPlayerId)
  const selectedPlayerName = selectedPlayer?.player_name ?? String(detail?.snapshot?.country_name ?? `Joueur ${selectedPlayerId}`)
  const alphabetizedPlayers = useMemo(
    () => [...players].sort((a, b) =>
      a.player_name.localeCompare(b.player_name, 'fr', { sensitivity: 'base', numeric: true })
      || String(a.player_id).localeCompare(String(b.player_id)),
    ),
    [players],
  )
  const orderedHistory = useMemo(() => historyReady ? [...history].sort((a, b) => Number(a.game_turn) - Number(b.game_turn)) : [], [history, historyReady])
  const snapshot = detail?.snapshot
  const player = detail?.player
  const availableZones = detail ? availableZoneCount(detail) : 0
  const zoneCounts: Record<ZoneCountKey, string> = {
    habitable_zones: assumptions.habitable_zones,
    agricultural_zones: assumptions.agricultural_zones,
    industrial_zones: assumptions.industrial_zones,
    commercial_zones: assumptions.commercial_zones,
  }
  const zoneValues = zoneCountKeys.map((key) => Number(zoneCounts[key]))
  const assumedZoneCount = zoneValues.reduce((sum, item) => sum + (Number.isFinite(item) ? item : 0), 0)
  const zoneCountsValid = zoneCountKeys.every((key) => /^\d+$/.test(zoneCounts[key]) && Number.isSafeInteger(Number(zoneCounts[key])))
    && assumedZoneCount <= availableZones
  const techSupLevels = [assumptions.tech_sup_cohesion_level, assumptions.tech_sup_productivity_level, assumptions.tech_sup_profit_level]
  const techSupLevelsValidFormat = techSupLevels.every((item) => /^\d+$/.test(item) && Number.isSafeInteger(Number(item)) && Number(item) <= 2_147_483_647)
  const assignedTechSupTotal = techSupLevels.reduce((sum, item) => sum + (Number(item) || 0), 0)
  const estimatedTechSupRaw = detail?.score_model?.tech_sup_level == null ? Number.NaN : Number(detail.score_model.tech_sup_level)
  const estimatedTechSupTotal = Number.isFinite(estimatedTechSupRaw) ? Math.max(0, Math.floor(estimatedTechSupRaw)) : Number.NaN
  const techSupLevelsValid = techSupLevelsValidFormat && Number.isFinite(estimatedTechSupTotal) && assignedTechSupTotal <= estimatedTechSupTotal
  const primaryPillarsAvailable = educationPillarCapacity(detail, 'primary')
  const secondaryPillarsAvailable = educationPillarCapacity(detail, 'secondary')
  const higherPillarsAvailable = educationPillarCapacity(detail, 'higher')
  const pillarCountKeys = [...industryPillarBonuses, ...commercePillarBonuses].map((bonus) => bonus.key)
  const pillarCountsValidFormat = pillarCountKeys.every((key) => validPillarCount(assumptions[key]))
  const industryPillarsOccupied = weightedPillarUse(assumptions, industryPillarBonuses)
  const commercePillarsOccupied = weightedPillarUse(assumptions, commercePillarBonuses)
  const secondaryPillarsValid = secondaryPillarsAvailable === null
    ? industryPillarsOccupied === 0
    : industryPillarsOccupied <= secondaryPillarsAvailable + 1e-6
  const higherPillarsValid = higherPillarsAvailable === null
    ? commercePillarsOccupied === 0
    : commercePillarsOccupied <= higherPillarsAvailable + 1e-6
  const pillarsValid = pillarCountsValidFormat && secondaryPillarsValid && higherPillarsValid
  const industryEducationMultiplier = 10 + industryPillarBonuses.reduce((sum, bonus) => sum + (Number(assumptions[bonus.key]) || 0) * bonus.bonus, 0)
  const commerceEducationMultiplier = 10 + commercePillarBonuses.reduce((sum, bonus) => sum + (Number(assumptions[bonus.key]) || 0) * bonus.bonus, 0)
  const selectedHistoryPoint = history.find((point) => Number(point.game_turn) === Number(selectedTurn || detail?.game_turn))
  const dynamicPopulationFloor = (() => {
    const gmhMultiplier = Number(selectedHistoryPoint?.gmh_multiplier)
    if (!Number.isFinite(gmhMultiplier)) return null
    const residentialZones = Math.max(0, Number(assumptions.habitable_zones) || 0)
    const cohesionLevel = Math.max(0, Number(assumptions.tech_sup_cohesion_level) || 0)
    const residentialLawMultiplier = 1
      + (assumptions.dense_residential_zones_enabled ? 0.2 : 0)
      + (assumptions.social_integration_pact_enabled ? 0.2 : 0)
    const beforeCohesion = 5_000_000 + gmhMultiplier * residentialZones * 18_000_000 * residentialLawMultiplier
    const ultimateHumanist = selectedHistoryPoint?.ultimate_humanist_wonder_enabled
      ?? isUltimateWonder(snapshot?.wonder_type ?? player?.wonder_type, 'h')
    const ultimateHumanistMultiplier = ultimateHumanist ? 1.4 : 1
    return Math.round(beforeCohesion * (1 + cohesionLevel / 100) * ultimateHumanistMultiplier)
  })()
  const populationFloorDisplay = dynamicPopulationFloor === null ? '—' : formatNumber(dynamicPopulationFloor, { maximumFractionDigits: 0 })
  const hasLocalZoneAllocation = zoneCountKeys.every((key) => {
    const percentageKey = `${key}_pct` as ZonePercentageKey
    return detail?.player_settings?.[percentageKey] !== null && detail?.player_settings?.[percentageKey] !== undefined
  })
  const populationInEconomyPct = Number(String(assumptions.population_in_economy_pct).replace(',', '.'))
  const populationInEconomyValid = assumptions.population_in_economy_pct.trim() !== ''
    && Number.isFinite(populationInEconomyPct) && populationInEconomyPct >= 0 && populationInEconomyPct <= 100
  const hasLocalPopulationInEconomy = detail?.player_settings?.population_in_economy_pct !== null
    && detail?.player_settings?.population_in_economy_pct !== undefined
  const settingsValid = zoneCountsValid && populationInEconomyValid && techSupLevelsValid && pillarsValid

  function maxZoneCountFor(key: ZoneCountKey): number {
    const otherTotal = zoneCountKeys
      .filter((item) => item !== key)
      .reduce((sum, item) => sum + Math.max(0, Number(zoneCounts[item]) || 0), 0)
    return Math.max(0, availableZones - otherTotal)
  }

  function updateZoneCount(key: ZoneCountKey, rawValue: string) {
    if (rawValue === '') {
      setAssumptions((current) => ({ ...current, [key]: '' }))
      return
    }
    const parsed = Number(rawValue)
    if (!Number.isFinite(parsed)) return
    const otherTotal = zoneCountKeys
      .filter((item) => item !== key)
      .reduce((sum, item) => sum + Math.max(0, Number(assumptions[item]) || 0), 0)
    const next = Math.min(Math.max(0, availableZones - otherTotal), Math.max(0, Math.floor(parsed)))
    setAssumptions((current) => ({ ...current, [key]: String(next) }))
  }

  function maxTechSupLevelFor(key: 'tech_sup_cohesion_level' | 'tech_sup_productivity_level' | 'tech_sup_profit_level'): number {
    if (!Number.isFinite(estimatedTechSupTotal)) return 0
    const others = (['tech_sup_cohesion_level', 'tech_sup_productivity_level', 'tech_sup_profit_level'] as const)
      .filter((item) => item !== key)
      .reduce((sum, item) => sum + (Number(assumptions[item]) || 0), 0)
    return Math.max(0, estimatedTechSupTotal - others)
  }

  function maxPillarBonusCountFor(key: PillarBonusKey): number {
    const industryBonus = industryPillarBonuses.find((bonus) => bonus.key === key)
    const commerceBonus = commercePillarBonuses.find((bonus) => bonus.key === key)
    const target = industryBonus ?? commerceBonus
    if (!target) return 0
    const bonuses = industryBonus ? industryPillarBonuses : commercePillarBonuses
    const capacity = industryBonus ? secondaryPillarsAvailable : higherPillarsAvailable
    if (capacity === null) return 0
    const occupiedByOthers = bonuses
      .filter((bonus) => bonus.key !== key)
      .reduce((sum, bonus) => sum + (Number(assumptions[bonus.key]) || 0) * bonus.cost, 0)
    return occupiedByOthers + target.cost <= capacity + 1e-6 ? 1 : 0
  }

  function updatePillarBonusCount(key: PillarBonusKey, rawValue: string) {
    if (rawValue === '') {
      setAssumptions((current) => ({ ...current, [key]: '' }))
      return
    }
    const parsed = Number(rawValue)
    if (!Number.isFinite(parsed)) return
    const currentSelection = Number(assumptions[key]) > 0 ? 1 : 0
    const requestedSelection = Number.isFinite(parsed) && parsed > 0 ? 1 : 0
    // La désélection reste possible même si le taux d'éducation est indisponible
    // ou si le pays a perdu des piliers depuis la dernière personnalisation.
    const next = requestedSelection === 0 || currentSelection === 1
      ? requestedSelection
      : maxPillarBonusCountFor(key)
    setAssumptions((current) => ({ ...current, [key]: String(next), pillar_bonuses_customized: true }))
  }

  function togglePillarBonus(key: PillarBonusKey, checked: boolean) {
    updatePillarBonusCount(key, checked ? '1' : '0')
  }

  function renderPillarBonusCheckboxes(bonus: { key: PillarBonusKey; label: string; cost: number; bonus: number }, capacity: number | null) {
    const checked = Number(assumptions[bonus.key]) > 0
    const canToggle = checked || (capacity !== null && maxPillarBonusCountFor(bonus.key) > 0)
    return <div className="checkbox-row">
      <label className="form-field--checkbox">
        <input type="checkbox" aria-label={bonus.label} checked={checked} disabled={!canToggle} onChange={(event) => togglePillarBonus(bonus.key, event.target.checked)} />
        <span>{checked ? 'Sélectionné' : 'Sélectionner'}</span>
      </label>
    </div>
  }

  function updateTechSupLevel(key: 'tech_sup_cohesion_level' | 'tech_sup_productivity_level' | 'tech_sup_profit_level', rawValue: string) {
    if (rawValue === '') {
      setAssumptions((current) => ({ ...current, [key]: '' }))
      return
    }
    const parsed = Number(rawValue)
    if (!Number.isFinite(parsed)) return
    const remaining = maxTechSupLevelFor(key)
    const next = Math.min(remaining, Math.max(0, Math.floor(parsed)))
    setAssumptions((current) => ({ ...current, [key]: String(next) }))
  }
  const basicInformation: { label: string; value: ReactNode }[] = [
    { label: 'Rang', value: exact(snapshot?.rank ?? player?.rank) },
    { label: 'Score', value: scoreDisplay(detail?.score_model?.actual_score ?? snapshot?.score ?? player?.score) },
    { label: 'Ancienneté', value: exact(snapshot?.seniority_cycles ?? player?.seniority_turns) },
    { label: 'Population', value: exact(snapshot?.population ?? player?.population) },
    { label: 'Bonheur', value: value(snapshot?.happiness ?? player?.happiness, ' %') },
    { label: 'Superficie', value: exact(snapshot?.land_size ?? player?.land_size) },
    { label: 'Pollution', value: value(snapshot?.pollution ?? player?.pollution) },
    { label: 'Crédits carbone', value: exact(snapshot?.carbon_credits ?? player?.carbon_credits) },
    { label: 'Merveille', value: wonderDisplayName(snapshot?.wonder_type ?? player?.wonder_type) },
    { label: 'Taille de merveille', value: roundedWonderSize(snapshot?.wonder_score ?? player?.wonder_score) },
    { label: 'Éducation primaire', value: educationRatio(snapshot?.education_primary_ratio ?? player?.education_primary_ratio) },
    { label: 'Éducation secondaire', value: educationRatio(snapshot?.education_secondary_ratio ?? player?.education_secondary_ratio) },
    { label: 'Éducation supérieure', value: educationRatio(snapshot?.education_higher_ratio ?? player?.education_higher_ratio) },
    { label: 'Victoires / Défaites', value: `${exact(snapshot?.military_victories ?? player?.military_victories)} / ${exact(snapshot?.military_defeats ?? player?.military_defeats)}` },
    { label: 'Statut militaire', value: militaryStatusLabel(snapshot?.military_status ?? player?.military_status) },
  ]

  const researchAndEconomy: { label: string; value: ReactNode }[] = [
    { label: 'Zones habitables', value: exact(detail ? availableZoneCount(detail) : snapshot?.total_zones ?? player?.total_zones) },
    { label: 'Zones résidentielles', value: exact(Number(assumptions.habitable_zones)) },
    { label: 'Commodités maximales', value: selectedHistoryPoint?.commerce_commodities_max == null ? '—' : `${exact(selectedHistoryPoint.commerce_commodities_max)} G` },
    { label: 'Zones agricoles', value: exact(Number(assumptions.agricultural_zones)) },
    { label: 'Zones industrielles', value: exact(Number(assumptions.industrial_zones)) },
    { label: 'Capacité de stockage militaire', value: industrialCapacityDisplay(selectedHistoryPoint?.industrial_reserve_capacity_mt, selectedHistoryPoint?.industrial_reserve_max_soldiers, selectedHistoryPoint?.soldier_material_divisor ?? (isUltimateWonder(selectedHistoryPoint?.wonder_type ?? snapshot?.wonder_type ?? player?.wonder_type, 'g') ? 66.25 : 132.5)) },
    { label: 'Zones commerciales', value: exact(Number(assumptions.commercial_zones)) },
    { label: 'PRech', value: exact(snapshot?.research_points ?? player?.research_points) },
    { label: 'Niveau agricole', value: exact(snapshot?.agriculture_tech ?? player?.agriculture_tech) },
    { label: 'Niveau industriel', value: exact(snapshot?.industry_tech ?? player?.industry_tech) },
    { label: 'Niveau commercial', value: exact(snapshot?.commerce_tech ?? player?.commerce_tech) },
    { label: 'Niveau technologique supérieur estimé', value: exact(detail?.score_model?.tech_sup_level) },
    { label: 'Production industrielle', value: industrialCapacityDisplay(selectedHistoryPoint?.industry_material_productivity, selectedHistoryPoint?.industry_material_soldier_equivalent, selectedHistoryPoint?.soldier_material_divisor ?? (isUltimateWonder(selectedHistoryPoint?.wonder_type ?? snapshot?.wonder_type ?? player?.wonder_type, 'g') ? 66.25 : 132.5)) },
    { label: 'Production de commodités', value: selectedHistoryPoint?.commerce_commodities_productivity == null ? '—' : `${formatFixedNumber(selectedHistoryPoint.commerce_commodities_productivity, 1)} G` },
  ]

  const otherInformation: { label: string; value: ReactNode; wide?: boolean }[] = [
    { label: 'Inscription', value: registeredDate(snapshot?.registered_timestamp) },
    { label: 'Vacances', value: snapshot?.is_on_vacation ? `Oui${snapshot.vacation_until ? ` · jusqu’au ${dayMonthDate(snapshot.vacation_until)}` : ''}` : snapshot?.is_on_vacation === false ? 'Non' : '—' },
    {
      label: 'Description',
      wide: true,
      value: <details className="raw-description-disclosure">
        <summary>Afficher la description</summary>
        <div className="raw-description">{readableDescription(snapshot?.description)}</div>
      </details>,
    },
  ]

  async function refreshPlayerSettings(successMessage: string) {
    if (!detail) return
    const [result, refreshedHistory] = await Promise.all([
      getPlayerDetails(selectedPlayerId, Number(detail.game_turn), scenarioId),
      historyReady
        ? getPlayerHistory(selectedPlayerId, undefined, scenarioId || undefined)
        : Promise.resolve(null),
    ])
    setDetail(result)
    if (refreshedHistory) {
      setHistory(refreshedHistory.sort((a, b) => Number(b.game_turn) - Number(a.game_turn)))
      setHistoryLoadedKey(historyRequestKey)
    }
    setAssumptions(assumptionsFromDetail(result))
    setCountryNote(result.country_note ?? '')
    setSuccess(successMessage)
  }

  async function savePlayerAssumptions() {
    if (!detail) return
    if (!scenarioId) { setError('Aucun scénario disponible. Ouvre Config et vérifie les scénarios.'); return }
    if (!populationInEconomyValid) {
      setError('La part de population active doit être comprise entre 0 et 100 %.')
      return
    }
    if (!zoneCountsValid) {
      setError('Les nombres de zones doivent être des entiers positifs et leur somme ne doit pas dépasser le total disponible.')
      return
    }
    if (!techSupLevelsValid) {
      setError(Number.isFinite(estimatedTechSupTotal)
        ? `La somme des niveaux de technologies supérieures ne peut pas dépasser le niveau estimé (${formatNumber(estimatedTechSupTotal)}).`
        : 'Le niveau technologique supérieur estimé est indisponible pour ce tour ; impossible de valider l’attribution.')
      return
    }
    if (!pillarsValid) {
      setError('Les bonus sélectionnés dépassent les piliers disponibles pour ce tour, ou un taux d’éducation nécessaire est indisponible.')
      return
    }
    setSaving(true); setError(null); setSuccess(null)
    try {
      await savePlayerSettings(selectedPlayerId, {
        scenario_id: scenarioId,
        base_game_turn: Number(detail.game_turn),
        population_in_economy_pct: populationInEconomyPct,
        agricultural_zones: Number(assumptions.agricultural_zones),
        habitable_zones: Number(assumptions.habitable_zones),
        industrial_zones: Number(assumptions.industrial_zones),
        commercial_zones: Number(assumptions.commercial_zones),
        budget_200_enabled: assumptions.budget_200_enabled,
        dense_residential_zones_enabled: assumptions.dense_residential_zones_enabled,
        social_integration_pact_enabled: assumptions.social_integration_pact_enabled,
        reduced_holidays_enabled: assumptions.reduced_holidays_enabled,
        forest_exploitation_enabled: assumptions.forest_exploitation_enabled,
        industrial_zone_housing_enabled: assumptions.industrial_zone_housing_enabled,
        tech_sup_cohesion_level: Number(assumptions.tech_sup_cohesion_level),
        tech_sup_productivity_level: Number(assumptions.tech_sup_productivity_level),
        tech_sup_profit_level: Number(assumptions.tech_sup_profit_level),
        industry_pillar_bonus_i_count: Number(assumptions.industry_pillar_bonus_i_count),
        industry_pillar_bonus_ii_count: Number(assumptions.industry_pillar_bonus_ii_count),
        industry_pillar_bonus_iii_count: Number(assumptions.industry_pillar_bonus_iii_count),
        commerce_pillar_bonus_i_count: Number(assumptions.commerce_pillar_bonus_i_count),
        commerce_pillar_bonus_ii_count: Number(assumptions.commerce_pillar_bonus_ii_count),
        pillar_bonuses_customized: assumptions.pillar_bonuses_customized,
      })
      setSuccess('Configuration permanente enregistrée. Actualisation des projections…')
      try {
        await refreshPlayerSettings('Configuration enregistrée. Les ratios locaux éventuels seront réutilisés pour recalculer les zones de chaque tour.')
      } catch (refreshError: unknown) {
        setError(`La configuration est bien enregistrée, mais l’actualisation des projections a échoué : ${refreshError instanceof Error ? refreshError.message : 'erreur inconnue'}. Les calculs seront actualisés à la prochaine ouverture.`)
      }
    } catch (err: unknown) { setError(err instanceof Error ? err.message : 'Impossible d’enregistrer la configuration.') }
    finally { setSaving(false) }
  }

  function restoreDefaultSettings() {
    if (!detail || !scenarioId) return
    // On ne touche qu'au brouillon React : le serveur ne sera modifié qu'au clic sur Enregistrer.
    setAssumptions(assumptionsFromDetail({ ...detail, player_settings: null }))
    setError(null)
    setSuccess('Valeurs globales chargées dans le formulaire. Clique sur « Enregistrer » pour appliquer ce reset.')
  }

  async function saveCountryNote() {
    if (!detail) return
    setNoteSaving(true); setError(null); setSuccess(null)
    try {
      const saved = await savePlayerCountryNote(selectedPlayerId, scenarioId, countryNote)
      setCountryNote(saved.note)
      setDetail((current) => current ? { ...current, country_note: saved.note, country_note_updated_at: saved.updated_at } : current)
      setSuccess('Note personnelle enregistrée.')
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Impossible d’enregistrer la note.')
    } finally { setNoteSaving(false) }
  }

  return <div className="page-content">
    <section className="panel page-panel">
      <div className="panel-header page-panel-header"><div><p className="eyebrow">FICHE INDIVIDUELLE</p><h2>Détails du joueur</h2><p>Valeurs brutes, historiques et paramètres personnels persistants appliqués à tous les tours.</p></div><UserRound size={24} /></div>
      <div className="detail-toolbar detail-toolbar--four"><label className="form-field"><span>Pays</span><select value={selectedPlayerId} onChange={(e) => onSelectPlayer(e.target.value)}>{selectedPlayerId && !players.some((player) => String(player.player_id) === selectedPlayerId) && <option value={selectedPlayerId}>{selectedPlayerName}</option>}{alphabetizedPlayers.map((player) => <option key={String(player.player_id)} value={String(player.player_id)}>{player.player_name}</option>)}</select></label><label className="form-field"><span>Tour à consulter</span><select value={selectedTurn} onChange={(e) => { setSelectedTurn(e.target.value); onSelectTurn(e.target.value) }} disabled={!historyReady || history.length === 0}>{orderedHistory.slice().reverse().map((point) => <option key={point.game_turn} value={String(point.game_turn)}>Tour {formatNumber(point.game_turn)}</option>)}</select></label><label className="form-field"><span>Groupe de scénarios</span><select value={scenarioId} onChange={(e) => onSelectScenario(e.target.value)}>{scenarios.map((scenario) => <option key={String(scenario.scenario_id)} value={String(scenario.scenario_id)}>{scenario.scenario_name}{scenario.is_default ? ' · défaut' : ''}</option>)}</select></label><div className="detail-toolbar__meta"><span>Tour global courant</span><strong>{selectedPlayer?.current_game_turn == null ? '—' : formatNumber(selectedPlayer.current_game_turn)}</strong></div></div>
      {detailsLoading && <DetailsLoadingSkeleton />}
      {error && <p className="notice notice--error" role="alert">{error}</p>}
      {detailsReady && detail && <>
        <div className="detail-heading-row"><div><h3 className="detail-heading-row__name">{String(detail.snapshot?.country_name ?? selectedPlayer?.player_name ?? 'Joueur')} <HappinessFlag happiness={detail.snapshot?.happiness ?? selectedPlayer?.player_happiness} enabled={detail.settings?.happiness_trigger_enabled ?? true} threshold={detail.settings?.happiness_trigger_threshold ?? 80} /></h3><p>{detail.snapshot?.ruler_name ? `Dirigeant : ${detail.snapshot.ruler_name} · ` : ''}Tour {formatNumber(detail.game_turn)} · rang {exact(detail.snapshot?.rank)}</p></div><span className="anathas-status anathas-status--completed">Capture historisée</span></div>
        <section className="country-note-panel" aria-labelledby="country-note-title">
          <div className="country-note-panel__heading"><div><h3 id="country-note-title">Notes personnelles</h3><p>Note privée liée à ce pays et à ton compte (1 000 caractères maximum).</p></div><span>{countryNote.length}/1000</span></div>
          <textarea value={countryNote} maxLength={1000} rows={3} placeholder="Ajouter une note sur ce pays…" onChange={(event) => setCountryNote(event.target.value)} />
          <div className="form-actions"><button className="primary-button" type="button" disabled={noteSaving || countryNote.length > 1000} onClick={() => void saveCountryNote()}><Save size={15} /> {noteSaving ? 'Enregistrement…' : 'Enregistrer la note'}</button></div>
        </section>
        <div className="raw-data-groups" aria-label="Données brutes du joueur">
          <section className="raw-data-group" aria-labelledby="raw-data-basic-title">
            <h3 className="raw-data-group__title" id="raw-data-basic-title">Informations de base</h3>
            <dl className="raw-data-list">
              {basicInformation.map(({ label, value: shown }) => <div className="raw-data-item" key={label}><dt>{label}</dt><dd>{shown}</dd></div>)}
            </dl>
          </section>
          <section className="raw-data-group" aria-labelledby="raw-data-research-title">
            <h3 className="raw-data-group__title" id="raw-data-research-title">Recherche et économie</h3>
            <dl className="raw-data-list">
              {researchAndEconomy.map(({ label, value: shown }) => <div className="raw-data-item" key={label}><dt>{label}</dt><dd>{shown}</dd></div>)}
            </dl>
          </section>
          <section className="raw-data-group raw-data-group--full" aria-labelledby="raw-data-other-title">
            <h3 className="raw-data-group__title" id="raw-data-other-title">Autre</h3>
            <dl className="raw-data-list raw-data-list--other">
              {otherInformation.map(({ label, value: shown, wide }) => <div className={`raw-data-item${wide ? ' raw-data-item--wide' : ''}`} key={label}><dt>{label}</dt><dd>{shown}</dd></div>)}
            </dl>
          </section>
        </div>

        <section className="day-assumptions" aria-label="Hypothèses personnalisées">
          <div className="panel-header page-panel-header">
            <div>
              <p className="eyebrow">PARAMÈTRES PERSONNELS PERSISTANTS</p>
              <h3>Configuration du joueur</h3>
              <p>
                Ces paramètres sont enregistrés pour « {scenarios.find((scenario) => String(scenario.scenario_id) === scenarioId)?.scenario_name ?? 'le scénario sélectionné'} » et ce joueur. Les zones restent saisies en nombres entiers ; un ratio local n’est conservé que si la répartition diffère des paramètres globaux ou du ratio local déjà enregistré.
              </p>
            </div>
            <SlidersHorizontal size={22} />
          </div>

          <section className="settings-section assumption-section" aria-labelledby="assumptions-population-title">
            <h3 className="settings-section__title assumption-section__title" id="assumptions-population-title">Population active</h3>
            <fieldset className="parameter-group">
              <legend>Part de population active investie dans l’économie</legend>
              <div className="form-grid form-grid--two">
                <label className="form-field">
                  <span>Population active — % de la population totale</span>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="0.1"
                    value={assumptions.population_in_economy_pct}
                    onChange={(event) => setAssumptions((current) => ({ ...current, population_in_economy_pct: event.target.value }))}
                  />
                  <small>
                    {hasLocalPopulationInEconomy ? 'Valeur personnalisée pour ce pays et ce scénario.' : 'Hérite de la valeur globale définie dans Config.'}
                    {' '}Cette part détermine la population utilisée dans les calculs économiques et s’applique à tous les tours de ce pays pour ce scénario.
                  </small>
                </label>
              </div>
              {!populationInEconomyValid && <p className="field-note field-note--error">La valeur doit être comprise entre 0 et 100 %.</p>}
            </fieldset>
          </section>

          <section className="settings-section assumption-section" aria-labelledby="assumptions-techsup-title">
            <h3 className="settings-section__title assumption-section__title" id="assumptions-techsup-title">Technologies supérieures</h3>
            <p className="field-note settings-section__note assumption-section__note">
Attribue manuellement les niveaux entre les trois technologies. La somme ne peut pas dépasser le niveau total estimé par Tablanathas : {detail.score_model?.tech_sup_level == null ? 'indisponible' : formatNumber(estimatedTechSupTotal)}.
            </p>
            <fieldset className="parameter-group">
              <legend>Niveaux attribués</legend>
              <div className="form-grid form-grid--three">
              <label className="form-field">
                <span>Cohésion</span>
                <input type="number" min="0" max={maxTechSupLevelFor('tech_sup_cohesion_level')} step="1" value={assumptions.tech_sup_cohesion_level} disabled={!Number.isFinite(estimatedTechSupTotal)} onChange={(e) => updateTechSupLevel('tech_sup_cohesion_level', e.target.value)} />
                <small>Agit sur la population plancher recalculée : <strong>{populationFloorDisplay}</strong>.</small>
              </label>
              <label className="form-field">
                <span>Productivité</span>
                <input type="number" min="0" max={maxTechSupLevelFor('tech_sup_productivity_level')} step="1" value={assumptions.tech_sup_productivity_level} disabled={!Number.isFinite(estimatedTechSupTotal)} onChange={(e) => updateTechSupLevel('tech_sup_productivity_level', e.target.value)} />
                <small>Agit sur la production industrielle.</small>
              </label>
              <label className="form-field">
                <span>Profit</span>
                <input type="number" min="0" max={maxTechSupLevelFor('tech_sup_profit_level')} step="1" value={assumptions.tech_sup_profit_level} disabled={!Number.isFinite(estimatedTechSupTotal)} onChange={(e) => updateTechSupLevel('tech_sup_profit_level', e.target.value)} />
                <small>Agit sur les revenus nets commerciaux.</small>
              </label>
              </div>
              {!Number.isFinite(estimatedTechSupTotal) && <p className="field-note field-note--error">Le niveau estimé est indisponible pour ce tour : l’attribution est désactivée.</p>}
              {techSupLevelsValidFormat && Number.isFinite(estimatedTechSupTotal) && assignedTechSupTotal > estimatedTechSupTotal && <p className="field-note field-note--error">Les niveaux enregistrés dépassent l’estimation de ce tour. Réduis leur total avant d’enregistrer.</p>}
            </fieldset>
          </section>

          <section className="settings-section assumption-section" aria-labelledby="assumptions-zones-title">
            <h3 className="settings-section__title assumption-section__title" id="assumptions-zones-title">Répartition des zones</h3>
            <fieldset className="parameter-group">
              <legend>Nombre de zones par branche</legend>
              <p className={`field-note ${zoneCountsValid ? '' : 'field-note--error'}`} role="status">
                {hasLocalZoneAllocation ? 'Répartition locale enregistrée.' : 'Répartition issue des paramètres globaux.'}
                {' '}Pour le tour {formatNumber(detail.game_turn)} : {formatNumber(assumedZoneCount)} / {formatNumber(availableZones)} zones affectées ; {formatNumber(Math.max(0, availableZones - assumedZoneCount))} non affectée(s).
                {!zoneCountsValid && ' La somme des zones ne doit pas dépasser le total disponible.'}
              </p>
              <div className="form-grid form-grid--three">
              <label className="form-field">
                <span>Zones agricoles</span>
                <input type="number" min="0" max={maxZoneCountFor('agricultural_zones')} step="1" value={assumptions.agricultural_zones} onChange={(e) => updateZoneCount('agricultural_zones', e.target.value)} />
              </label>
              <label className="form-field">
                <span>Zones résidentielles</span>
                <input type="number" min="0" max={maxZoneCountFor('habitable_zones')} step="1" value={assumptions.habitable_zones} onChange={(e) => updateZoneCount('habitable_zones', e.target.value)} />
                <small>Population plancher recalculée : <strong>{populationFloorDisplay}</strong>.</small>
              </label>
              <label className="form-field">
                <span>Zones industrielles</span>
                <input type="number" min="0" max={maxZoneCountFor('industrial_zones')} step="1" value={assumptions.industrial_zones} onChange={(e) => updateZoneCount('industrial_zones', e.target.value)} />
              </label>
              <label className="form-field">
                <span>Zones commerciales</span>
                <input type="number" min="0" max={maxZoneCountFor('commercial_zones')} step="1" value={assumptions.commercial_zones} onChange={(e) => updateZoneCount('commercial_zones', e.target.value)} />
              </label>
              </div>
            </fieldset>
          </section>

          <section className="settings-section assumption-section" aria-labelledby="assumptions-laws-title">
            <h3 className="settings-section__title assumption-section__title" id="assumptions-laws-title">Lois</h3>
            <fieldset className="parameter-group">
              <legend>Multiplicateurs des lois</legend>
              <div className="form-grid form-grid--three">
                <label className="form-field form-field--checkbox">
                  <span>Zones résidentielles denses</span>
                  <div className="checkbox-row">
                    <input type="checkbox" checked={assumptions.dense_residential_zones_enabled} onChange={(e) => setAssumptions({ ...assumptions, dense_residential_zones_enabled: e.target.checked })} />
                    <strong>{assumptions.dense_residential_zones_enabled ? 'Activé · +20 %' : 'Désactivé · +0 %'}</strong>
                  </div>
                  <small>Ajoute +20 % à la capacité des zones résidentielles.</small>
                </label>
                <label className="form-field form-field--checkbox">
                  <span>Pacte d’intégration sociale</span>
                  <div className="checkbox-row">
                    <input type="checkbox" checked={assumptions.social_integration_pact_enabled} onChange={(e) => setAssumptions({ ...assumptions, social_integration_pact_enabled: e.target.checked })} />
                    <strong>{assumptions.social_integration_pact_enabled ? 'Activé · +20 %' : 'Désactivé · +0 %'}</strong>
                  </div>
                  <small>Ajoute +20 % à la capacité des zones résidentielles.</small>
                </label>
                <label className="form-field form-field--checkbox">
                  <span>Réduction des congés</span>
                  <div className="checkbox-row">
                    <input type="checkbox" checked={assumptions.reduced_holidays_enabled} onChange={(e) => setAssumptions({ ...assumptions, reduced_holidays_enabled: e.target.checked })} />
                    <strong>{assumptions.reduced_holidays_enabled ? 'Activé · ×1,3' : 'Désactivé · ×1'}</strong>
                  </div>
                  <small>Revenus industrie + commerce.</small>
                </label>
                <label className="form-field form-field--checkbox">
                  <span>Exploitation des forêts</span>
                  <div className="checkbox-row">
                    <input type="checkbox" checked={assumptions.forest_exploitation_enabled} onChange={(e) => setAssumptions({ ...assumptions, forest_exploitation_enabled: e.target.checked })} />
                    <strong>{assumptions.forest_exploitation_enabled ? 'Activé · ×1,4' : 'Désactivé · ×1'}</strong>
                  </div>
                  <small>Revenus agricoles.</small>
                </label>
                <label className="form-field form-field--checkbox">
                  <span>Logements en zones industrielles</span>
                  <div className="checkbox-row">
                    <input type="checkbox" checked={assumptions.industrial_zone_housing_enabled} onChange={(e) => setAssumptions({ ...assumptions, industrial_zone_housing_enabled: e.target.checked })} />
                    <strong>{assumptions.industrial_zone_housing_enabled ? 'Activé · ×1,4' : 'Désactivé · ×1'}</strong>
                  </div>
                  <small>Ajoute +40 % à la capacité des zones industrielles.</small>
                </label>
              </div>
            </fieldset>
          </section>

          <section className="settings-section assumption-section" aria-labelledby="assumptions-pillars-title">
            <h3 className="settings-section__title assumption-section__title" id="assumptions-pillars-title">Piliers</h3>
            <p className="field-note settings-section__note assumption-section__note">
              Les proportions d’éducation déterminent le nombre entier de piliers disponibles (arrondi au plus proche) : 3 primaires, 7 secondaires et 9 supérieurs à 100 %. Chaque bonus possède une seule case et ne peut être sélectionné qu’une fois. Plusieurs bonus différents d’une même branche peuvent se cumuler (par exemple Industrie I + Industrie II). Les paramètres de Config servent de valeurs par défaut tant que les bonus ne sont pas personnalisés pour ce pays.
            </p>
            <fieldset className="parameter-group">
              <legend>Piliers primaires</legend>
              <p className="field-note" role="status">
                {primaryPillarsAvailable === null ? 'Disponibilité indisponible pour ce tour.' : `${formatNumber(primaryPillarsAvailable)} disponible(s) · 0 occupé`}
              </p>
              <small>Aucun bonus primaire n’est paramétré pour le moment.</small>
            </fieldset>
            <fieldset className="parameter-group">
              <legend>Piliers secondaires</legend>
              <p className={`field-note ${secondaryPillarsValid && pillarCountsValidFormat ? '' : 'field-note--error'}`} role="status">
                {secondaryPillarsAvailable === null
                  ? `Disponibilité indisponible · ${formatNumber(industryPillarsOccupied)} occupé(s)`
                  : `${formatNumber(industryPillarsOccupied)} / ${formatNumber(secondaryPillarsAvailable)} piliers occupés · ${formatNumber(Math.max(0, secondaryPillarsAvailable - industryPillarsOccupied))} disponible(s)`}
                {!secondaryPillarsValid && ' Les bonus industrie dépassent la capacité secondaire.'}
              </p>
              <div className="form-grid form-grid--three">
                {industryPillarBonuses.map((bonus) => (
                  <div className="form-field" key={bonus.key}>
                    <span>{bonus.label} · +{bonus.bonus} %</span>
                    {renderPillarBonusCheckboxes(bonus, secondaryPillarsAvailable)}
                    <small>Consomme {bonus.cost} pilier{bonus.cost > 1 ? 's' : ''} secondaire{bonus.cost > 1 ? 's' : ''}. {Number(assumptions[bonus.key]) > 0 ? 'Sélectionné.' : 'Non sélectionné.'}</small>
                  </div>
                ))}
              </div>
              <p className="field-note">Multiplicateur éducation des revenus industrie : <strong>{formatNumber(industryEducationMultiplier, { maximumFractionDigits: 2 })} %</strong> (10 % de base + bonus sélectionnés).</p>
            </fieldset>
            <fieldset className="parameter-group">
              <legend>Piliers supérieurs</legend>
              <p className={`field-note ${higherPillarsValid && pillarCountsValidFormat ? '' : 'field-note--error'}`} role="status">
                {higherPillarsAvailable === null
                  ? `Disponibilité indisponible · ${formatNumber(commercePillarsOccupied)} occupé(s)`
                  : `${formatNumber(commercePillarsOccupied)} / ${formatNumber(higherPillarsAvailable)} piliers occupés · ${formatNumber(Math.max(0, higherPillarsAvailable - commercePillarsOccupied))} disponible(s)`}
                {!higherPillarsValid && ' Les bonus commerce dépassent la capacité supérieure.'}
              </p>
              <div className="form-grid form-grid--two">
                {commercePillarBonuses.map((bonus) => (
                  <div className="form-field" key={bonus.key}>
                    <span>{bonus.label} · +{bonus.bonus} %</span>
                    {renderPillarBonusCheckboxes(bonus, higherPillarsAvailable)}
                    <small>Consomme {bonus.cost} pilier{bonus.cost > 1 ? 's' : ''} supérieur{bonus.cost > 1 ? 's' : ''}. {Number(assumptions[bonus.key]) > 0 ? 'Sélectionné.' : 'Non sélectionné.'}</small>
                  </div>
                ))}
              </div>
              <p className="field-note">Multiplicateur éducation des revenus commerce : <strong>{formatNumber(commerceEducationMultiplier, { maximumFractionDigits: 2 })} %</strong> (10 % de base + bonus sélectionnés).</p>
            </fieldset>
            {!pillarCountsValidFormat && <p className="field-note field-note--error">Chaque bonus ne peut être sélectionné qu’une seule fois.</p>}
          </section>

          <section className="settings-section assumption-section" aria-labelledby="assumptions-other-title">
            <h3 className="settings-section__title assumption-section__title" id="assumptions-other-title">Autres paramètres</h3>
            <fieldset className="parameter-group">
              <legend>Budget et financement</legend>
              <div className="form-grid form-grid--two">
                <label className="form-field form-field--checkbox">
                  <span>Budget 200 %</span>
                  <div className="checkbox-row">
                    <input type="checkbox" checked={assumptions.budget_200_enabled} onChange={(e) => setAssumptions({ ...assumptions, budget_200_enabled: e.target.checked })} />
                    <strong>{assumptions.budget_200_enabled ? 'Activé · ×1,15' : 'Désactivé · ×1'}</strong>
                  </div>
                  <small>Bonus de productivité technologique à 200 % de financement.</small>
                </label>
              </div>
            </fieldset>
          </section>

          <div className="form-actions">
            <button className="primary-button" type="button" disabled={saving || !scenarioId || !settingsValid} onClick={() => void savePlayerAssumptions()}>
              <Save size={16} /> {saving ? 'Enregistrement…' : 'Enregistrer la configuration'}
            </button>
            <button className="secondary-button" type="button" disabled={saving || !scenarioId} onClick={restoreDefaultSettings}>
              <RotateCcw size={16} /> Valeurs par défaut
            </button>
            {detail.player_settings?.updated_at && (
              <span className="field-note">
                Modifié le {new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(detail.player_settings.updated_at))}
              </span>
            )}
          </div>
        </section>

      </>}
    </section>
    {selectedPlayerId && !historyReady && <section ref={historyTriggerRef} className="panel page-panel history-lazy-prompt">
      <div><h3>Historique et graphiques</h3><p>{loadingHistory ? 'Calcul de l’historique en cours…' : 'Les historiques sont préparés en arrière-plan après le chargement de la Vue générale ; une fiche ouverte avant la fin du calcul passe en priorité.'}</p></div>
      <button className="secondary-button" type="button" disabled={loadingHistory} onClick={() => setHistoryRequestedKey(historyRequestKey)}>{loadingHistory ? 'Chargement…' : 'Charger l’historique'}</button>
    </section>}
    {historyReady && historyError && <section className="panel page-panel"><p className="notice notice--error" role="alert">{historyError}</p><button className="secondary-button" type="button" onClick={() => {
      void retryPlayerHistory(selectedPlayerId, scenarioId || undefined).then(() => {
        setHistoryError(null)
        setHistoryLoadedKey('')
        setHistoryRequestedKey(historyRequestKey)
      }).catch((retryError: unknown) => {
        setHistoryError(retryError instanceof Error ? retryError.message : 'Impossible de relancer le calcul historique.')
      })
    }}>Réessayer</button></section>}
    {detailsReady && historyReady && orderedHistory.length > 0 && <Suspense fallback={<section className="panel page-panel"><p className="page-message">Préparation des graphiques historiques…</p></section>}><PlayerHistoryCharts history={orderedHistory} playerName={selectedPlayerName} selectedTurn={selectedTurn} scenarioName={scenarios.find((scenario) => String(scenario.scenario_id) === scenarioId)?.scenario_name ?? 'scénario par défaut'} /></Suspense>}
    {success && <p className="notice notice--success" role="status">{success}</p>}
    {historyReady && history.length === 0 && !historyError && selectedPlayerId && <section className="panel page-panel"><p className="page-message">Aucun historique de calcul n’est disponible pour ce joueur.</p></section>}
  </div>
}
