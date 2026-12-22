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
 *
 * Parameters are validated per indicator kind and the label/id are derived from
 * the *effective* parameters (defaults included), so a declaration cannot claim
 * `KDJ(9,3,3)` while computing with different numbers and two BOLL lines with
 * different windows never collide on one id.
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

export const MAX_SPEC_BYTES = 128 * 1024
const WINDOW_MIN = 1
const WINDOW_MAX = 500
const PARAM_INT_MIN = 1
const PARAM_INT_MAX = 500
const BOLL_WIDTH_MIN = 0
const BOLL_WIDTH_MAX = 10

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

/** Per-kind parameter whitelist; anything else is a declaration error. */
const PARAM_RULES: Partial<
  Record<ChartIndicator['kind'], Record<string, { integer: boolean; min: number; max: number; exclusiveMin?: boolean }>>
> = {
  boll: { width: { integer: false, min: BOLL_WIDTH_MIN, max: BOLL_WIDTH_MAX, exclusiveMin: true } },
  macd: {
    fast: { integer: true, min: PARAM_INT_MIN, max: PARAM_INT_MAX },
    slow: { integer: true, min: PARAM_INT_MIN, max: PARAM_INT_MAX },
    signal: { integer: true, min: PARAM_INT_MIN, max: PARAM_INT_MAX },
  },
  kdj: {
    n: { integer: true, min: PARAM_INT_MIN, max: PARAM_INT_MAX },
    k: { integer: true, min: PARAM_INT_MIN, max: PARAM_INT_MAX },
    d: { integer: true, min: PARAM_INT_MIN, max: PARAM_INT_MAX },
  },
}

