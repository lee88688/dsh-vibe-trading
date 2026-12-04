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
