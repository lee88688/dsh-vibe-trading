import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildChartPayload } from '../dist/lib/chart/build.js'
import {
  MAX_CHART_ANNOTATIONS,
  MAX_CHART_SERIES,
  MAX_DECLARED_INDICATORS,
  normalizeDeclaredIndicators,
  readChartSpec,
} from '../dist/lib/chart/declaration.js'
import { chartSpecHint } from '../dist/lib/chart/reminder.js'

const fixture = fileURLToPath(new URL('./fixtures/chart-run/', import.meta.url))

async function makeRun(t, spec, { strategy: strategyOverride } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dvt-chart-spec-'))
  const runs = path.join(root, 'runs')
  const dir = path.join(runs, 'fixture-run')
  await fsp.mkdir(runs, { recursive: true })
  await fsp.cp(fixture, dir, { recursive: true })
  const strategyPath = path.join(dir, 'code/signal_engine.py')
  if (strategyOverride !== undefined) await fsp.writeFile(strategyPath, strategyOverride)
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
  // The concrete reasons survive instead of only the generic fallback line.
  assert.ok(payload.quality.notes.some((note) => note.includes('kind "bogus" 不支持')))
  assert.ok(payload.quality.notes.some((note) => note.includes('window 必须是 1–500 的整数')))
})

test('all-invalid indicators keep concrete reasons first so chartSpecHint names what to fix', async (t) => {
  const run = await makeRun(t, {
    schema: 1,
    indicators: [
      { kind: 'kdj', params: { n: 2.5 } },
      { kind: 'boll', window: 20, params: { width: 11 } },
    ],
  })
  const read = await readChartSpec(run.dir)
  assert.equal(read.indicators, null)
  assert.equal(read.warnings.length, 2)
  assert.match(read.warnings[0], /有 2 条指标被忽略/)
  assert.match(read.warnings[0], /params\.n 必须是 1–500 的整数/)
  assert.match(read.warnings[0], /params\.width 必须在 \(0, 10\] 内/)
  assert.match(read.warnings[1], /没有可用条目/)

  const hint = await chartSpecHint(run.dir)
  assert.ok(hint !== null)
  assert.match(hint, /有 2 条指标被忽略/)
  assert.match(hint, /params\.n 必须是 1–500 的整数/)
  assert.match(hint, /params\.width 必须在 \(0, 10\] 内/)
  assert.doesNotMatch(hint, /没有可用条目/, 'the hint leads with the actionable reason')

  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.spec.mode, 'inferred')
  assert.ok(payload.quality.notes.some((note) => note.includes('params.n 必须是 1–500 的整数')))
  assert.ok(payload.quality.notes.some((note) => note.includes('没有可用条目')))
})

