/**
 * Validate and normalize declared drawings against one run's saved bars.
 *
 * An annotation is a presentation opinion, not an engine result: the host can
 * check its symbol/time/price geometry but not whether the drawing is "right".
 * Invalid entries are skipped individually so one typo cannot hide the rest.
 */
import type {
  ChartAnchor,
  ChartAnnotation,
  ChartAnnotationLineStyle,
  ChartAnnotationTone,
  ChartBar,
} from './types.js'

const TONES: ReadonlyArray<ChartAnnotationTone> = ['accent', 'warn', 'success', 'muted']
const LINE_STYLES: ReadonlyArray<ChartAnnotationLineStyle> = ['solid', 'dashed', 'dotted']
const ICONS: Record<string, 'arrowUp' | 'arrowDown' | 'circle' | 'square' | 'none'> = {
  arrowup: 'arrowUp',
  arrowdown: 'arrowDown',
  circle: 'circle',
  square: 'square',
  none: 'none',
}

const MAX_LABEL = 60
const MAX_NOTES = 12

/** One parsed result: normalized annotations plus user-facing skip reasons. */
export interface ParsedAnnotations {
  annotations: ChartAnnotation[]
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

function parseAnchor(value: unknown): ChartAnchor | null {
  if (!isRecord(value)) return null
  const time = text(value.time)
  const price = number(value.price)
  if (time === '' || price === null) return null
  return { time, price }
}

function toneOf(value: unknown, fallback: ChartAnnotationTone): ChartAnnotationTone {
  const candidate = text(value).toLowerCase()
  return (TONES as readonly string[]).includes(candidate) ? (candidate as ChartAnnotationTone) : fallback
}

function lineStyleOf(value: unknown): ChartAnnotationLineStyle {
  const candidate = text(value).toLowerCase()
  return (LINE_STYLES as readonly string[]).includes(candidate) ? (candidate as ChartAnnotationLineStyle) : 'solid'
}

function widthOf(value: unknown): 1 | 2 {
  return Number(value) === 2 ? 2 : 1
}

function labelOf(value: unknown): string | undefined {
  const candidate = text(value)
  return candidate === '' ? undefined : candidate.slice(0, MAX_LABEL)
}

interface Symbols {
  bars: Map<string, ChartBar[]>
  times: Map<string, Set<string>>
  min: Map<string, number>
  max: Map<string, number>
  defaultSymbol?: string
}

function buildSymbols(
  barsBySymbol: Map<string, ChartBar[]>,
  defaultSymbol: string | undefined,
): Symbols {
  const times = new Map<string, Set<string>>()
  const min = new Map<string, number>()
  const max = new Map<string, number>()
  for (const [code, bars] of barsBySymbol) {
    times.set(code, new Set(bars.map((bar) => bar[0])))
    let low = Number.POSITIVE_INFINITY
    let high = Number.NEGATIVE_INFINITY
    for (const bar of bars) {
      low = Math.min(low, bar[3])
      high = Math.max(high, bar[2])
    }
    min.set(code, low)
    max.set(code, high)
  }
  return { bars: barsBySymbol, times, min, max, defaultSymbol }
}

function resolveSymbol(raw: unknown, symbols: Symbols): string | null {
  const explicit = text(raw)
  if (explicit !== '') return symbols.bars.has(explicit) ? explicit : null
  if (symbols.defaultSymbol !== undefined) return symbols.defaultSymbol
  return null
}

function validTime(symbol: string, time: string, symbols: Symbols): boolean {
  return (symbols.times.get(symbol) ?? new Set<string>()).has(time)
}

function validPrice(symbol: string, price: number, symbols: Symbols): boolean {
  const low = symbols.min.get(symbol)
  const high = symbols.max.get(symbol)
  if (low === undefined || high === undefined) return false
  const span = Math.max(high - low, Math.abs(high) * 1e-9, 1e-9)
  const tolerance = span * 0.01
  return price >= low - tolerance && price <= high + tolerance
}

function base(entry: Record<string, unknown>, symbol: string, fallbackTone: ChartAnnotationTone) {
  return {
    symbol,
    ...(labelOf(entry.label) !== undefined ? { label: labelOf(entry.label)! } : {}),
    tone: toneOf(entry.tone, fallbackTone),
    lineStyle: lineStyleOf(entry.lineStyle),
    width: widthOf(entry.width),
  }
}

/**
 * Validate raw entries against the run's bars.
 * @param raw - entries from `chart_spec.json`.
 * @param barsBySymbol - saved bars for every symbol in the run.
 * @param defaultSymbol - single-symbol runs may omit `symbol`.
 */
export function parseAnnotations(
  raw: unknown[],
  barsBySymbol: Map<string, ChartBar[]>,
  defaultSymbol?: string,
): ParsedAnnotations {
  const symbols = buildSymbols(barsBySymbol, defaultSymbol)
  const annotations: ChartAnnotation[] = []
  const notes: string[] = []
  const skip = (reason: string): void => {
    if (notes.length < MAX_NOTES) notes.push(reason)
  }

  for (const entry of raw) {
    if (!isRecord(entry)) {
      skip('标注条目不是对象，已忽略')
      continue
    }
    const type = text(entry.type).toLowerCase()
    const symbol = resolveSymbol(entry.symbol, symbols)
    if (symbol === null) {
      skip('标注的 symbol 缺失或不在该回测中，已忽略')
      continue
    }

    if (type === 'line') {
      const requested = text(entry.mode).toLowerCase()
      const from = parseAnchor(entry.from)
      const to = parseAnchor(entry.to)
      const price = number(entry.price)
      const time = text(entry.time)
      const mode =
        requested === 'horizontal' || requested === 'vertical' || requested === 'segment'
          ? requested
          : price !== null && from === null && time === ''
            ? 'horizontal'
            : time !== '' && price === null && from === null
              ? 'vertical'
              : from !== null && to !== null
                ? 'segment'
                : ''
      if (mode === 'horizontal') {
        if (price === null || !validPrice(symbol, price, symbols)) {
          skip('水平线的 price 必须落在该标的的价格范围内，已忽略')
          continue
        }
        annotations.push({
          type: 'line',
          mode,
          price,
          extend: 'none',
          ...base(entry, symbol, 'accent'),
        })
      } else if (mode === 'vertical') {
        if (time === '' || !validTime(symbol, time, symbols)) {
          skip('垂直线的 time 必须是该标的的 bar 日期，已忽略')
          continue
        }
        annotations.push({ type: 'line', mode, time, ...base(entry, symbol, 'accent') })
      } else if (mode === 'segment') {
        if (from === null || to === null || !validTime(symbol, from.time, symbols) || !validTime(symbol, to.time, symbols)) {
          skip('趋势线的 from/to 必须带合法时间和价格，已忽略')
          continue
        }
        if (!validPrice(symbol, from.price, symbols) || !validPrice(symbol, to.price, symbols)) {
          skip('趋势线的价格必须落在该标的价格范围内，已忽略')
          continue
        }
        if (from.time === to.time && from.price === to.price) {
          skip('趋势线的两个端点不能完全相同，已忽略')
          continue
        }
        annotations.push({
          type: 'line',
          mode,
          from,
          to,
          extend: text(entry.extend).toLowerCase() === 'right' ? 'right' : 'none',
          ...base(entry, symbol, 'accent'),
        })
      } else {
        skip('line 的 mode 无法识别（只支持 horizontal/vertical/segment），已忽略')
      }
      continue
    }

    if (type === 'box') {
      const from = parseAnchor(entry.from)
      const to = parseAnchor(entry.to)
      if (from === null || to === null || !validTime(symbol, from.time, symbols) || !validTime(symbol, to.time, symbols)) {
        skip('矩形的 from/to 必须带合法时间和价格，已忽略')
        continue
      }
      if (!validPrice(symbol, from.price, symbols) || !validPrice(symbol, to.price, symbols)) {
        skip('矩形的价格必须落在该标的价格范围内，已忽略')
        continue
      }
      annotations.push({ type: 'box', from, to, ...base(entry, symbol, 'muted') })
      continue
    }

    if (type === 'point') {
      const time = text(entry.time)
      const price = number(entry.price)
      if (time === '' || price === null || !validTime(symbol, time, symbols)) {
        skip('point 的 time 必须是该标的的 bar 日期，已忽略')
        continue
      }
      if (!validPrice(symbol, price, symbols)) {
        skip('point 的 price 必须落在该标的价格范围内，已忽略')
        continue
      }
      const icon = ICONS[text(entry.icon).toLowerCase()] ?? 'circle'
      annotations.push({
        type: 'point',
        time,
        price,
        icon,
        ...base(entry, symbol, 'accent'),
      })
      continue
    }

    skip(`未知的标注类型 "${type || '空'}"，已忽略`)
  }

  return { annotations, notes }
}
