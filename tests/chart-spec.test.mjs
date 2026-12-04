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
