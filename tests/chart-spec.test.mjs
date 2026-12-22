import { test } from 'node:test'
import assert from 'node:assert/strict'

import { analyzeStrategySource } from '../dist/lib/chart/spec.js'

const analyze = (source) => analyzeStrategySource(source, { strategyFile: 'code/signal_engine.py' }).spec
const ids = (spec) => spec.indicators.map((indicator) => indicator.id)

test('recognizes momentum through a shifted division and resolves a class constant', () => {
  const spec = analyze(
    [
      'class SignalEngine:',
      '    LOOKBACK = 21',
      '',
      '    def generate(self, data_map):',
      '        m = own / own.shift(self.LOOKBACK) - 1.0',
    ].join('\n'),
  )
  assert.equal(spec.mode, 'inferred')
  assert.deepEqual(ids(spec), ['momentum:21'])
  assert.equal(spec.indicators[0].pane, 'separate')
  assert.equal(spec.indicators[0].evidence.line, 5)
})

test('recognizes dual moving averages declared as defaults and split over lines', () => {
  const spec = analyze(
    [
      'class SignalEngine:',
      '    def __init__(self, short_window: int = 11, long_window: int = 22):',
      '        self.short_window = short_window',
      '        self.long_window = long_window',
      '',
      '    def generate(self, data_map):',
      '        fast = close.rolling(',
      '            self.short_window, min_periods=self.short_window',
      '        ).mean()',
      '        slow = close.rolling(',
      '            self.long_window',
      '        ).mean()',
    ].join('\n'),
  )
  assert.equal(spec.mode, 'inferred')
  assert.deepEqual(ids(spec), ['ma:11', 'ma:22'])
  assert.equal(spec.indicators[0].pane, 'overlay')
})

test('resolves a dict parameter used through int()/subscript syntax', () => {
  const spec = analyze(
    [
      'P = {',
      '    "exit_mode": "ma",',
      '    "ma_window": 250,',
      '}',
      '',
      'class SignalEngine:',
      '    def _sig(self, df):',
      '        ma = px.rolling(int(P["ma_window"])).mean().values',
    ].join('\n'),
  )
  assert.deepEqual(ids(spec), ['ma:250'])
})

test('recognizes rolling volatility and a named ATR default', () => {
  const spec = analyze(
    [
      'class SignalEngine:',
      '    def generate(self, data_map):',
      '        vol = ret.rolling(30).std()',
      '        atr = compute_atr(df)',
    ].join('\n'),
  )
  assert.deepEqual(ids(spec), ['volatility:30', 'atr:14'])
  assert.equal(spec.indicators[1].pane, 'separate')
  // Named indicators are drawn with library-default parameters and marked as a
  // reference; pandas idioms recovered from source are exact and stay unmarked.
  assert.equal(spec.indicators[1].approx, true)
  assert.equal(spec.indicators[0].approx, undefined)
})

test('a literal CHART_INDICATORS declaration wins over inference', () => {
  const spec = analyze(
    [
      'CHART_INDICATORS = [',
      '    {"kind": "ma", "window": 20},',
      "    {'kind': 'rsi', 'window': 14},",
      ']',
      '',
      'class SignalEngine:',
      '    def generate(self, data_map):',
      '        x = close.rolling(5).mean()',
    ].join('\n'),
  )
  assert.equal(spec.mode, 'declared')
  assert.deepEqual(ids(spec), ['ma:20', 'rsi:14'])
  assert.ok(spec.indicators.every((indicator) => indicator.source === 'declared'))
})

test('falls back to reference MA5/MA20 when nothing is recognized', () => {
  const spec = analyze('class SignalEngine:\n    def generate(self, data_map):\n        return {}\n')
  assert.equal(spec.mode, 'default')
  assert.deepEqual(ids(spec), ['ma:5', 'ma:20'])
  assert.ok(spec.indicators.every((indicator) => indicator.source === 'default'))
})

test('comments never become indicators, and a one-day pct_change is ignored', () => {
  const spec = analyze(
    [
      'class SignalEngine:',
      '    # close.rolling(5).mean() and rsi',
      '    def generate(self, data_map):',
      '        r = close.pct_change()',
    ].join('\n'),
  )
  assert.equal(spec.mode, 'default')
})

test('the analyzer is bounded to eight indicators', () => {
  const lines = ['class SignalEngine:', '    def generate(self, data_map):']
  for (const window of [3, 5, 8, 10, 13, 15, 20, 34, 55, 89]) {
    lines.push(`        m${window} = close.rolling(${window}).mean()`)
  }
  const spec = analyze(lines.join('\n'))
  assert.equal(spec.indicators.length, 8)
})