test('a declared indicator list suppresses source-inference warnings in the quality notes', async (t) => {
  // Nine rolling means on distinct windows trip the source-inference cap (8).
  const strategy = [
    'import pandas as pd',
    '',
    '',
    'class SignalEngine:',
    '    def generate(self, data_map):',
    '        out = {}',
    '        for code, df in data_map.items():',
    '            close = df["close"].astype(float)',
    ...Array.from({ length: 9 }, (_, index) => `            ma${index + 5} = close.rolling(${index + 5}).mean()`),
    '            out[code] = pd.Series(close * 0.0 + 1.0, index=df.index, name=code)',
    '        return out',
    '',
  ].join('\n')

  // Control: without a sidecar the inherited cap warning is real and the run
  // is legitimately partial (the fallback spec dropped an inferred indicator).
  const inferred = await makeRun(t, undefined, { strategy })
  const inferredPayload = await buildChartPayload(inferred.root, inferred.key)
  assert.equal(inferredPayload.spec.mode, 'inferred')
  assert.equal(inferredPayload.quality.status, 'partial')
  assert.ok(
    inferredPayload.quality.notes.some((note) => note.includes('从策略源码识别的指标超过 8 条')),
  )

  // Declared indicators win, so the source-inference warning no longer applies.
  const declared = await makeRun(t, { schema: 1, indicators: [{ kind: 'ma', window: 5 }] }, { strategy })
  const declaredPayload = await buildChartPayload(declared.root, declared.key)
  assert.equal(declaredPayload.ok, true)
  assert.equal(declaredPayload.spec.mode, 'declared')
  assert.deepEqual(declaredPayload.spec.indicators.map((indicator) => indicator.id), ['ma:5'])
  assert.equal(declaredPayload.quality.status, 'ok', declaredPayload.quality.notes.join(' | '))
  assert.equal(declaredPayload.quality.notes.some((note) => note.includes('源码')), false)

  // An explicit empty list is also a declaration ("draw no indicators").
  const empty = await makeRun(t, { schema: 1, indicators: [] }, { strategy })
  const emptyPayload = await buildChartPayload(empty.root, empty.key)
  assert.equal(emptyPayload.spec.mode, 'declared')
  assert.deepEqual(emptyPayload.spec.indicators, [])
  assert.equal(emptyPayload.quality.status, 'ok', emptyPayload.quality.notes.join(' | '))
  assert.equal(emptyPayload.quality.notes.some((note) => note.includes('源码')), false)

  // An unparsable source-literal CHART_INDICATORS is likewise only a fallback
  // warning: once the sidecar declares indicators it must not leak into notes.
  const literalStrategy = 'CHART_INDICATORS = [oops]\n\n\nclass SignalEngine:\n    pass\n'
  const literalFallback = await makeRun(t, undefined, { strategy: literalStrategy })
  const literalFallbackPayload = await buildChartPayload(literalFallback.root, literalFallback.key)
  assert.equal(literalFallbackPayload.spec.mode, 'default')
  assert.ok(
    literalFallbackPayload.quality.notes.some((note) => note.includes('CHART_INDICATORS 不是合法字面量')),
  )
  const literalDeclared = await makeRun(t, { schema: 1, indicators: [{ kind: 'ma', window: 5 }] }, { strategy: literalStrategy })
  const literalDeclaredPayload = await buildChartPayload(literalDeclared.root, literalDeclared.key)
  assert.equal(literalDeclaredPayload.spec.mode, 'declared')
  assert.equal(
    literalDeclaredPayload.quality.status,
    'ok',
    literalDeclaredPayload.quality.notes.join(' | '),
  )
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

test('indicator params are validated per kind and labels/ids use the effective values', () => {
  const result = normalizeDeclaredIndicators([
    { kind: 'boll', window: 20 },
    { kind: 'boll', window: 60 },
    { kind: 'boll', window: 20, params: { width: 2.5 } },
    { kind: 'macd' },
    { kind: 'macd', params: { fast: 5, slow: 10, signal: 3 } },
    { kind: 'kdj' },
    { kind: 'kdj', window: 14 },
    { kind: 'kdj', params: { n: 14, k: 5, d: 5 } },
  ])
  assert.equal(result.skipped, 0)
  assert.deepEqual(result.warnings, [])
  assert.deepEqual(
    result.indicators.map((indicator) => indicator.id),
    [
      'boll:20:width2',
      'boll:60:width2',
      'boll:20:width2.5',
      'macd:12-26-9',
      'macd:5-10-3',
      'kdj:9-3-3',
      'kdj:14-3-3',
      'kdj:14-5-5',
    ],
  )
  const [boll20, boll60, bollWide, macdDefault, macdCustom, kdjDefault, kdjWindow, kdjCustom] = result.indicators
  assert.equal(boll20.label, 'BOLL(20,2)')
  assert.deepEqual(boll20.params, { width: 2 })
  assert.equal(boll60.label, 'BOLL(60,2)')
  assert.equal(boll60.window, 60)
  assert.equal(bollWide.label, 'BOLL(20,2.5)')
  assert.deepEqual(bollWide.params, { width: 2.5 })
  assert.equal(macdDefault.label, 'MACD(12,26,9)')
  assert.deepEqual(macdDefault.params, { fast: 12, slow: 26, signal: 9 })
  assert.equal(macdDefault.window, undefined)
  assert.equal(macdCustom.label, 'MACD(5,10,3)')
  assert.deepEqual(macdCustom.params, { fast: 5, slow: 10, signal: 3 })
  assert.equal(kdjDefault.label, 'KDJ(9,3,3)')
  assert.equal(kdjDefault.window, 9)
  assert.deepEqual(kdjDefault.params, { n: 9, k: 3, d: 3 })
  assert.equal(kdjWindow.label, 'KDJ(14,3,3)')
  assert.equal(kdjWindow.window, 14)
  assert.deepEqual(kdjWindow.params, { n: 14, k: 3, d: 3 })
  assert.equal(kdjCustom.label, 'KDJ(14,5,5)')
  assert.equal(kdjCustom.window, 14)
  // Two BOLL windows never collide on one id (they used to both be `boll:width2`).
  assert.equal(new Set(result.indicators.map((indicator) => indicator.id)).size, result.indicators.length)
})

test('invalid params skip the whole entry with a warning; fixed-input kinds ignore source', () => {
  const invalidParams = normalizeDeclaredIndicators([
    { kind: 'kdj', params: { n: 2.5 } },
    { kind: 'macd', params: { fast: 2.5 } },
    { kind: 'macd', params: { fast: 0 } },
    { kind: 'macd', params: { fast: 501 } },
    { kind: 'macd', params: { unknown: 3 } },
    { kind: 'boll', params: { width: 11 } },
    { kind: 'boll', params: { width: 0 } },
    { kind: 'boll', params: { width: 'abc' } },
  ])
  assert.deepEqual(invalidParams.indicators, [])
  assert.equal(invalidParams.skipped, 8)
  assert.equal(invalidParams.warnings.length, 1)
  assert.match(invalidParams.warnings[0], /有 8 条指标被忽略/)
  assert.match(invalidParams.warnings[0], /params\.n 必须是 1–500 的整数/)
  assert.match(invalidParams.warnings[0], /params\.width 必须在 \(0, 10\] 内/)

  const moreInvalid = normalizeDeclaredIndicators([
    { kind: 'boll', params: { width: true } },
    { kind: 'boll', params: { other: 2 } },
    { kind: 'ma', params: { width: 5 } },
    { kind: 'ma', window: 5, source: 'bogus' },
    { kind: 'ema', window: 10, params: { fast: 2 } },
    { kind: 'rsi', params: { fast: 3 } },
    { kind: 'kdj', params: [1, 2, 3] },
    { kind: 'rsi', window: 14, source: 'bogus' },
  ])
  assert.deepEqual(moreInvalid.indicators.map((indicator) => indicator.id), ['rsi:14'])
  assert.equal(moreInvalid.skipped, 7)

  // Fixed-input kinds keep their own effective params and ignore `source`.
  const fixedInput = normalizeDeclaredIndicators([
    { kind: 'atr', window: 24, source: 'bogus' },
    { kind: 'kdj', window: 9, source: 'returns' },
    { kind: 'macd', source: { recipe: 'unknown' } },
    { kind: 'ma', window: 5, source: 'returns' },
  ])
  assert.deepEqual(
    fixedInput.indicators.map((indicator) => indicator.id),
    ['atr:24', 'kdj:9-3-3', 'macd:12-26-9', 'ma:5@returns'],
  )
  assert.equal(fixedInput.indicators[0].input, undefined)
  assert.equal(fixedInput.indicators[1].input, undefined)
  assert.equal(fixedInput.indicators[2].input, undefined)
  assert.equal(fixedInput.indicators[3].input, 'returns')
  assert.equal(fixedInput.skipped, 0)
  // Fixed-input kinds keep their own effective params and ignore `source`.
  assert.equal(moreInvalid.indicators[0].input, undefined)

  const windows = normalizeDeclaredIndicators([
    { kind: 'ma', window: 9.5 },
    { kind: 'ma', window: 1.5 },
    { kind: 'ma', source: { recipe: 'zscore_cumsum', window: 2.5 } },
    { kind: 'ma', window: 5, source: { recipe: 'zscore_cumsum', window: 2 } },
    { kind: 'ma', window: 500 },
  ])
  assert.deepEqual(
    windows.indicators.map((indicator) => indicator.id),
    ['ma:5@zscore_cumsum:2', 'ma:500'],
  )
  assert.equal(windows.skipped, 3)
  assert.ok(windows.warnings.some((warning) => warning.includes('window 必须是 1–500 的整数')))
})

test('indicator declarations beyond the cap are truncated with a warning', () => {
  const entries = Array.from({ length: MAX_DECLARED_INDICATORS + 2 }, (_, index) => ({
    kind: 'ma',
    window: index + 1,
  }))
  const result = normalizeDeclaredIndicators(entries)
  assert.equal(result.indicators.length, MAX_DECLARED_INDICATORS)
  assert.equal(result.skipped, 2)
  assert.ok(result.warnings.some((warning) => warning.includes(`超过 ${MAX_DECLARED_INDICATORS} 条`)))
  assert.ok(result.warnings.some((warning) => warning.includes('已忽略 2 条')))
})

test('a partially valid declaration keeps valid indicators and reports the skipped entry', async (t) => {
  const run = await makeRun(t, {
    schema: 1,
    indicators: [
      { kind: 'ma', window: 20 },
      { kind: 'kdj', params: { n: 2.5 } },
      { kind: 'boll', window: 60 },
    ],
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.equal(payload.spec.mode, 'declared')
  assert.deepEqual(
    payload.spec.indicators.map((indicator) => indicator.id),
    ['ma:20', 'boll:60:width2'],
  )
  assert.ok(payload.quality.notes.some((note) => note.includes('有 1 条指标被忽略') && note.includes('params.n')))
  assert.equal(payload.quality.status, 'partial')
})

test('annotations and series beyond their caps are truncated with warnings', async (t) => {
  const annotations = Array.from({ length: MAX_CHART_ANNOTATIONS + 2 }, () => ({
    type: 'line',
    symbol: 'TEST.SH',
    mode: 'horizontal',
    price: 10.4,
  }))
  const series = Array.from({ length: MAX_CHART_SERIES + 1 }, (_, index) => ({
    id: `z${index}`,
    symbol: 'TEST.SH',
    source: { recipe: 'zscore_cumsum', window: 2 },
  }))
  const run = await makeRun(t, {
    schema: 1,
    indicators: [{ kind: 'ma', window: 20 }],
    annotations,
    series,
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.equal(payload.annotations.length, MAX_CHART_ANNOTATIONS)
  assert.equal(payload.series.length, MAX_CHART_SERIES)
  assert.ok(payload.quality.notes.some((note) => note.includes('annotations 超过 40 条')))
  assert.ok(payload.quality.notes.some((note) => note.includes('series 超过 3 条')))
})

test('readChartSpec reports malformed sections as warnings instead of throwing', async (t) => {
  const run = await makeRun(t, {
    schema: 1,
    indicators: 'nope',
    annotations: { not: 'an array' },
    series: 42,
  })
  const read = await readChartSpec(run.dir)
  assert.equal(read.present, true)
  assert.equal(read.error, null)
  assert.equal(read.indicators, null)
  assert.deepEqual(read.annotations, [])
  assert.deepEqual(read.series, [])
  assert.equal(read.warnings.length, 3)
  assert.ok(read.warnings.some((warning) => warning.includes('indicators 不是数组')))
  assert.ok(read.warnings.some((warning) => warning.includes('annotations 不是数组')))
  assert.ok(read.warnings.some((warning) => warning.includes('series 不是数组')))
})
