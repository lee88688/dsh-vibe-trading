/**
 * Pure chart model helpers shared by the React panel and the imperative
 * lightweight-charts mount.
 *
 * Nothing in this module touches React, the DOM or lightweight-charts, so the
 * decisions that are easy to get wrong (canonical `ChartTime` formatting, the
 * effective symbol, sub-indicator selection, palette-derived colors) can be
 * unit-tested directly under Node.
 */
import type {
  ChartBar,
  ChartIndicator,
  ChartPayload,
  ChartSpec,
  ChartTime,
  ChartTrade,
} from '../../src/lib/chart/types.ts'

export type { ChartTime }
export type { ChartBar, ChartIndicator, ChartPayload, ChartSpec, ChartTrade }

/** Zoom presets: trading-day counts approximated over the selected series. */
export type RangeKey = '1M' | '3M' | '6M' | '1Y' | 'ALL'

export const RANGE_BARS: Record<RangeKey, number> = {
  '1M': 22,
  '3M': 63,
  '6M': 126,
  '1Y': 252,
  ALL: Number.POSITIVE_INFINITY,
}

/** One drawdown episode selected in the table, zoomed to on the chart. */
export interface ChartFocus {
  start: ChartTime
  end: ChartTime
  nonce: number
}

/** Sub-pane kind when no declared/separate indicator provides one. */
export type SubKind = ChartIndicator['kind'] | 'volume'

/** True for a canonical chart time (daily date string or UTC epoch seconds). */
export function isChartTime(value: unknown): value is ChartTime {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

/**
 * Format a canonical chart time for tables and tooltips.
 *
 * Daily payloads carry `YYYY-MM-DD` strings and are shown verbatim. Intraday
 * payloads use UTC epoch seconds; they are rendered in UTC (`YYYY-MM-DD HH:mm`,
 * with `:ss` only when non-zero) so a pure-date trade mapped to the day's first
 * bar never shifts across a local-midnight boundary.
 */
export function formatChartTime(time: ChartTime | null | undefined): string {
  if (typeof time === 'number') {
    if (!Number.isFinite(time)) return '—'
    const date = new Date(time * 1000)
    if (Number.isNaN(date.getTime())) return '—'
    const pad = (value: number): string => String(value).padStart(2, '0')
    const base =
      `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
      `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
    return date.getUTCSeconds() === 0 ? base : `${base}:${pad(date.getUTCSeconds())}`
  }
  if (typeof time === 'string') return time
  return '—'
}

/**
 * Symbol the panel and chart use before the user picks one: the first run code
 * that actually has a price series, otherwise the first available symbol.
 */
export function effectiveSymbol(payload: Pick<ChartPayload, 'run' | 'symbols'>): string {
  const symbols = Array.isArray(payload.symbols) ? payload.symbols : []
  const codes = Array.isArray(payload.run?.codes) ? payload.run.codes : []
  const preferred = codes[0]
  if (typeof preferred === 'string' && symbols.some((entry) => entry.code === preferred)) return preferred
  return symbols[0]?.code ?? ''
}

/**
 * Whether the payload's canonical time axis is numeric (intraday UTC epoch
 * seconds) and therefore needs `timeScale.timeVisible` on the chart.
 */
export function usesNumericTime(
  payload: Pick<ChartPayload, 'symbols' | 'equity' | 'trades' | 'weights' | 'annotations' | 'series'>,
  symbol?: string,
): boolean {
  const isNumber = (value: unknown): boolean => typeof value === 'number'
  const bars = payload.symbols?.find((entry) => entry.code === symbol)?.bars ?? payload.symbols?.[0]?.bars ?? []
  if (bars.some((bar) => isNumber(bar?.[0]))) return true
  if (payload.equity?.dates?.some(isNumber) === true) return true
  if (payload.trades?.some((trade) => isNumber(trade?.time)) === true) return true
  if (payload.weights?.dates?.some(isNumber) === true) return true
  if (payload.series?.some((entry) => entry.points?.some((point) => isNumber(point?.time))) === true) return true
  for (const annotation of payload.annotations ?? []) {
    if (isNumber((annotation as any)?.time) || isNumber((annotation as any)?.from?.time) || isNumber((annotation as any)?.to?.time)) {
      return true
    }
  }
  return false
}

/** Convert `#rgb` / `#rrggbb` / `rgb()` colors to `rgba(..., alpha)` for canvas fills. */
export function alphaColor(color: string, alpha: number): string {
  const safeAlpha = Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : 0
  const fallback = `rgba(127, 127, 127, ${safeAlpha})`
  if (typeof color !== 'string') return fallback
  const value = color.trim()
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value)
  if (hex !== null) {
    let digits = hex[1]!
    if (digits.length === 3) {
      digits = digits
        .split('')
        .map((digit) => digit + digit)
        .join('')
    }
    const red = Number.parseInt(digits.slice(0, 2), 16)
    const green = Number.parseInt(digits.slice(2, 4), 16)
    const blue = Number.parseInt(digits.slice(4, 6), 16)
    return `rgba(${red}, ${green}, ${blue}, ${safeAlpha})`
  }
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(value)
  if (rgb !== null) {
    return `rgba(${Math.round(Number(rgb[1]))}, ${Math.round(Number(rgb[2]))}, ${Math.round(Number(rgb[3]))}, ${safeAlpha})`
  }
  return fallback
}

