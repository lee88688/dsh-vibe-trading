/**
 * Indicator math for the chart.
 *
 * The host sends raw OHLCV bars plus the inferred indicator spec; series are
 * computed here so toggling/parameter changes need no refetch. Every function is
 * pure and aligned with the input array (null where the window is incomplete).
 */
import type { ChartBar, ChartIndicator, ChartIndicatorInput, ChartTime } from './types.js'

export type Maybe = number | null

/** One chart point; the time is the bar's canonical chart time. */
export interface Point {
  time: ChartTime
  value: number
}

export function sma(values: Maybe[], window: number): Maybe[] {
  const out: Maybe[] = []
  let sum = 0
  let count = 0
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]
    if (value === null || value === undefined) {
      // A hole resets the window: the artifacts are dense, but a missing bar must
      // not silently shift the average.
      sum = 0
      count = 0
      out.push(null)
      continue
    }
    sum += value
    count += 1
    if (count > window) {
      const dropped = values[index - window]
      if (dropped !== null && dropped !== undefined) sum -= dropped
      count -= 1
    }
    out.push(count === window ? sum / window : null)
  }
  return out
}

export function ema(values: Maybe[], window: number): Maybe[] {
  const out: Maybe[] = []
  const alpha = 2 / (window + 1)
  let previous: number | null = null
  for (const value of values) {
    if (value === null || value === undefined) {
      out.push(previous)
      continue
    }
    previous = previous === null ? value : value * alpha + previous * (1 - alpha)
    out.push(previous)
  }
  return out
}

/**
 * Rolling standard deviation.
 * @param ddof - 0 for the population form (Bollinger convention), 1 to match
 *   pandas `rolling(N).std()` (the engine's own sample deviation).
 */
export function stddev(values: Maybe[], window: number, ddof = 0): Maybe[] {
  const out: Maybe[] = []
  const buffer: number[] = []
  for (const value of values) {
    if (value === null || value === undefined) {
      buffer.length = 0
      out.push(null)
      continue
    }
    buffer.push(value)
    if (buffer.length > window) buffer.shift()
    if (buffer.length === window) {
      const mean = buffer.reduce((sum, entry) => sum + entry, 0) / window
      const denominator = window - ddof
      // Sample deviation needs at least two points; pandas yields NaN for
      // `rolling(1).std()`, so the chart treats that edge as "no value" rather
      // than poisoning the series with NaN/Infinity.
      if (denominator <= 0) {
        out.push(null)
      } else {
        const variance = buffer.reduce((sum, entry) => sum + (entry - mean) ** 2, 0) / denominator
        out.push(Math.sqrt(variance))
      }
    } else {
      out.push(null)
    }
  }
  return out
}

/** Simple return over `window` bars: `value / value[-window] - 1`. */
export function momentum(values: Maybe[], window: number): Maybe[] {
  return values.map((value, index) => {
    if (index < window || value === null || value === undefined) return null
    const previous = values[index - window]
    if (previous === null || previous === undefined || previous === 0) return null
    return value / previous - 1
  })
}

/** Rolling standard deviation of daily returns (volatility of the close series). */
export function volatility(values: Maybe[], window: number): Maybe[] {
  const returns: Maybe[] = values.map((value, index) => {
    if (index === 0 || value === null || value === undefined) return null
    const previous = values[index - 1]
    if (previous === null || previous === undefined || previous === 0) return null
    return value / previous - 1
  })
  // ddof=1: the strategy's own `rolling(N).std()` uses pandas' sample form.
  return stddev(returns, window, 1)
}

export function rsi(values: Maybe[], window: number): Maybe[] {
  const out: Maybe[] = []
  let gain = 0
  let loss = 0
  let seeded = 0
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]
    const previous = index === 0 ? null : values[index - 1]
    if (value === null || value === undefined || previous === null || previous === undefined) {
      out.push(null)
      continue
    }
    const delta = value - previous
    const up = Math.max(delta, 0)
    const down = Math.max(-delta, 0)
    if (seeded < window) {
      gain += up
      loss += down
      seeded += 1
      out.push(null)
      continue
    }
    // Wilder smoothing.
    gain = (gain * (window - 1) + up) / window
    loss = (loss * (window - 1) + down) / window
    out.push(loss === 0 ? 100 : 100 - 100 / (1 + gain / loss))
  }
  return out
}