test('a one-line CHART_INDICATORS literal is recognized and parsed', () => {
  const spec = analyze(
    [
      'CHART_INDICATORS = [{"kind": "ma", "window": 20}, {"kind": "rsi", "window": 14}]',
      '',
      'class SignalEngine:',
      '    def generate(self, data_map):',
      '        x = close.rolling(5).mean()',
    ].join('\n'),
  )
  assert.equal(spec.mode, 'declared')
  assert.deepEqual(ids(spec), ['ma:20', 'rsi:14'])

  const singleQuoted = analyze(
    ["CHART_INDICATORS = [{'kind': 'boll', 'window': 60}, {'kind': 'kdj', 'params': {'n': 14}},]"].join('\n'),
  )
  assert.equal(singleQuoted.mode, 'declared')
  assert.deepEqual(ids(singleQuoted), ['boll:60:width2', 'kdj:14-3-3'])
})

test('a CHART_INDICATORS literal with a bad entry keeps the valid ones and warns', () => {
  const result = analyzeStrategySource(
    [
      'CHART_INDICATORS = [',
      '    {"kind": "ma", "window": 20},',
      '    {"kind": "kdj", "params": {"n": 2.5}},',
      ']',
    ].join('\n'),
    { strategyFile: 'code/signal_engine.py' },
  )
  assert.equal(result.spec.mode, 'declared')
  assert.deepEqual(result.spec.indicators.map((indicator) => indicator.id), ['ma:20'])
  assert.ok(result.warnings.some((warning) => warning.includes('CHART_INDICATORS')))
  assert.ok(result.warnings.some((warning) => warning.includes('有 1 条指标被忽略')))
  assert.ok(result.warnings.some((warning) => warning.includes('params.n')))
})

test('EWM and pct_change windows are inferred from source', () => {
  const spec = analyze(
    [
      'class SignalEngine:',
      '    span = 10',
      '',
      '    def generate(self, data_map):',
      '        fast = close.ewm(span=self.span, adjust=False).mean()',
      '        slow = close.ewm(span=30).mean()',
      '        r5 = close.pct_change(5)',
      '        r20 = close.pct_change(periods=20)',
      '        daily = close.pct_change()',
    ].join('\n'),
  )
  assert.equal(spec.mode, 'inferred')
  assert.deepEqual(ids(spec), ['momentum:5', 'momentum:20', 'ema:10', 'ema:30'])
})

test('named indicators keep distinct ids derived from their effective params', () => {
  const spec = analyze(
    [
      'class SignalEngine:',
      '    def generate(self, data_map):',
      '        r = rsi(close, 14)',
      '        m = macd(close)',
      '        k = kdj(df)',
      '        b = boll(close, 20)',
      '        a = atr(df, 14)',
    ].join('\n'),
  )
  const names = ids(spec)
  for (const expected of ['rsi:14', 'macd:12-26-9', 'kdj:9-3-3', 'boll:20:width2', 'atr:14']) {
    assert.ok(names.includes(expected), `missing ${expected} in ${names.join(', ')}`)
  }
  assert.equal(new Set(names).size, names.length)
  // Labels follow the same effective parameters.
  const byId = new Map(spec.indicators.map((indicator) => [indicator.id, indicator]))
  assert.equal(byId.get('macd:12-26-9').label, 'MACD(12,26,9)')
  assert.equal(byId.get('boll:20:width2').label, 'BOLL(20,2)')
  assert.equal(byId.get('kdj:9-3-3').label, 'KDJ(9,3,3)')
})

test('source inference beyond eight indicators reports the truncation as a warning', () => {
  const lines = ['class SignalEngine:', '    def generate(self, data_map):']
  for (const window of [3, 5, 8, 10, 13, 15, 20, 34, 55, 89]) {
    lines.push(`        m${window} = close.rolling(${window}).mean()`)
  }
  const result = analyzeStrategySource(lines.join('\n'), { strategyFile: 'code/signal_engine.py' })
  assert.equal(result.spec.indicators.length, 8)
  assert.ok(result.warnings.some((warning) => warning.includes('超过 8 条') && warning.includes('已忽略 2 条')))
})

test('a commented-out CHART_INDICATORS assignment is ignored', () => {
  const commented = analyze(
    [
      'class SignalEngine:',
      '    # CHART_INDICATORS = [{"kind": "ma", "window": 20}]',
      '    def generate(self, data_map):',
      '        x = close.rolling(5).mean()',
    ].join('\n'),
  )
  assert.equal(commented.mode, 'inferred')
  assert.deepEqual(ids(commented), ['ma:5'])

  // A real assignment after a commented one still wins.
  const both = analyze(
    [
      '# CHART_INDICATORS = [{"kind": "ma", "window": 99}]',
      'CHART_INDICATORS = [{"kind": "ma", "window": 20}]',
      'class SignalEngine:',
      '    def generate(self, data_map):',
      '        x = close.rolling(5).mean()',
    ].join('\n'),
  )
  assert.equal(both.mode, 'declared')
  assert.deepEqual(ids(both), ['ma:20'])
})
