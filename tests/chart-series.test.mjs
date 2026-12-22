import { test } from 'node:test'
import assert from 'node:assert/strict'

import { zscoreCumsum } from '../dist/lib/chart/indicators.js'
import { parseSeries } from '../dist/lib/chart/series.js'

const bars = [
  ['2024-01-01', 10, 10.5, 9.8, 10.2, 1000],
  ['2024-01-02', 10.2, 10.6, 10.0, 10.4, 1100],
  ['2024-01-03', 10.4, 10.9, 10.1, 10.8, 1200],
  ['2024-01-04', 10.8, 11.0, 10.5, 10.6, 900],
]
const symbols = new Map([['TEST.SH', bars]])

test('computes the zscore_cumsum recipe with pandas warm-up semantics', () => {
  const values = zscoreCumsum(bars, 2)
  assert.equal(values.length, bars.length)
  assert.equal(values[0], 0)
  assert.equal(values[1], 0)
  // r[2] / std([r1, r2], ddof=1) is the first non-zero contribution.
  const r1 = 10.4 / 10.2 - 1
  const r2 = 10.8 / 10.4 - 1
  const sigma = Math.sqrt(((r1 - (r1 + r2) / 2) ** 2 + (r2 - (r1 + r2) / 2) ** 2) / 1)
  assert.ok(Math.abs(values[2] - r2 / sigma) < 1e-12)
  assert.ok(Number.isFinite(values[3]))
  assert.notEqual(values[3], values[2])
})

test('parses a verified series and computes its points', () => {
  const result = parseSeries(
    [{ id: 'z', label: 'z', symbol: 'TEST.SH', source: { recipe: 'zscore_cumsum', window: 2 } }],
    symbols,
    'TEST.SH',
  )
  assert.equal(result.notes.length, 0)
  assert.equal(result.series.length, 1)
  assert.equal(result.series[0].symbol, 'TEST.SH')
  assert.equal(result.series[0].points.length, 4)
  assert.deepEqual(result.series[0].points[0], { time: '2024-01-01', value: 0 })
})

test('rejects unknown recipes, invalid windows and missing symbols', () => {
  const result = parseSeries(
    [
      { source: { recipe: 'custom_formula', window: 2 } },
      { source: { recipe: 'zscore_cumsum', window: 0 } },
      { source: { recipe: 'zscore_cumsum', window: 2 } },
      { file: 'chart_series/x.csv' },
    ],
    new Map([['OTHER.SH', bars]]),
  )
  assert.equal(result.series.length, 0)
  assert.ok(result.notes.length >= 3)
})

test('caps series at three and de-duplicates ids', () => {
  const capped = parseSeries(
    [
      { id: 'a', source: { recipe: 'zscore_cumsum', window: 2 } },
      { id: 'b', source: { recipe: 'zscore_cumsum', window: 2 } },
      { id: 'c', source: { recipe: 'zscore_cumsum', window: 2 } },
      { id: 'd', source: { recipe: 'zscore_cumsum', window: 2 } },
    ],
    symbols,
    'TEST.SH',
  )
  assert.equal(capped.series.length, 3)
  assert.deepEqual(capped.series.map((entry) => entry.id), ['a', 'b', 'c'])

  const deduped = parseSeries(
    [
      { id: 'a', source: { recipe: 'zscore_cumsum', window: 2 } },
      { id: 'a', source: { recipe: 'zscore_cumsum', window: 3 } },
      { id: 'b', source: { recipe: 'zscore_cumsum', window: 2 } },
    ],
    symbols,
    'TEST.SH',
  )
  assert.deepEqual(deduped.series.map((entry) => entry.id), ['a', 'b'])
})

test('series points inherit the canonical (intraday epoch) bar times', () => {
  const intradayBars = [
    ['2024-01-02 09:30:00', 10, 10.5, 9.8, 10.2, 1000],
    ['2024-01-02 10:30:00', 10.2, 10.6, 10.0, 10.4, 1100],
    ['2024-01-02 11:30:00', 10.4, 10.9, 10.1, 10.8, 1200],
    ['2024-01-02 12:30:00', 10.8, 11.0, 10.5, 10.6, 900],
  ]
  // Build through the public analyzer path's canonical form: pass bars that
  // were already converted by the host (numbers).
  const t0 = Date.UTC(2024, 0, 2, 9, 30) / 1000
  const canonical = intradayBars.map((bar, index) => [t0 + index * 3600, bar[1], bar[2], bar[3], bar[4], bar[5]])
  const result = parseSeries(
    [{ id: 'z', source: { recipe: 'zscore_cumsum', window: 2 } }],
    new Map([['TEST.SH', canonical]]),
    'TEST.SH',
  )
  assert.equal(result.series.length, 1)
  assert.deepEqual(
    result.series[0].points.map((point) => point.time),
    canonical.map((bar) => bar[0]),
  )
  assert.ok(result.series[0].points.every((point) => typeof point.time === 'number'))
})

test('series beyond the cap report a warning alongside the skip reasons', () => {
  const result = parseSeries(
    [
      { id: 'a', source: { recipe: 'zscore_cumsum', window: 2 } },
      { id: 'b', source: { recipe: 'zscore_cumsum', window: 2 } },
      { id: 'c', source: { recipe: 'zscore_cumsum', window: 2 } },
      { id: 'd', source: { recipe: 'zscore_cumsum', window: 2 } },
    ],
    symbols,
    'TEST.SH',
  )
  assert.equal(result.series.length, 3)
  assert.equal(result.notes[0], '自定义序列超过 3 条，已忽略 1 条')
})

test('series entries with invalid symbols, windows or recipes are skipped with notes', () => {
  const result = parseSeries(
    [
      { source: { recipe: 'zscore_cumsum', window: 2.5 } },
      { source: { recipe: 'zscore_cumsum', window: 2 }, symbol: 'MISSING.SH' },
      { source: { recipe: 'zscore_cumsum', window: 2 }, symbol: 'TEST.SH' },
    ],
    symbols,
    'TEST.SH',
  )
  assert.deepEqual(result.series.map((entry) => entry.id), ['recipe:zscore_cumsum:2@TEST.SH'])
  assert.ok(result.notes.some((note) => note.includes('1–500')))
  assert.ok(result.notes.some((note) => note.includes('symbol')))
})
