/**
 * Declared chart content: the plugin-owned `chart_spec.json` sidecar.
 *
 * Agents write this file next to `config.json` (through Vibe-Trading's
 * `write_file`) so the chart can draw the indicators, drawings and derived
 * series the strategy actually uses. The backtest engine ignores it (verified:
 * an extra file does not change the run), it never touches `signal_engine.py`,
 * and it does not change the strategy hash — historical runs without the file
 * simply fall back to source inference. The source-literal `CHART_INDICATORS`
 * form remains supported as a compatibility path; both forms share the same
 * normalizer.
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'

import type { ChartIndicator, ChartIndicatorInput } from './types.js'

/** Sidecar filename at the run-directory root. */
export const CHART_SPEC_FILE = 'chart_spec.json'

/** Upper bound on plotted declarations; the chart cannot draw more usefully. */
export const MAX_DECLARED_INDICATORS = 8
export const MAX_CHART_ANNOTATIONS = 40
export const MAX_CHART_SERIES = 3

const MAX_SPEC_BYTES = 128 * 1024
const WINDOW_MAX = 500
const KINDS: ReadonlyArray<ChartIndicator['kind']> = [
  'ma',
  'ema',
  'boll',
  'macd',
  'rsi',
  'kdj',
  'momentum',
  'volatility',
  'atr',
]
const GENERIC_KINDS: ReadonlyArray<ChartIndicator['kind']> = ['ma', 'ema', 'boll', 'momentum', 'volatility']
const BASE_SOURCES = ['close', 'open', 'high', 'low', 'volume', 'returns'] as const
type BaseSource = (typeof BASE_SOURCES)[number]

/** Result of reading one sidecar; `present` distinguishes missing from invalid. */
export interface ChartSpecFile {
  present: boolean
  /** Fatal file-level reason (JSON/schema/top-level shape). */
  error: string | null
  /** Non-fatal issues (some entries skipped, optional sections ignored). */
  warnings: string[]
  /** `null` when the file does not declare indicators (fall back to source inference). */
  indicators: ChartIndicator[] | null
  /** Raw annotation entries; validated against bars in `annotations.ts`. */
  annotations: unknown[]
  /** Raw custom-series entries; validated and computed in `series.ts`. */
  series: unknown[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isKind(value: string): value is ChartIndicator['kind'] {
  return (KINDS as readonly string[]).includes(value)
}

function isGenericKind(kind: ChartIndicator['kind']): boolean {
  return (GENERIC_KINDS as readonly string[]).includes(kind)
}

function defaultWindow(kind: ChartIndicator['kind']): number {
  switch (kind) {
    case 'rsi':
    case 'atr':
      return 14
    case 'boll':
    case 'ma':
    case 'ema':
    case 'volatility':
      return 20
    case 'kdj':
    case 'momentum':
      return 9
    default:
      return 1
  }
}

function paneOf(kind: ChartIndicator['kind']): 'overlay' | 'separate' {
  return kind === 'ma' || kind === 'ema' || kind === 'boll' ? 'overlay' : 'separate'
}

function labelOf(kind: ChartIndicator['kind'], window: number): string {
  switch (kind) {
    case 'ma':
      return `MA${window}`
    case 'ema':
      return `EMA${window}`
    case 'momentum':
      return `动量${window}`
    case 'volatility':
      return `波动率${window}`
    case 'rsi':
      return `RSI${window}`
    case 'atr':
      return `ATR${window}`
    case 'kdj':
      return `KDJ(${window},3,3)`
    case 'boll':
      return `BOLL(${window},2)`
    case 'macd':
      return 'MACD(12,26,9)'
  }
}

function defaultsFor(kind: ChartIndicator['kind']): Record<string, number> | undefined {
  if (kind === 'macd') return { fast: 12, slow: 26, signal: 9 }
  if (kind === 'kdj') return { n: 9, k: 3, d: 3 }
  if (kind === 'boll') return { width: 2 }
  return undefined
}

function normalizeParams(
  kind: ChartIndicator['kind'],
  raw: unknown,
  window: number,
): Record<string, number> | undefined {
  if (isRecord(raw)) {
    const params: Record<string, number> = {}
    for (const [key, value] of Object.entries(raw)) {
      const parsed = Number(value)
      if (Number.isFinite(parsed)) params[key] = parsed
    }
    if (Object.keys(params).length > 0) return params
  }
  const defaults = defaultsFor(kind)
  if (defaults === undefined) return undefined
  return kind === 'kdj' ? { n: window, k: 3, d: 3 } : defaults
}

/** Parse the declaration's `source` field into an indicator input. */
function normalizeInput(raw: unknown): ChartIndicatorInput | null | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const value = raw.trim().toLowerCase()
    if (value === '' || value === 'close') return undefined
    if ((BASE_SOURCES as readonly string[]).includes(value)) return value as BaseSource
    return null
  }
  if (isRecord(raw)) {
    const recipe = String(raw.recipe ?? '').trim()
    const window = Number(raw.window)
    if (recipe === 'zscore_cumsum' && Number.isFinite(window) && window >= 1 && window <= WINDOW_MAX) {
      return { recipe: 'zscore_cumsum', window: Math.floor(window) }
    }
  }
  return null
}

function inputSuffix(input: ChartIndicatorInput | undefined): string {
  if (input === undefined) return ''
  if (typeof input === 'string') return input === 'close' ? '' : `·${input}`
  return `·z(${input.window})`
}