/* ------------------------------------------------------------------------- */
/* Sub-indicator selection                                                    */
/* ------------------------------------------------------------------------- */

/** Kinds `subSeries` can compute as a separate pane (plus `volume`). */
export const SUB_KINDS: ChartIndicator['kind'][] = ['momentum', 'volatility', 'rsi', 'macd', 'kdj', 'atr']

/** Fallback sub-pane entries when the spec declares no separate indicator. */
export const SUB_FALLBACKS: Array<{ kind: SubKind; label: string }> = [
  { kind: 'volume', label: '成交量' },
  { kind: 'momentum', label: '动量' },
  { kind: 'volatility', label: '波动率' },
  { kind: 'rsi', label: 'RSI' },
  { kind: 'macd', label: 'MACD' },
  { kind: 'kdj', label: 'KDJ' },
  { kind: 'atr', label: 'ATR' },
]

export interface SubOption {
  value: string
  label: string
}

export type SubSelection =
  | { type: 'volume' }
  | { type: 'indicator'; id: string }
  | { type: 'kind'; kind: ChartIndicator['kind'] }

export const VOLUME_SUB_VALUE = 'volume'

export function indicatorSubValue(id: string): string {
  return `indicator:${id}`
}

export function kindSubValue(kind: ChartIndicator['kind']): string {
  return `kind:${kind}`
}

/** Parse a select value; indicator ids may contain `:` themselves. */
export function parseSubValue(value: unknown): SubSelection | null {
  if (value === VOLUME_SUB_VALUE) return { type: 'volume' }
  if (typeof value !== 'string') return null
  if (value.startsWith('indicator:')) {
    const id = value.slice('indicator:'.length)
    return id === '' ? null : { type: 'indicator', id }
  }
  if (value.startsWith('kind:')) {
    const kind = value.slice('kind:'.length) as ChartIndicator['kind']
    return SUB_KINDS.includes(kind) ? { type: 'kind', kind } : null
  }
  return null
}

/**
 * Dropdown entries: every separate-pane indicator computed on close (keyed by
 * its unique id, so same-kind indicators with different windows stay distinct),
 * followed by the built-in fallback kinds that no indicator covers.
 */
