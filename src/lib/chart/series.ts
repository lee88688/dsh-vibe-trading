/**
 * Validate and compute declared custom series.
 *
 * v1 only accepts a whitelisted recipe: the host recomputes every point from
 * the saved bars, so the chart never shows numbers an agent typed in by hand.
 * Raw point files and scripts are deliberately out of scope until a trusted
 * execution/verification path exists.
 */
import { points, zscoreCumsum } from './indicators.js'
import type { ChartBar, ChartCustomSeries } from './types.js'

const MAX_SERIES = 3
const WINDOW_MAX = 500

/** Parsed custom series plus user-facing skip reasons. */
export interface ParsedSeries {
  series: ChartCustomSeries[]
  notes: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function number(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  return Number.isFinite(parsed) ? parsed : null
}

function resolveSymbol(raw: unknown, barsBySymbol: Map<string, ChartBar[]>, defaultSymbol?: string): string | null {
  const explicit = text(raw)
  if (explicit !== '') return barsBySymbol.has(explicit) ? explicit : null
  return defaultSymbol !== undefined && barsBySymbol.has(defaultSymbol) ? defaultSymbol : null
}

/**
 * Parse `chart_spec.json` `series` entries.
 * @param raw - raw entries from the sidecar.
 * @param barsBySymbol - saved bars for every symbol in the run.
 * @param defaultSymbol - single-symbol runs may omit `symbol`.
 */
export function parseSeries(
  raw: unknown[],
  barsBySymbol: Map<string, ChartBar[]>,
  defaultSymbol?: string,
): ParsedSeries {
  const series: ChartCustomSeries[] = []
  const notes: string[] = []
  const skip = (reason: string): void => {
    if (notes.length < 8) notes.push(reason)
  }

  if (raw.length > MAX_SERIES) {
    notes.push(`自定义序列超过 ${MAX_SERIES} 条，已忽略 ${raw.length - MAX_SERIES} 条`)
  }

  for (const entry of raw.slice(0, MAX_SERIES)) {
    if (!isRecord(entry)) {
      skip('自定义序列条目不是对象，已忽略')
      continue
    }
    const source = entry.source
    if (!isRecord(source) || text(source.recipe) !== 'zscore_cumsum') {
      skip('自定义序列目前只支持 source.recipe="zscore_cumsum"，已忽略')
      continue
    }
    const window = number(source.window)
    if (window === null || !Number.isInteger(window) || window < 1 || window > WINDOW_MAX) {
      skip('zscore_cumsum 的 window 必须是 1–500，已忽略')
      continue
    }
    const symbol = resolveSymbol(entry.symbol, barsBySymbol, defaultSymbol)
    if (symbol === null) {
      skip('自定义序列的 symbol 缺失或不在该回测中，已忽略')
      continue
    }
    const bars = barsBySymbol.get(symbol)
    if (bars === undefined || bars.length === 0) continue
    const values = zscoreCumsum(bars, Math.floor(window))
    const data = points(bars.map((bar) => bar[0]), values)
    if (data.length === 0) {
      skip('自定义序列没有可绘制的点，已忽略')
      continue
    }
    const id = text(entry.id) || `recipe:zscore_cumsum:${Math.floor(window)}@${symbol}`
    if (series.some((existing) => existing.id === id)) continue
    const label = text(entry.label) || `z-score 累积(${Math.floor(window)})`
    series.push({
      id: id.slice(0, 80),
      label: label.slice(0, 40),
      symbol,
      pane: 'separate',
      source: { recipe: 'zscore_cumsum', window: Math.floor(window) },
      points: data,
    })
  }

  return { series, notes }
}
