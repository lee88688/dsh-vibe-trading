import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildChartPayload } from '../dist/lib/chart/build.js'
import { normalizeDeclaredIndicators, readChartSpec } from '../dist/lib/chart/declaration.js'

const fixture = fileURLToPath(new URL('./fixtures/chart-run/', import.meta.url))

async function makeRun(t, spec) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dvt-chart-spec-'))
  const runs = path.join(root, 'runs')
  const dir = path.join(runs, 'fixture-run')
  await fsp.mkdir(runs, { recursive: true })
  await fsp.cp(fixture, dir, { recursive: true })
  const strategyPath = path.join(dir, 'code/signal_engine.py')
  const strategy = await fsp.readFile(strategyPath, 'utf8')
  const cardPath = path.join(dir, 'run_card.json')
  const card = JSON.parse(await fsp.readFile(cardPath, 'utf8'))
  card.run_dir = dir
  card.reproducibility.strategy_hash = createHash('sha256').update(strategy, 'utf8').digest('hex')
  await fsp.writeFile(cardPath, JSON.stringify(card, null, 2))
  if (spec !== undefined) {
    await fsp.writeFile(path.join(dir, 'chart_spec.json'), typeof spec === 'string' ? spec : JSON.stringify(spec))
  }
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  return { root: runs, key: 'fixture-run', dir }
}

const declared = {
  schema: 1,
  indicators: [
    { kind: 'ma', window: 40 },
    { kind: 'atr', window: 24 },
    { kind: 'ma', window: 11, source: { recipe: 'zscore_cumsum', window: 2 } },
  ],
  annotations: [
    { type: 'line', symbol: 'TEST.SH', mode: 'horizontal', price: 10.4, label: '压力位', tone: 'warn', lineStyle: 'dashed' },
    { type: 'line', symbol: 'TEST.SH', mode: 'vertical', time: '2024-01-02', label: '事件' },
    {
      type: 'line',
      symbol: 'TEST.SH',
      mode: 'segment',
      from: { time: '2024-01-01', price: 10.2 },
      to: { time: '2024-01-03', price: 10.8 },
      extend: 'right',
    },
    {
      type: 'box',
      symbol: 'TEST.SH',
      from: { time: '2024-01-01', price: 9.9 },
      to: { time: '2024-01-03', price: 10.6 },
      label: '区间',
    },
    { type: 'point', symbol: 'TEST.SH', time: '2024-01-02', price: 10.4, icon: 'arrowUp', label: '突破' },
  ],
  series: [{ id: 'z', label: 'z', symbol: 'TEST.SH', source: { recipe: 'zscore_cumsum', window: 2 } }],
}

test('normalizes declared indicators and their computation inputs', () => {
  const result = normalizeDeclaredIndicators([
    { kind: 'ma', window: 11 },
    { kind: 'ma', window: 5, source: 'returns' },
    { kind: 'ma', window: 11, source: { recipe: 'zscore_cumsum', window: 20 } },
    { kind: 'atr', window: 24, source: 'returns' },
    { kind: 'bogus', window: 1 },
    { kind: 'ma', source: { recipe: 'unknown' } },
    { kind: 'rsi', window: 14 },
  ])
  assert.deepEqual(
    result.indicators.map((indicator) => indicator.id),
    ['ma:11', 'ma:5@returns', 'ma:11@zscore_cumsum:20', 'atr:24', 'rsi:14'],
  )
  assert.equal(result.indicators[1].pane, 'separate')
  assert.equal(result.indicators[1].input, 'returns')
  assert.deepEqual(result.indicators[2].input, { recipe: 'zscore_cumsum', window: 20 })
  assert.equal(result.indicators[3].input, undefined)
  assert.equal(result.skipped, 2)
})

test('reads a valid sidecar with indicators, annotations and series', async (t) => {
  const run = await makeRun(t, declared)
  const read = await readChartSpec(run.dir)
  assert.equal(read.present, true)
  assert.equal(read.error, null)
  assert.equal(read.indicators.length, 3)
  assert.equal(read.annotations.length, 5)
  assert.equal(read.series.length, 1)

  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.equal(payload.spec.mode, 'declared')
  assert.equal(payload.spec.declaredIn, 'chart_spec.json')
  assert.deepEqual(
    payload.spec.indicators.map((indicator) => indicator.id),
    ['ma:40', 'atr:24', 'ma:11@zscore_cumsum:2'],
  )
  assert.equal(payload.annotations.length, 5)
  assert.equal(payload.annotations[0].label, '压力位')
  assert.equal(payload.annotations[1].mode, 'vertical')
  assert.equal(payload.annotations[2].extend, 'right')
  assert.equal(payload.series.length, 1)
  assert.equal(payload.series[0].points.length, 4)
  assert.equal(payload.series[0].source.recipe, 'zscore_cumsum')
  assert.equal(payload.quality.status, 'ok')
})

test('an empty indicators array is an explicit declaration that suppresses defaults', async (t) => {
  const run = await makeRun(t, { schema: 1, indicators: [] })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.equal(payload.spec.mode, 'declared')
  assert.deepEqual(payload.spec.indicators, [])
})

test('a sidecar without indicators keeps source inference but applies annotations', async (t) => {
  const run = await makeRun(t, {
    schema: 1,
    annotations: [{ type: 'line', symbol: 'TEST.SH', mode: 'horizontal', price: 10.4, label: 'x' }],
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.spec.mode, 'inferred')
  assert.equal(payload.spec.declaredIn, undefined)
  assert.equal(payload.annotations.length, 1)
})

test('invalid JSON falls back to inference and records a quality note', async (t) => {
  const run = await makeRun(t, '{not json')
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.spec.mode, 'inferred')
  assert.ok(payload.quality.notes.some((note) => note.includes('不是合法 JSON')))
})

test('an all-invalid indicator list falls back instead of hiding the chart', async (t) => {
  const run = await makeRun(t, {
    schema: 1,
    indicators: [{ kind: 'bogus' }, { kind: 'ma', window: 9999 }],
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.spec.mode, 'inferred')
  assert.ok(payload.quality.notes.some((note) => note.includes('没有可用条目')))
})

test('an unsupported schema and oversized file are rejected visibly', async (t) => {
  const badSchema = await makeRun(t, { schema: 2, indicators: [] })
  const payload = await buildChartPayload(badSchema.root, badSchema.key)
  assert.equal(payload.spec.mode, 'inferred')
  assert.ok(payload.quality.notes.some((note) => note.includes('schema 只支持 1')))

  const huge = await makeRun(t, 'x'.repeat(129 * 1024))
  const hugePayload = await buildChartPayload(huge.root, huge.key)
  assert.ok(hugePayload.quality.notes.some((note) => note.includes('超过')))
})
