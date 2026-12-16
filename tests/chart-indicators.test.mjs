import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  atr,
  bollinger,
  ema,
  kdj,
  macd,
  momentum,
  overlaySeries,
  points,
  rsi,
  sma,
  stddev,
  subSeries,
  volatility,
  zscoreCumsum,
} from '../dist/lib/chart/indicators.js'

const closes = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]
const bars = closes.map((close, index) => [`2024-01-${String(index + 1).padStart(2, '0')}`, close, close + 0.5, close - 0.5, close, 100 + index])

test('SMA is aligned with the input and starts at the window edge', () => {
  const result = sma(closes, 3)
  assert.deepEqual(result.slice(0, 3), [null, null, 11])
  assert.equal(result.at(-1), 20)
})

test('momentum matches pandas close / close.shift(window) - 1', () => {
  const result = momentum(closes, 3)
  assert.deepEqual(result.slice(0, 3), [null, null, null])
  assert.ok(Math.abs(result[3] - (13 / 10 - 1)) < 1e-12)
  assert.ok(Math.abs(result.at(-1) - (21 / 18 - 1)) < 1e-12)
})

test('stddev supports the population and pandas sample (ddof=1) forms', () => {
  const values = [1, 2, 3, 4, 5, 6]
  const population = stddev(values, 4, 0)
  const sample = stddev(values, 4, 1)
  // Window [3,4,5,6]: mean 4.5, population variance 1.25, sample variance 5/3.
  assert.ok(Math.abs(population[5] - Math.sqrt(1.25)) < 1e-12)
  assert.ok(Math.abs(sample[5] - Math.sqrt(5 / 3)) < 1e-12)
  assert.ok(sample[5] > population[5])
})

test('volatility is the sample deviation of daily returns', () => {
  const result = volatility(closes, 3)
  assert.equal(result[0], null)
  assert.ok(result[3] !== null && result[3] > 0)
})

test('EMA/RSI/MACD/KDJ/ATR produce finite values with documented warm-ups', () => {
  const emaValues = ema(closes, 5)
  assert.equal(emaValues[0], closes[0])
  const rsiValues = rsi(closes, 5)
  assert.equal(rsiValues[4], null)
  assert.ok(rsiValues.at(-1) > 99 && rsiValues.at(-1) <= 100)
  const macdValues = macd(closes, 3, 6, 3)
  assert.ok(macdValues.macd.at(-1) !== null)
  assert.ok(macdValues.histogram.at(-1) !== null)
  const kdjValues = kdj(bars, 3, 3, 3)
  assert.ok(kdjValues.k.at(-1) !== null)
  const atrValues = atr(bars, 3)
  assert.ok(atrValues.at(-1) > 0)
})

test('Bollinger bands straddle the moving average', () => {
  const bands = bollinger(closes, 3, 2)
  const last = closes.length - 1
  assert.ok(bands.lower[last] < bands.mid[last] && bands.mid[last] < bands.upper[last])
})

test('chart adapters align points with bar times and skip warm-up holes', () => {
  const times = bars.map((bar) => bar[0])
  const aligned = points(times, sma(closes, 3))
  assert.equal(aligned.length, closes.length - 2)
  assert.deepEqual(aligned[0], { time: '2024-01-03', value: 11 })
  const overlays = overlaySeries(bars, { id: 'ma:3', kind: 'ma', label: 'MA3', window: 3, pane: 'overlay', source: 'inferred' })
  assert.equal(overlays.length, 1)
  const sub = subSeries(bars, 'momentum', { window: 3 })
  assert.equal(sub.length, 1)
  assert.ok(sub[0].points.length > 0)
})

test('SMA and EMA match exact hand-computed values and reset on holes', () => {
  assert.deepEqual(sma([1, 2, 3, 4], 2), [null, 1.5, 2.5, 3.5])
  // A hole resets the rolling window instead of shifting the average.
  assert.deepEqual(sma([1, 2, null, 3, 4], 2), [null, 1.5, null, null, 3.5])
  // alpha = 2 / (window + 1) = 2/3
  const emaValues = ema([1, 2, 3], 2)
  assert.equal(emaValues[0], 1)
  assert.ok(Math.abs(emaValues[1] - (2 * 2 / 3 + 1 * 1 / 3)) < 1e-12)
  assert.ok(Math.abs(emaValues[2] - (3 * 2 / 3 + (5 / 3) * 1 / 3)) < 1e-12)
  // Holes carry the previous EMA value forward.
  const withHole = ema([1, null, 3], 2)
  assert.equal(withHole[0], 1)
  assert.equal(withHole[1], 1)
  assert.ok(Math.abs(withHole[2] - (3 * 2 / 3 + 1 * 1 / 3)) < 1e-12)
})