/** Stable id from kind/window/params/input; shared by inference and declarations. */
function idOf(
  kind: string,
  window: number | undefined,
  params: Record<string, number> | undefined,
  input: ChartIndicatorInput | undefined,
): string {
  let id = kind
  if (params !== undefined) {
    const suffix = Object.keys(params)
      .sort()
      .map((key) => `${key}${params[key]}`)
      .join('-')
    id = `${kind}:${suffix}`
  } else if (window !== undefined) {
    id = `${kind}:${window}`
  }
  if (input === undefined) return id
  if (typeof input === 'string') return `${id}@${input}`
  return `${id}@${input.recipe}:${input.window}`
}

function normalizeEntry(entry: unknown): ChartIndicator | null {
  if (!isRecord(entry)) return null
  const kind = String(entry.kind ?? '').toLowerCase()
  if (!isKind(kind)) return null
  const rawWindow = entry.window ?? entry.lookback ?? entry.period
  const hasWindow = rawWindow !== undefined && rawWindow !== null && rawWindow !== ''
  const parsedWindow = Number(rawWindow)
  if (hasWindow && (!Number.isFinite(parsedWindow) || parsedWindow < 1 || parsedWindow > WINDOW_MAX)) return null
  const window = hasWindow ? Math.floor(parsedWindow) : defaultWindow(kind)
  const parsedInput = normalizeInput(entry.source)
  if (parsedInput === null) return null
  const input = isGenericKind(kind) ? parsedInput : undefined
  const params = normalizeParams(kind, entry.params, window)
  const label = typeof entry.label === 'string' && entry.label.trim() !== ''
    ? entry.label.trim().slice(0, 40)
    : `${labelOf(kind, window)}${inputSuffix(input)}`
  const indicator: ChartIndicator = {
    id: idOf(kind, window, params, input),
    kind,
    label,
    window,
    pane: input === undefined ? paneOf(kind) : 'separate',
    source: 'declared',
  }
  if (params !== undefined) indicator.params = params
  if (input !== undefined) indicator.input = input
  return indicator
}

/**
 * Normalize a declared indicator list (JSON sidecar or parsed Python literal).
 * Invalid entries are skipped so one typo cannot hide the whole declaration.
 */
export function normalizeDeclaredIndicators(entries: unknown): {
  indicators: ChartIndicator[]
  skipped: number
} {
  if (!Array.isArray(entries)) return { indicators: [], skipped: 0 }
  const indicators: ChartIndicator[] = []
  let skipped = 0
  for (const entry of entries.slice(0, MAX_DECLARED_INDICATORS)) {
    const indicator = normalizeEntry(entry)
    if (indicator === null) {
      skipped += 1
      continue
    }
    if (!indicators.some((existing) => existing.id === indicator.id)) indicators.push(indicator)
  }
  return { indicators, skipped }
}

/** Read and validate `<runDir>/chart_spec.json`. */
export async function readChartSpec(runDir: string): Promise<ChartSpecFile> {
  const file = path.join(runDir, CHART_SPEC_FILE)
  let text: string
  try {
    text = await fsp.readFile(file, 'utf8')
  } catch {
    return { present: false, error: null, warnings: [], indicators: null, annotations: [], series: [] }
  }
  if (text.length > MAX_SPEC_BYTES) {
    return { present: true, error: `${CHART_SPEC_FILE} 超过 ${MAX_SPEC_BYTES} 字节`, warnings: [], indicators: null, annotations: [], series: [] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { present: true, error: `${CHART_SPEC_FILE} 不是合法 JSON`, warnings: [], indicators: null, annotations: [], series: [] }
  }
  if (!isRecord(parsed)) {
    return { present: true, error: `${CHART_SPEC_FILE} 顶层必须是对象`, warnings: [], indicators: null, annotations: [], series: [] }
  }
  if (parsed.schema !== undefined && parsed.schema !== 1) {
    return { present: true, error: `${CHART_SPEC_FILE} 的 schema 只支持 1`, warnings: [], indicators: null, annotations: [], series: [] }
  }

  const warnings: string[] = []
  let indicators: ChartIndicator[] | null = null
  if (parsed.indicators !== undefined) {
    if (!Array.isArray(parsed.indicators)) {
      warnings.push(`${CHART_SPEC_FILE} 的 indicators 不是数组，已回退到源码推断`)
    } else {
      const normalized = normalizeDeclaredIndicators(parsed.indicators)
      if (parsed.indicators.length > 0 && normalized.indicators.length === 0) {
        warnings.push(`${CHART_SPEC_FILE} 的 indicators 没有可用条目，已回退到源码推断`)
      } else {
        indicators = normalized.indicators
        if (normalized.skipped > 0) {
          warnings.push(`${CHART_SPEC_FILE} 有 ${normalized.skipped} 条指标被忽略（kind/source/window 不合法）`)
        }
      }
    }
  }

  let annotations: unknown[] = []
  if (parsed.annotations !== undefined) {
    if (Array.isArray(parsed.annotations)) annotations = parsed.annotations.slice(0, MAX_CHART_ANNOTATIONS)
    else warnings.push(`${CHART_SPEC_FILE} 的 annotations 不是数组，已忽略`)
  }

  let series: unknown[] = []
  if (parsed.series !== undefined) {
    if (Array.isArray(parsed.series)) series = parsed.series.slice(0, MAX_CHART_SERIES)
    else warnings.push(`${CHART_SPEC_FILE} 的 series 不是数组，已忽略`)
  }

  return { present: true, error: null, warnings, indicators, annotations, series }
}