export function buildSubOptions(spec: ChartSpec | null | undefined): SubOption[] {
  const indicators = Array.isArray(spec?.indicators) ? spec.indicators : []
  const options: SubOption[] = []
  const seen = new Set<string>()
  for (const indicator of indicators) {
    if (indicator.pane !== 'separate' || indicator.input !== undefined) continue
    const value = indicatorSubValue(indicator.id)
    if (seen.has(value)) continue
    seen.add(value)
    options.push({ value, label: indicator.label || indicator.kind })
  }
  const covered = new Set(indicators.map((indicator) => indicator.kind))
  for (const fallback of SUB_FALLBACKS) {
    if (fallback.kind !== 'volume' && covered.has(fallback.kind)) continue
    const value = fallback.kind === 'volume' ? VOLUME_SUB_VALUE : kindSubValue(fallback.kind)
    if (seen.has(value)) continue
    seen.add(value)
    options.push({ value, label: fallback.label })
  }
  return options
}

/** Initial sub-pane selection for a freshly loaded payload. */
export function initialSubValue(spec: ChartSpec | null | undefined): string {
  return buildSubOptions(spec)[0]?.value ?? VOLUME_SUB_VALUE
}

/* ------------------------------------------------------------------------- */
/* Effective indicator parameters                                             */
/* ------------------------------------------------------------------------- */