test('momentum, RSI, MACD, KDJ, ATR and Bollinger produce exact reference values', () => {
  assert.deepEqual(momentum([10, 11, 12], 1), [null, 11 / 10 - 1, 12 / 11 - 1])
  // RSI over a strictly rising series hits 100 once the window is seeded.
  assert.ok(Math.abs(rsi([1, 2, 3, 4, 5], 2)[4] - 100) < 1e-12)
  assert.equal(rsi([1, 2, 3.5, 4], 2)[1], null)
  // Bollinger bands are mid ± width * population std.
  const bands = bollinger([1, 2, 3, 4], 2, 2)
  const mean = 3.5
  const sd = Math.sqrt(((3 - mean) ** 2 + (4 - mean) ** 2) / 2)
  assert.ok(Math.abs(bands.mid[3] - mean) < 1e-12)
  assert.ok(Math.abs(bands.upper[3] - (mean + 2 * sd)) < 1e-12)
  assert.ok(Math.abs(bands.lower[3] - (mean - 2 * sd)) < 1e-12)
  // MACD histogram is line − signal; both lines are finite after warm-up.
  const macdValues = macd([10, 11, 12, 13, 14, 15], 2, 4, 2)
  const last = macdValues.macd.length - 1
  assert.ok(Math.abs(macdValues.histogram[last] - (macdValues.macd[last] - macdValues.signal[last])) < 1e-12)
  // KDJ on a flat range yields RSV 50 and smoothed values remain 50.
  const flatBars = [
    ['2024-01-01', 10, 10, 10, 10, 100],
    ['2024-01-02', 10, 10, 10, 10, 100],
    ['2024-01-03', 10, 10, 10, 10, 100],
  ]
  const kdjValues = kdj(flatBars, 2, 3, 3)
  assert.ok(Math.abs(kdjValues.k.at(-1) - 50) < 1e-12)
  assert.ok(Math.abs(kdjValues.j.at(-1) - 50) < 1e-12)
  // ATR uses Wilder EMA over true ranges: constant range 2 → 2.
  const flatRange = [
    ['2024-01-01', 10, 11, 9, 10, 100],
    ['2024-01-02', 10, 11, 9, 10, 100],
  ]
  assert.ok(Math.abs(atr(flatRange, 2).at(-1) - 2) < 1e-12)
})

test('window=1 boundaries stay finite or null (never NaN/Infinity)', () => {
  const values = [10, 11, 12]
  assert.deepEqual(sma(values, 1), values)
  assert.deepEqual(stddev(values, 1, 0), [0, 0, 0])
  // Sample deviation of a single point is undefined: null, not NaN.
  assert.deepEqual(stddev(values, 1, 1), [null, null, null])
  assert.deepEqual(volatility(values, 1), [null, null, null])
  assert.ok(bollinger(values, 1, 2).upper.every((value) => value !== null && Number.isFinite(value)))
  assert.ok(momentum(values, 1).every((value) => value === null || Number.isFinite(value)))
  assert.ok(rsi(values, 1).every((value) => value === null || Number.isFinite(value)))
  assert.ok(macd(values, 1, 2, 1).macd.every((value) => value === null || Number.isFinite(value)))
  assert.ok(atr(bars, 1).every((value) => value === null || Number.isFinite(value)))
  assert.ok(kdj(bars, 1, 1, 1).k.every((value) => value === null || Number.isFinite(value)))
  // window=1 has no sample deviation, so the cumulative z-score contributes 0s.
  assert.deepEqual(zscoreCumsum(bars.slice(0, 4), 1), [0, 0, 0, 0])
})

test('overlay/sub adapters use the indicator params and stable ids', () => {
  const bollIndicator = {
    id: 'boll:5:width2',
    kind: 'boll',
    label: 'BOLL(5,2)',
    window: 5,
    params: { width: 2 },
    pane: 'overlay',
    source: 'declared',
  }
  const overlays = overlaySeries(bars, bollIndicator)
  assert.deepEqual(overlays.map((entry) => entry.id), ['boll:5:width2:mid', 'boll:5:width2:upper', 'boll:5:width2:lower'])
  assert.deepEqual(overlays[0].points.map((point) => point.value), bollinger(closes, 5, 2).mid.filter((value) => value !== null))

  const macdSub = subSeries(bars, 'macd', { fast: 5, slow: 10, signal: 3 })
  assert.deepEqual(macdSub.map((entry) => entry.id), ['sub:macd', 'sub:macd:signal', 'sub:macd:hist'])
  assert.deepEqual(macdSub[0].points.map((point) => point.value), macd(closes, 5, 10, 3).macd.filter((value) => value !== null))
  const kdjSub = subSeries(bars, 'kdj', { n: 9, k: 3, d: 3 })
  assert.deepEqual(kdjSub.map((entry) => entry.id), ['sub:kdj:k', 'sub:kdj:d', 'sub:kdj:j'])
  assert.equal(kdjSub[0].points.length, bars.length - 8)
  assert.equal(subSeries(bars, 'momentum', { window: 3 })[0].label, '动量3')
  assert.equal(subSeries(bars, 'atr', { window: 14 })[0].label, 'ATR14')
})
