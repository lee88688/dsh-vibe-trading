/**
 * Wire contract for the backtest chart route and the browser chart tab.
 *
 * The host reads a run directory's CSV/JSON artifacts (no Vibe-Trading internals,
 * no patch), normalizes them into this JSON, and serves it over the carrier-neutral
 * `/api` exact route. The client only draws; indicator series are computed from
 * the bars in the browser, so the payload stays raw and compact.
 */

/** Schema version of the payload; bump when a field's meaning changes. */
export const CHART_SCHEMA_VERSION = 1

/** Exact Fetch route registered on `ctx.connection.fetch` (absolute, below `/api`). */
export const CHART_ROUTE_PATH = '/api/vibe-trading.backtest'

/** Document-relative form the browser fetches (keeps mounts/desktop carriers working). */
export const CHART_ROUTE_RELATIVE = 'api/vibe-trading.backtest'

/** Query parameter carrying the run key (relative path under the runs root). */
export const CHART_RUN_PARAM = 'run'

/** Resource address scheme for the right-Sidebar tab. */
export const CHART_RESOURCE_TYPE = 'vibe-trading-backtest'

/** One OHLCV bar: `[date, open, high, low, close, volume]`. */
export type ChartBar = [string, number, number, number, number, number]

/** One executed trade (entry and exit rows from `artifacts/trades.csv`). */
export interface ChartTrade {
  time: string
  code: string
  side: 'buy' | 'sell'
  price: number | null
  qty: number | null
  event: string
  pnl: number | null
  returnPct: number | null
  reason: string
  holdingBars: number | null
}

/** A rebalance event from `artifacts/rebalance_notes.json`. */
export interface ChartRebalance {
  date: string
  turnover: number | null
  entries: Array<{ code: string; weight: number }>
  exits: Array<{ code: string; weight: number }>
  /** Largest weight changes recorded for the rebalance, when present. */
  topMoves?: Array<{ code: string; from: number | null; to: number | null; delta: number | null }>
}

/** Per-date target/actual weights, aligned by the artifact row order. */
export interface ChartWeights {
  dates: string[]
  actual: Record<string, number[]>
  target: Record<string, number[]>
}

/** Portfolio series; every array has the same length as `dates`. */
export interface ChartEquity {
  dates: string[]
  equity: number[]
  drawdown: number[]
  benchmark: Array<number | null>
  ret: Array<number | null>
  activeRet: Array<number | null>
}

/** Computation input for an indicator: base OHLCV series or a verified recipe. */
export type ChartIndicatorInput =
  | 'close'
  | 'open'
  | 'high'
  | 'low'
  | 'volume'
  | 'returns'
  | { recipe: 'zscore_cumsum'; window: number }

/** Indicator the strategy appears to use, inferred from `code/signal_engine.py`. */
export interface ChartIndicator {
  /** Stable id (`kind:window`), used for toggles. */
  id: string
  kind:
    | 'ma'
    | 'ema'
    | 'boll'
    | 'macd'
    | 'rsi'
    | 'kdj'
    | 'momentum'
    | 'volatility'
    | 'atr'
  label: string
  /** Primary window, when the kind has one. */
  window?: number
  /** Extra parameters (boll width, macd fast/slow/signal, kdj n/k/d...). */
  params?: Record<string, number>
  /** Overlay on the price pane, or its own sub-pane. */
  pane: 'overlay' | 'separate'
  /** Computation input; omitted means the bar close. */
  input?: ChartIndicatorInput
  /** How the indicator entered the spec. */
  source: 'inferred' | 'declared' | 'default'
  /**
   * Named indicator recognized only as an identifier: the series uses the
   * library's default parameters, not the strategy's own formula, so the chart
   * labels it as a reference.
   */
  approx?: boolean
  /** Source evidence, when the analyzer recognized a concrete expression. */
  evidence?: { line: number; text: string }
}