export interface EffectiveIndicator {
  kind: ChartIndicator['kind']
  window?: number
  width?: number
  fast?: number
  slow?: number
  signal?: number
  n?: number
  k?: number
  d?: number
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function clampInt(value: unknown, fallback: number): number {
  const number = finiteNumber(value)
  if (number === undefined) return fallback
  return Math.min(500, Math.max(1, Math.floor(number)))
}

function clampWidth(value: unknown): number {
  const number = finiteNumber(value)
  if (number === undefined || number <= 0) return 2
  return Math.min(10, number)
}

/**
 * Effective, client-side-clamped parameters for an indicator or bare kind.
 * The host validates declared specs, but the chart still defends itself so a
 * malformed payload can never produce NaN lines or an unbounded KDJ loop.
 */
export function effectiveIndicator(indicator: ChartIndicator | undefined, kind?: ChartIndicator['kind']): EffectiveIndicator {
  const resolvedKind = indicator?.kind ?? kind ?? 'ma'
  const raw: Record<string, number> = { ...(indicator?.params ?? {}) }
  const windowValue = finiteNumber(indicator?.window) ?? finiteNumber(raw.window)
  switch (resolvedKind) {
    case 'ma':
    case 'ema':
      return { kind: resolvedKind, window: clampInt(windowValue, 20) }
    case 'boll':
      return { kind: resolvedKind, window: clampInt(windowValue, 20), width: clampWidth(raw.width) }
    case 'macd':
      return {
        kind: resolvedKind,
        fast: clampInt(raw.fast, 12),
        slow: clampInt(raw.slow, 26),
        signal: clampInt(raw.signal, 9),
      }
    case 'kdj':
      return {
        kind: resolvedKind,
        n: clampInt(raw.n ?? windowValue, 9),
        k: clampInt(raw.k, 3),
        d: clampInt(raw.d, 3),
      }
    case 'momentum':
      return { kind: resolvedKind, window: clampInt(windowValue, 21) }
    case 'volatility':
      return { kind: resolvedKind, window: clampInt(windowValue, 20) }
    case 'rsi':
    case 'atr':
      return { kind: resolvedKind, window: clampInt(windowValue, 14) }
    default:
      return { kind: resolvedKind, window: clampInt(windowValue, 20) }
  }
}

/** Indicator copy with effective parameters filled in (for `overlaySeries`). */
export function normalizedIndicator(indicator: ChartIndicator): ChartIndicator {
  const effective = effectiveIndicator(indicator)
  const params: Record<string, number> = {}
  for (const [key, value] of Object.entries(effective)) {
    if (key !== 'kind' && typeof value === 'number') params[key] = value
  }
  return {
    ...indicator,
    window: effective.window ?? indicator.window,
    params,
  }
}

export type SubPanePlan =
  | { mode: 'volume' }
  | { mode: 'indicator'; indicator: ChartIndicator; effective: EffectiveIndicator }
  | { mode: 'kind'; kind: ChartIndicator['kind']; effective: EffectiveIndicator }

/** Resolve the sub-pane dropdown value against the current spec. */
export function resolveSubSelection(spec: ChartSpec | null | undefined, value: unknown): SubPanePlan {
  const parsed = parseSubValue(value)
  if (parsed?.type === 'indicator') {
    const indicators = Array.isArray(spec?.indicators) ? spec.indicators : []
    const indicator = indicators.find((entry) => entry.id === parsed.id)
    if (indicator !== undefined) return { mode: 'indicator', indicator, effective: effectiveIndicator(indicator) }
    return { mode: 'volume' }
  }
  if (parsed?.type === 'kind') return { mode: 'kind', kind: parsed.kind, effective: effectiveIndicator(undefined, parsed.kind) }
  return { mode: 'volume' }
}

/* ------------------------------------------------------------------------- */
/* Series / markers / layout                                                  */
/* ------------------------------------------------------------------------- */

/** Bar time identity set used to drop trades that have no matching bar. */
export function barTimes(bars: ChartBar[]): Set<ChartTime> {
  return new Set(bars.map((bar) => bar[0]))
}

export interface MarkerColors {
  up: string
  down: string
}

export interface ChartMarker {
  time: ChartTime
  position: 'belowBar' | 'aboveBar'
  color: string
  shape: 'arrowUp' | 'arrowDown'
  text: string
}

/** Trade markers for the selected symbol's bars (palette-derived colors). */
export function markersFor(trades: ChartTrade[], times: Set<ChartTime>, colors: MarkerColors): ChartMarker[] {
  return trades
    .filter((trade) => times.has(trade.time))
    .map((trade) => {
      const buy = trade.side === 'buy'
      const pnl = typeof trade.pnl === 'number' && Number.isFinite(trade.pnl) ? ` ${trade.pnl.toFixed(0)}` : ''
      return {
        time: trade.time,
        position: buy ? ('belowBar' as const) : ('aboveBar' as const),
        color: buy ? colors.up : colors.down,
        shape: buy ? ('arrowUp' as const) : ('arrowDown' as const),
        text: `${buy ? 'B' : 'S'}${trade.event === 'exit' ? pnl : ''}`,
      }
    })
}

/** Base pane heights in LWC pane order: price, sub, weights, equity, drawdown. */
export interface PaneLayout {
  heights: number[]
  totalHeight: number
}

/**
 * Pane stack for one chart: 5 base panes (the weights pane shrinks when the run
 * has no weights) plus one pane per custom series and derived indicator.
 */
export function buildPaneLayout(
  payload: Pick<ChartPayload, 'weights' | 'series' | 'spec'>,
  symbol: string,
): PaneLayout {
  const weightDates = payload.weights?.dates ?? []
  const visibleSeries = (payload.series ?? []).filter((entry) => entry.symbol === symbol)
  const derivedIndicators = (payload.spec?.indicators ?? []).filter(
    (entry) => entry.pane === 'separate' && entry.input !== undefined,
  )
  const heights = [300, 110, weightDates.length > 0 ? 90 : 48, 130, 100]
  for (let index = 0; index < visibleSeries.length; index += 1) heights.push(100)
  for (let index = 0; index < derivedIndicators.length; index += 1) heights.push(80)
  return { heights, totalHeight: heights.reduce((sum, height) => sum + height, 0) }
}

/** Visible logical range for a zoom preset; `null` means fit all bars. */
export function logicalRangeFor(bars: ChartBar[], range: RangeKey): { from: number; to: number } | null {
  const count = bars.length
  const visible = RANGE_BARS[range] ?? Number.POSITIVE_INFINITY
  if (visible === Number.POSITIVE_INFINITY || visible >= count || count === 0) return null
  return { from: count - visible, to: count - 1 }
}