/** Result of reading one sidecar; `present` distinguishes missing from invalid. */
export interface ChartSpecFile {
  present: boolean
  /** Fatal file-level reason (JSON/schema/top-level shape). */
  error: string | null
  /** Non-fatal issues (some entries skipped, optional sections ignored, caps hit). */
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

/** Parse a numeric parameter cell; booleans/null/blank strings are rejected. */
function numericParam(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** Effective defaults for a parameterized kind. */
function defaultsFor(kind: ChartIndicator['kind'], window: number): Record<string, number> | undefined {
  if (kind === 'macd') return { fast: 12, slow: 26, signal: 9 }
  if (kind === 'kdj') return { n: window, k: 3, d: 3 }
  if (kind === 'boll') return { width: 2 }
  return undefined
}

type ParamsResult = { ok: true; params: Record<string, number> | undefined } | { ok: false; reason: string }

function normalizeParams(kind: ChartIndicator['kind'], raw: unknown, window: number): ParamsResult {
  const rules = PARAM_RULES[kind]
  if (raw === undefined || raw === null) return { ok: true, params: defaultsFor(kind, window) }
  if (!isRecord(raw)) return { ok: false, reason: 'params 必须是对象' }
  if (rules === undefined) {
    if (Object.keys(raw).length > 0) {
      return { ok: false, reason: `params 不支持 ${kind}（只有 boll/macd/kdj 可以带参数）` }
    }
    return { ok: true, params: undefined }
  }
  const params: Record<string, number> = { ...defaultsFor(kind, window) }
  const allowed = Object.keys(rules)
  for (const [key, value] of Object.entries(raw)) {
    const rule = rules[key]
    if (rule === undefined) {
      return { ok: false, reason: `params 含不支持的键 ${key}（${kind} 只支持 ${allowed.join('/')}）` }
    }
    const parsed = numericParam(value)
    if (parsed === null) return { ok: false, reason: `params.${key} 必须是数字` }
    if (rule.integer && !Number.isInteger(parsed)) {
      return { ok: false, reason: `params.${key} 必须是 ${rule.min}–${rule.max} 的整数` }
    }
    const atMin = rule.exclusiveMin ? parsed > rule.min : parsed >= rule.min
    if (!atMin || parsed > rule.max) {
      const range = rule.exclusiveMin ? `(${rule.min}, ${rule.max}]` : `[${rule.min}, ${rule.max}]`
      return { ok: false, reason: `params.${key} 必须在 ${range} 内` }
    }
    params[key] = parsed
  }
  return { ok: true, params }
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
    if (recipe === 'zscore_cumsum' && Number.isInteger(window) && window >= WINDOW_MIN && window <= WINDOW_MAX) {
      return { recipe: 'zscore_cumsum', window }
    }
  }
  return null
}

function inputSuffix(input: ChartIndicatorInput | undefined): string {
  if (input === undefined) return ''
  if (typeof input === 'string') return input === 'close' ? '' : `·${input}`
  return `·z(${input.window})`
}

/**
 * Stable id from kind/window/effective params/input; shared by inference and
 * declarations. Ids distinguish windows and parameters (`boll:20:width2` vs
 * `boll:60:width2`) and stay unique across the spec.
 */
export function indicatorId(
  kind: ChartIndicator['kind'],
  window: number | undefined,
  params: Record<string, number> | undefined,
  input?: ChartIndicatorInput,
): string {
  let id: string
  switch (kind) {
    case 'boll':
      id = `boll:${window ?? 20}:width${params?.width ?? 2}`
      break
    case 'macd':
      id = `macd:${params?.fast ?? 12}-${params?.slow ?? 26}-${params?.signal ?? 9}`
      break
    case 'kdj':
      id = `kdj:${params?.n ?? window ?? 9}-${params?.k ?? 3}-${params?.d ?? 3}`
      break
    default:
      id = window === undefined ? kind : `${kind}:${window}`
  }
  if (input === undefined) return id
  if (typeof input === 'string') return input === 'close' ? id : `${id}@${input}`
  return `${id}@${input.recipe}:${input.window}`
}

/** Human label derived from the effective window and parameters. */
function labelOf(
  kind: ChartIndicator['kind'],
  window: number,
  params: Record<string, number> | undefined,
  input: ChartIndicatorInput | undefined,
): string {
  let label: string
  switch (kind) {
    case 'ma':
      label = `MA${window}`
      break
    case 'ema':
      label = `EMA${window}`
      break
    case 'momentum':
      label = `动量${window}`
      break
    case 'volatility':
      label = `波动率${window}`
      break
    case 'rsi':
      label = `RSI${window}`
      break
    case 'atr':
      label = `ATR${window}`
      break
    case 'kdj':
      label = `KDJ(${params?.n ?? window},${params?.k ?? 3},${params?.d ?? 3})`
      break
    case 'boll':
      label = `BOLL(${window},${params?.width ?? 2})`
      break
    case 'macd':
      label = `MACD(${params?.fast ?? 12},${params?.slow ?? 26},${params?.signal ?? 9})`
      break
  }
  return `${label}${inputSuffix(input)}`
}

/** One normalized entry, or a user-facing skip reason. */
type NormalizedEntry = { indicator: ChartIndicator } | { reason: string }

function normalizeEntry(entry: unknown): NormalizedEntry {
  if (!isRecord(entry)) return { reason: '条目不是对象' }
  const kind = String(entry.kind ?? '').toLowerCase()
  if (!isKind(kind)) return { reason: `kind "${kind || '空'}" 不支持` }

  const rawWindow = entry.window ?? entry.lookback ?? entry.period
  const hasWindow = rawWindow !== undefined && rawWindow !== null && rawWindow !== ''
  const parsedWindow = numericParam(rawWindow)
  if (hasWindow && (parsedWindow === null || !Number.isInteger(parsedWindow) || parsedWindow < WINDOW_MIN || parsedWindow > WINDOW_MAX)) {
    return { reason: `window 必须是 ${WINDOW_MIN}–${WINDOW_MAX} 的整数` }
  }
  let window = hasWindow ? parsedWindow! : defaultWindow(kind)

  // Fixed-input kinds (rsi/macd/kdj/atr) take their input from the indicator
  // definition itself; a `source` field on them is ignored entirely (not
  // validated, not an error). Only generic kinds validate `source`.
  let input: ChartIndicatorInput | undefined
  if (isGenericKind(kind)) {
    const parsedInput = normalizeInput(entry.source)
    if (parsedInput === null) return { reason: 'source 必须是 close/open/high/low/volume/returns 或 zscore_cumsum recipe' }
    input = parsedInput
  }

  const normalizedParams = normalizeParams(kind, entry.params, window)
  if (!normalizedParams.ok) return { reason: normalizedParams.reason }
  const params = normalizedParams.params
  // KDJ's `n` is the effective window (params.n defaults to window).
  if (kind === 'kdj' && params !== undefined) window = params.n ?? window

  const explicitLabel = typeof entry.label === 'string' ? entry.label.trim() : ''
  const label = explicitLabel !== '' ? explicitLabel.slice(0, 40) : labelOf(kind, window, params, input)
  const indicator: ChartIndicator = {
    id: indicatorId(kind, window, params, input),
    kind,
    label,
    pane: input === undefined ? paneOf(kind) : 'separate',
    source: 'declared',
  }
  // MACD has no window; its effective parameters are fast/slow/signal.
  if (kind !== 'macd') indicator.window = window
  if (params !== undefined) indicator.params = params
  if (input !== undefined) indicator.input = input
  return { indicator }
}

/** Result of normalizing a declared indicator list. */
export interface NormalizedIndicators {
  indicators: ChartIndicator[]
  /** Entries that were dropped: invalid entries plus entries beyond the cap. */
  skipped: number
  /** User-facing warnings (invalid entries, cap truncation). */
  warnings: string[]
}

/**
 * Normalize a declared indicator list (JSON sidecar or parsed Python literal).
 * Invalid entries (unknown kind/source, out-of-range window, invalid params)
 * are skipped so one typo cannot hide the whole declaration; truncation beyond
 * `MAX_DECLARED_INDICATORS` is reported too.
 */
export function normalizeDeclaredIndicators(entries: unknown): NormalizedIndicators {
  if (!Array.isArray(entries)) return { indicators: [], skipped: 0, warnings: [] }
  const warnings: string[] = []
  const indicators: ChartIndicator[] = []
  const reasons: string[] = []
  let invalidCount = 0
  let truncatedCount = 0

  const capped = entries.length > MAX_DECLARED_INDICATORS
  const considered = entries.slice(0, MAX_DECLARED_INDICATORS)
  if (capped) {
    truncatedCount = entries.length - MAX_DECLARED_INDICATORS
    warnings.push(`indicators 超过 ${MAX_DECLARED_INDICATORS} 条，已忽略 ${truncatedCount} 条`)
  }

  for (let index = 0; index < considered.length; index += 1) {
    const normalized = normalizeEntry(considered[index])
    if ('reason' in normalized) {
      invalidCount += 1
      if (reasons.length < 6) reasons.push(`第 ${index + 1} 条：${normalized.reason}`)
      continue
    }
    if (!indicators.some((existing) => existing.id === normalized.indicator.id)) {
      indicators.push(normalized.indicator)
    }
  }
  if (reasons.length > 0) {
    const suffix = invalidCount > reasons.length ? ' 等' : ''
    warnings.push(`有 ${invalidCount} 条指标被忽略（${reasons.join('；')}${suffix}）`)
  }
  return { indicators, skipped: invalidCount + truncatedCount, warnings }
}

/** Parse sidecar text; shared by the run builder and the reminder. */
export function parseChartSpecText(text: string): ChartSpecFile {
  const invalid = (error: string): ChartSpecFile => ({
    present: true,
    error,
    warnings: [],
    indicators: null,
    annotations: [],
    series: [],
  })
  if (text.length > MAX_SPEC_BYTES) return invalid(`${CHART_SPEC_FILE} 超过 ${MAX_SPEC_BYTES} 字节`)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return invalid(`${CHART_SPEC_FILE} 不是合法 JSON`)
  }
  if (!isRecord(parsed)) return invalid(`${CHART_SPEC_FILE} 顶层必须是对象`)
  if (parsed.schema !== undefined && parsed.schema !== 1) {
    return invalid(`${CHART_SPEC_FILE} 的 schema 只支持 1`)
  }