export function bollinger(
  values: Maybe[],
  window: number,
  width: number,
): { mid: Maybe[]; upper: Maybe[]; lower: Maybe[] } {
  const mid = sma(values, window)
  const deviation = stddev(values, window)
  return {
    mid,
    upper: mid.map((value, index) => {
      const dev = deviation[index]
      return value !== null && dev !== null && dev !== undefined ? value + dev * width : null
    }),
    lower: mid.map((value, index) => {
      const dev = deviation[index]
      return value !== null && dev !== null && dev !== undefined ? value - dev * width : null
    }),
  }
}

export function macd(
  values: Maybe[],
  fast: number,
  slow: number,
  signal: number,
): { macd: Maybe[]; signal: Maybe[]; histogram: Maybe[] } {
  const fastLine = ema(values, fast)
  const slowLine = ema(values, slow)
  const line = fastLine.map((value, index) => {
    const other = slowLine[index]
    return value !== null && other !== null && other !== undefined ? value - other : null
  })
  const signalLine = ema(line, signal)
  return {
    macd: line,
    signal: signalLine,
    histogram: line.map((value, index) => {
      const other = signalLine[index]
      return value !== null && other !== null && other !== undefined ? value - other : null
    }),
  }
}

export function kdj(
  bars: ChartBar[],
  n: number,
  kWindow: number,
  dWindow: number,
): { k: Maybe[]; d: Maybe[]; j: Maybe[] } {
  const kValues: Maybe[] = []
  const dValues: Maybe[] = []
  let k = 50
  let d = 50
  const rsv: Maybe[] = []
  for (let index = 0; index < bars.length; index += 1) {
    if (index < n - 1) {
      rsv.push(null)
      continue
    }
    let high = -Infinity
    let low = Infinity
    for (let cursor = index - n + 1; cursor <= index; cursor += 1) {
      high = Math.max(high, bars[cursor]![2])
      low = Math.min(low, bars[cursor]![3])
    }
    const close = bars[index]![4]
    rsv.push(high === low ? 50 : ((close - low) / (high - low)) * 100)
  }
  for (const value of rsv) {
    if (value === null) {
      kValues.push(null)
      dValues.push(null)
      continue
    }
    k = ((kWindow - 1) * k + value) / kWindow
    d = ((dWindow - 1) * d + k) / dWindow
    kValues.push(k)
    dValues.push(d)
  }
  return {
    k: kValues,
    d: dValues,
    j: kValues.map((value, index) => {
      const other = dValues[index]
      return value !== null && other !== null && other !== undefined ? 3 * value - 2 * other : null
    }),
  }
}

export function atr(bars: ChartBar[], window: number): Maybe[] {
  const trueRanges: Maybe[] = bars.map((bar, index) => {
    if (index === 0) return bar[2] - bar[3]
    const previousClose = bars[index - 1]![4]
    return Math.max(bar[2] - bar[3], Math.abs(bar[2] - previousClose), Math.abs(bar[3] - previousClose))
  })
  return ema(trueRanges, window)
}

/** Align computed values with bar times, dropping leading/nulling points. */
export function points(times: ChartTime[], values: Maybe[]): Point[] {
  const out: Point[] = []
  for (let index = 0; index < times.length && index < values.length; index += 1) {
    const value = values[index]
    if (value === null || value === undefined || !Number.isFinite(value)) continue
    out.push({ time: times[index]!, value })
  }
  return out
}

/** Per-bar returns from the close series (`pct_change`, first bar null). */
function returnsOf(closes: Maybe[]): Maybe[] {
  return closes.map((value, index) => {
    if (index === 0 || value === null || value === undefined) return null
    const previous = closes[index - 1]
    if (previous === null || previous === undefined || previous === 0) return null
    return value / previous - 1
  })
}

/**
 * The verified `zscore_cumsum` recipe, matching the strategy idiom:
 * `r = close.pct_change(); sigma = r.rolling(N).std(); (r/sigma).fillna(0).cumsum()`.
 * The leading warm-up bars contribute zero, exactly like pandas `fillna(0)`.
 */
export function zscoreCumsum(bars: ChartBar[], window: number): Maybe[] {
  const closes: Maybe[] = bars.map((bar) => bar[4])
  const returns = returnsOf(closes)
  const sigma = stddev(returns, window, 1)
  const out: Maybe[] = []
  let sum = 0
  for (let index = 0; index < bars.length; index += 1) {
    const value = returns[index]
    const deviation = sigma[index]
    if (value !== null && value !== undefined && deviation !== null && deviation !== undefined && deviation !== 0) {
      sum += value / deviation
    }
    out.push(sum)
  }
  return out
}