/** Indicator spec attached to the payload. */
export interface ChartSpec {
  mode: 'declared' | 'inferred' | 'default'
  indicators: ChartIndicator[]
  /** `code/signal_engine.py` when readable. */
  strategyFile: string | null
  /** Declaration transport, when `mode` is `declared`. */
  declaredIn?: 'chart_spec.json' | 'signal_engine.py'
}

/** Semantic color for an annotation; the client maps it to the live theme. */
export type ChartAnnotationTone = 'accent' | 'warn' | 'success' | 'muted'

/** Stroke pattern for a line or box border. */
export type ChartAnnotationLineStyle = 'solid' | 'dashed' | 'dotted'

/** One time/price anchor on a symbol's price pane. */
export interface ChartAnchor {
  time: string
  price: number
}

interface ChartAnnotationBase {
  symbol: string
  label?: string
  tone?: ChartAnnotationTone
  lineStyle?: ChartAnnotationLineStyle
  width?: 1 | 2
}

/** Horizontal/vertical line, segment or right-extending ray. */
export interface ChartLineAnnotation extends ChartAnnotationBase {
  type: 'line'
  mode: 'horizontal' | 'vertical' | 'segment'
  price?: number
  time?: string
  from?: ChartAnchor
  to?: ChartAnchor
  extend?: 'none' | 'right'
}

/** A price/time rectangle. */
export interface ChartBoxAnnotation extends ChartAnnotationBase {
  type: 'box'
  from: ChartAnchor
  to: ChartAnchor
}

/** A single event marker: arrow, dot, square, or a text label. */
export interface ChartPointAnnotation extends ChartAnnotationBase {
  type: 'point'
  time: string
  price: number
  icon?: 'arrowUp' | 'arrowDown' | 'circle' | 'square' | 'none'
}

/** Agent-declared drawing on the price pane of one symbol. */
export type ChartAnnotation = ChartLineAnnotation | ChartBoxAnnotation | ChartPointAnnotation

/** One point of a host-recomputed custom series. */
export interface ChartSeriesPoint {
  time: string
  value: number
}

/** A verified custom series computed by the host from a whitelisted recipe. */
export interface ChartCustomSeries {
  id: string
  label: string
  symbol: string
  pane: 'separate'
  source: { recipe: 'zscore_cumsum'; window: number }
  points: ChartSeriesPoint[]
}

/** Column whitelist of `artifacts/metrics.csv` we expose as model-readable scalars. */
export interface ChartMetrics {
  [key: string]: number | string | null
}

/** Run metadata shown in the chart header. */
export interface ChartRunMeta {
  key: string
  title: string
  codes: string[]
  start: string
  evaluationStart: string | null
  end: string
  interval: string
  source: string
  initialCash: number | null
  status: string
  generatedAt: string | null
  warnings: string[]
}

/** Quality verdict for a run directory (partial runs must be visible as such). */
export interface ChartQuality {
  status: 'ok' | 'partial' | 'invalid'
  missing: string[]
  notes: string[]
}

/** Successful payload. */
export interface ChartPayload {
  schema: number
  ok: true
  run: ChartRunMeta
  metrics: ChartMetrics
  structured: unknown
  risk: unknown
  symbols: Array<{ code: string; bars: ChartBar[] }>
  trades: ChartTrade[]
  weights: ChartWeights
  rebalances: ChartRebalance[]
  equity: ChartEquity
  spec: ChartSpec
  /** Declared drawings for the price pane, grouped by symbol. */
  annotations: ChartAnnotation[]
  /** Host-recomputed custom series, each drawn in its own pane. */
  series: ChartCustomSeries[]
  quality: ChartQuality
}

/** Failure payload (always JSON, never an HTML error page). */
export interface ChartErrorPayload {
  schema: number
  ok: false
  error: { code: string; message: string }
}

/** Result of reading one run; `ok:false` carries a user-facing reason. */
export type ChartResult = ChartPayload | ChartErrorPayload