  const warnings: string[] = []
  let indicators: ChartIndicator[] | null = null
  if (parsed.indicators !== undefined) {
    if (!Array.isArray(parsed.indicators)) {
      warnings.push(`${CHART_SPEC_FILE} 的 indicators 不是数组，已回退到源码推断`)
    } else {
      const normalized = normalizeDeclaredIndicators(parsed.indicators)
      // Keep the specific skip reasons first: `chartSpecHint` surfaces
      // warnings[0] to the model, and "没有可用条目" alone hides what to fix.
      for (const warning of normalized.warnings) warnings.push(`${CHART_SPEC_FILE} ${warning}`)
      if (parsed.indicators.length > 0 && normalized.indicators.length === 0) {
        warnings.push(`${CHART_SPEC_FILE} 的 indicators 没有可用条目，已回退到源码推断`)
      } else {
        indicators = normalized.indicators
      }
    }
  }

  let annotations: unknown[] = []
  if (parsed.annotations !== undefined) {
    if (Array.isArray(parsed.annotations)) {
      annotations = parsed.annotations.slice(0, MAX_CHART_ANNOTATIONS)
      if (parsed.annotations.length > MAX_CHART_ANNOTATIONS) {
        warnings.push(
          `${CHART_SPEC_FILE} 的 annotations 超过 ${MAX_CHART_ANNOTATIONS} 条，已忽略 ${parsed.annotations.length - MAX_CHART_ANNOTATIONS} 条`,
        )
      }
    } else {
      warnings.push(`${CHART_SPEC_FILE} 的 annotations 不是数组，已忽略`)
    }
  }

  let series: unknown[] = []
  if (parsed.series !== undefined) {
    if (Array.isArray(parsed.series)) {
      series = parsed.series.slice(0, MAX_CHART_SERIES)
      if (parsed.series.length > MAX_CHART_SERIES) {
        warnings.push(`${CHART_SPEC_FILE} 的 series 超过 ${MAX_CHART_SERIES} 条，已忽略 ${parsed.series.length - MAX_CHART_SERIES} 条`)
      }
    } else {
      warnings.push(`${CHART_SPEC_FILE} 的 series 不是数组，已忽略`)
    }
  }

  return { present: true, error: null, warnings, indicators, annotations, series }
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
  return parseChartSpecText(text)
}