/** Resolve an indicator's declared input into a per-bar value series. */
export function inputValues(bars: ChartBar[], input?: ChartIndicatorInput): Maybe[] {
  if (input === undefined) return bars.map((bar) => bar[4])
  if (input === 'returns') return returnsOf(bars.map((bar) => bar[4]))
  if (typeof input === 'object') return zscoreCumsum(bars, input.window)
  switch (input) {
    case 'open':
      return bars.map((bar) => bar[1])
    case 'high':
      return bars.map((bar) => bar[2])
    case 'low':
      return bars.map((bar) => bar[3])
    case 'volume':
      return bars.map((bar) => bar[5])
    case 'close':
    default:
      return bars.map((bar) => bar[4])
  }
}

/** Overlay series for one price-pane indicator. */
export function overlaySeries(
  bars: ChartBar[],
  indicator: ChartIndicator,
): Array<{ id: string; label: string; points: Point[] }> {
  const times = bars.map((bar) => bar[0])
  const values = inputValues(bars, indicator.input)
  const window = indicator.window ?? 20
  switch (indicator.kind) {
    case 'ma':
      return [{ id: `${indicator.id}:ma`, label: indicator.label, points: points(times, sma(values, window)) }]
    case 'ema':
      return [{ id: `${indicator.id}:ema`, label: indicator.label, points: points(times, ema(values, window)) }]
    case 'boll': {
      const bands = bollinger(values, window, indicator.params?.width ?? 2)
      return [
        { id: `${indicator.id}:mid`, label: `${indicator.label} 中轨`, points: points(times, bands.mid) },
        { id: `${indicator.id}:upper`, label: `${indicator.label} 上轨`, points: points(times, bands.upper) },
        { id: `${indicator.id}:lower`, label: `${indicator.label} 下轨`, points: points(times, bands.lower) },
      ]
    }
    default:
      return []
  }
}

/** Sub-pane series for one separate-pane indicator. */
export function subSeries(
  bars: ChartBar[],
  kind: ChartIndicator['kind'],
  params: { window?: number; fast?: number; slow?: number; signal?: number; n?: number; k?: number; d?: number } = {},
  input?: ChartIndicatorInput,
): Array<{ id: string; label: string; type: 'line' | 'histogram'; points: Point[] }> {
  const times = bars.map((bar) => bar[0])
  const closes: Maybe[] = bars.map((bar) => bar[4])
  const values = inputValues(bars, input)
  switch (kind) {
    case 'momentum':
      return [
        {
          id: `sub:momentum:${params.window ?? 21}`,
          label: `动量${params.window ?? 21}`,
          type: 'line',
          points: points(times, momentum(values, params.window ?? 21)),
        },
      ]
    case 'volatility': {
      const window = params.window ?? 20
      return [
        {
          id: `sub:volatility:${window}`,
          label: `波动率${window}`,
          type: 'line',
          points: points(times, input === undefined ? volatility(closes, window) : stddev(values, window, 1)),
        },
      ]
    }
    case 'rsi':
      return [{ id: `sub:rsi:${params.window ?? 14}`, label: `RSI${params.window ?? 14}`, type: 'line', points: points(times, rsi(closes, params.window ?? 14)) }]
    case 'atr':
      return [{ id: `sub:atr:${params.window ?? 14}`, label: `ATR${params.window ?? 14}`, type: 'line', points: points(times, atr(bars, params.window ?? 14)) }]
    case 'macd': {
      const result = macd(closes, params.fast ?? 12, params.slow ?? 26, params.signal ?? 9)
      return [
        { id: 'sub:macd', label: 'MACD', type: 'line', points: points(times, result.macd) },
        { id: 'sub:macd:signal', label: 'Signal', type: 'line', points: points(times, result.signal) },
        { id: 'sub:macd:hist', label: 'Histogram', type: 'histogram', points: points(times, result.histogram) },
      ]
    }
    case 'kdj': {
      const result = kdj(bars, params.n ?? 9, params.k ?? 3, params.d ?? 3)
      return [
        { id: 'sub:kdj:k', label: 'K', type: 'line', points: points(times, result.k) },
        { id: 'sub:kdj:d', label: 'D', type: 'line', points: points(times, result.d) },
        { id: 'sub:kdj:j', label: 'J', type: 'line', points: points(times, result.j) },
      ]
    }
    default:
      return []
  }
}
