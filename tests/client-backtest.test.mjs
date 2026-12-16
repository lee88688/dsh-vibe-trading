/**
 * Client chart logic tests (CLIENT-2/3/4/5/6/12/13 + the shared title helpers).
 *
 * These import the pure client modules directly (Node 24 strips the TypeScript
 * types) and drive the chart mount with an in-memory chart runtime, so the
 * canonical time axis, payload validation, indicator selection, effective
 * symbol, palette-derived colors and incremental range/focus updates are
 * covered without a browser or a canvas.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildChartPayload } from '../dist/lib/chart/build.js'

import {
  VOLUME_SUB_VALUE,
  alphaColor,
  buildPaneLayout,
  buildSubOptions,
  effectiveIndicator,
  effectiveSymbol,
  formatChartTime,
  indicatorSubValue,
  initialSubValue,
  isChartTime,
  kindSubValue,
  logicalRangeFor,
  markersFor,
  normalizedIndicator,
  resolveSubSelection,
  usesNumericTime,
} from '../client/backtest/model.ts'
import {
  CHART_FETCH_TIMEOUT_MS,
  displayRunKey,
  fetchChartPayload,
  parseChartResult,
  resourceAddress,
  runKeyFromAddress,
  runKeyFromNavigation,
  titleForRunKey,
  titleFromAddress,
  validateChartResult,
} from '../client/backtest/payload.ts'
import { mountBacktestChart, readFontFamily, readPalette } from '../client/backtest/chart-mount.ts'
import { clampLabelLeft } from '../client/backtest/annotations.ts'
import { computeTopDrawdowns, drawdownZones } from '../src/lib/chart/diagnosis.ts'
import { subSeries } from '../src/lib/chart/indicators.ts'
import { clone, makeDailyPayload, makeIntradayPayload, utc } from './fixtures/chart-client/payloads.mjs'
import { TEST_PALETTE, drawPrimitive, makeFakeChartRuntime } from './fixtures/chart-client/fake-chart.mjs'

function zonesOf(payload) {
  const episodes = computeTopDrawdowns(payload.equity.dates, payload.equity.equity, 6)
  const last = payload.equity.dates[payload.equity.dates.length - 1] ?? ''
  return { episodes, zones: drawdownZones(episodes, last) }
}

function mountWith(payload, overrides = {}) {
  const fake = makeFakeChartRuntime()
  const host = { clientWidth: 800 }
  const controller = mountBacktestChart(host, {
    payload,
    symbol: 'BBB.SH',
    overlayIds: [],
    subValue: VOLUME_SUB_VALUE,
    range: 'ALL',
    zones: [],
    focus: null,
    themeTick: 0,
    runtime: fake.runtime,
    palette: TEST_PALETTE,
    fontFamily: '',
    ...overrides,
  })
  return { ...fake, host, controller }
}

/* ------------------------------------------------------------------------- */
/* CLIENT-2: canonical ChartTime (string dates + UTC epoch seconds)            */
/* ------------------------------------------------------------------------- */

test('formatChartTime keeps date strings and renders epoch seconds in UTC', () => {
  assert.equal(formatChartTime('2024-01-02'), '2024-01-02')
  assert.equal(formatChartTime('2024-01-02 16:00:00'), '2024-01-02 16:00:00')
  assert.equal(formatChartTime(utc(2024, 1, 2, 16, 0)), '2024-01-02 16:00')
  assert.equal(formatChartTime(utc(2024, 1, 2, 16, 0, 5)), '2024-01-02 16:00:05')
  assert.equal(formatChartTime(utc(2024, 1, 3, 0, 30)), '2024-01-03 00:30')
  // The UTC rendering keeps a date-only canonical time from shifting a day.
  assert.equal(formatChartTime(utc(2024, 1, 2, 16, 0)), '2024-01-02 16:00')
  assert.equal(formatChartTime(Number.NaN), '—')
  assert.equal(formatChartTime(Number.POSITIVE_INFINITY), '—')
  assert.equal(formatChartTime(null), '—')
  assert.equal(formatChartTime(undefined), '—')
  assert.equal(isChartTime('2024-01-02'), true)
  assert.equal(isChartTime(1704211200), true)
  assert.equal(isChartTime(Number.NaN), false)
  assert.equal(isChartTime({}), false)
})

test('usesNumericTime detects intraday payloads and daily payloads', () => {
  const daily = makeDailyPayload()
  const intraday = makeIntradayPayload()
  assert.equal(usesNumericTime(daily, 'BBB.SH'), false)
  assert.equal(usesNumericTime(intraday, 'AAA.SH'), true)

  // Equity (or any other time-bearing field) using epoch seconds is enough.
  const numericEquity = clone(daily)
  numericEquity.equity.dates = numericEquity.equity.dates.map((_, index) => utc(2024, 1, 2 + index, 16, 0))
  assert.equal(usesNumericTime(numericEquity, 'BBB.SH'), true)

  const empty = clone(daily)
  empty.symbols = []
  empty.equity.dates = []
  empty.trades = []
  empty.weights.dates = []
  empty.series = []
  empty.annotations = []
  assert.equal(usesNumericTime(empty), false)
})

test('markersFor filters by bar time identity and uses palette colors (numeric included)', () => {
  const daily = makeDailyPayload()
  const bars = daily.symbols.find((entry) => entry.code === 'BBB.SH').bars
  const times = new Set(bars.map((bar) => bar[0]))
  const colors = { up: TEST_PALETTE.up, down: TEST_PALETTE.down }
  const markers = markersFor(daily.trades.filter((trade) => trade.code === 'BBB.SH'), times, colors)
  assert.equal(markers.length, 3)
  assert.deepEqual(
    markers.map((marker) => [marker.time, marker.shape, marker.position, marker.color, marker.text]),
    [
      ['2024-01-03', 'arrowUp', 'belowBar', TEST_PALETTE.up, 'B'],
      ['2024-01-05', 'arrowDown', 'aboveBar', TEST_PALETTE.down, 'S 50'],
      ['2024-01-08', 'arrowUp', 'belowBar', TEST_PALETTE.up, 'B'],
    ],
  )

  const intraday = makeIntradayPayload()
  const intradayTimes = new Set(intraday.symbols[0].bars.map((bar) => bar[0]))
  const numericMarkers = markersFor(intraday.trades, intradayTimes, colors)
  assert.deepEqual(
    numericMarkers.map((marker) => marker.time),
    [utc(2024, 1, 2, 16, 0), utc(2024, 1, 2, 17, 0)],
    'both fixture trades sit on a bar time',
  )
  assert.equal(typeof numericMarkers[0].time, 'number')

  // Defensive: an off-grid trade (an older run or a hand-edited payload; the
  // current host skips such a row while parsing) must not become a marker.
  const offGrid = clone(intraday)
  offGrid.trades.push({
    time: utc(2024, 1, 2, 16, 30),
    code: 'AAA.SH',
    side: 'sell',
    price: 101.5,
    qty: 100,
    event: 'exit',
    pnl: 50,
    returnPct: 0.5,
    reason: 'off-grid',
    holdingBars: 0,
  })
  const defensive = markersFor(offGrid.trades, intradayTimes, colors)
  assert.equal(defensive.length, 2, 'a trade whose time has no bar is filtered out')
  assert.equal(defensive.some((marker) => marker.time === utc(2024, 1, 2, 16, 30)), false)
})

/* ------------------------------------------------------------------------- */
/* CLIENT-4: sub-indicator dropdown keyed by indicator id                     */
/* ------------------------------------------------------------------------- */

test('buildSubOptions lists same-kind indicators by id and keeps fallback kinds', () => {
  const daily = makeDailyPayload()
  const options = buildSubOptions(daily.spec)
  assert.deepEqual(
    options.map((option) => option.value),
    [
      indicatorSubValue('rsi:6'),
      indicatorSubValue('rsi:14'),
      indicatorSubValue('macd:12-26-9'),
      indicatorSubValue('kdj:9-3-3'),
      VOLUME_SUB_VALUE,
      kindSubValue('momentum'),
      kindSubValue('volatility'),
      kindSubValue('atr'),
    ],
  )
  assert.deepEqual(
    options.slice(0, 4).map((option) => option.label),
    ['RSI(6)', 'RSI(14)', 'MACD(12,26,9)', 'KDJ(9,3,3)'],
  )
  // Same-kind indicators have distinct values and labels.
  assert.notEqual(options[0].value, options[1].value)
  assert.notEqual(options[0].label, options[1].label)
  // Indicators with a non-close input get their own pane and are not sub options.
  assert.equal(options.some((option) => option.value.includes('zscore')), false)
  // Overlay indicators are not sub options.
  assert.equal(options.some((option) => option.value === indicatorSubValue('ma:5')), false)
  assert.equal(initialSubValue(daily.spec), indicatorSubValue('rsi:6'))

  const bare = buildSubOptions({ mode: 'default', indicators: [], strategyFile: null })
  assert.deepEqual(
    bare.map((option) => option.value),
    [VOLUME_SUB_VALUE, kindSubValue('momentum'), kindSubValue('volatility'), kindSubValue('rsi'), kindSubValue('macd'), kindSubValue('kdj'), kindSubValue('atr')],
  )
  assert.equal(initialSubValue({ mode: 'default', indicators: [], strategyFile: null }), VOLUME_SUB_VALUE)
  assert.equal(initialSubValue(null), VOLUME_SUB_VALUE)
})

test('resolveSubSelection selects the exact indicator id, not the first of its kind', () => {
  const daily = makeDailyPayload()
  const six = resolveSubSelection(daily.spec, indicatorSubValue('rsi:6'))
  const fourteen = resolveSubSelection(daily.spec, indicatorSubValue('rsi:14'))
  assert.equal(six.mode, 'indicator')
  assert.equal(six.indicator.id, 'rsi:6')
  assert.equal(six.effective.window, 6)
  assert.equal(fourteen.mode, 'indicator')
  assert.equal(fourteen.indicator.id, 'rsi:14')
  assert.equal(fourteen.effective.window, 14)

  const fallback = resolveSubSelection(daily.spec, kindSubValue('atr'))
  assert.deepEqual(fallback, { mode: 'kind', kind: 'atr', effective: { kind: 'atr', window: 14 } })
  assert.deepEqual(resolveSubSelection(daily.spec, VOLUME_SUB_VALUE), { mode: 'volume' })
  // Removed/unknown ids degrade to volume instead of drawing nothing or crashing.
  assert.deepEqual(resolveSubSelection(daily.spec, indicatorSubValue('rsi:99')), { mode: 'volume' })
  assert.deepEqual(resolveSubSelection(daily.spec, 'garbage'), { mode: 'volume' })
  assert.deepEqual(resolveSubSelection(daily.spec, kindSubValue('ma')), { mode: 'volume' })
  // An indicator id containing colons survives parsing.
  assert.deepEqual(resolveSubSelection(daily.spec, indicatorSubValue('kdj:9-3-3')).indicator.id, 'kdj:9-3-3')
})

test('effectiveIndicator clamps defensive parameters (SDK defaults/validated spec)', () => {
  const base = { id: 'x', label: 'x', pane: 'separate', source: 'declared' }
  assert.deepEqual(effectiveIndicator({ ...base, kind: 'kdj', params: { n: 0, k: -3, d: 2.9 } }), {
    kind: 'kdj',
    n: 1,
    k: 1,
    d: 2,
  })
  assert.deepEqual(effectiveIndicator({ ...base, kind: 'kdj', window: 14 }), { kind: 'kdj', n: 14, k: 3, d: 3 })
  assert.deepEqual(effectiveIndicator({ ...base, kind: 'macd', params: { fast: 0.5, slow: 9999, signal: 8.9 } }), {
    kind: 'macd',
    fast: 1,
    slow: 500,
    signal: 8,
  })
  assert.deepEqual(effectiveIndicator({ ...base, kind: 'boll', window: 0, params: { width: 0 } }), {
    kind: 'boll',
    window: 1,
    width: 2,
  })
  assert.deepEqual(effectiveIndicator({ ...base, kind: 'boll', window: 20, params: { width: 99 } }), {
    kind: 'boll',
    window: 20,
    width: 10,
  })
  assert.deepEqual(effectiveIndicator({ ...base, kind: 'momentum' }), { kind: 'momentum', window: 21 })
  assert.deepEqual(effectiveIndicator({ ...base, kind: 'volatility' }), { kind: 'volatility', window: 20 })
  assert.deepEqual(effectiveIndicator({ ...base, kind: 'rsi' }), { kind: 'rsi', window: 14 })
  assert.deepEqual(effectiveIndicator({ ...base, kind: 'ma', window: 7 }), { kind: 'ma', window: 7 })
  assert.deepEqual(effectiveIndicator(undefined, 'atr'), { kind: 'atr', window: 14 })

  const boll = normalizedIndicator({ ...base, kind: 'boll', window: 20, params: { width: -1 } })
  assert.equal(boll.params.width, 2)
  assert.equal(boll.window, 20)
})

/* ------------------------------------------------------------------------- */
/* CLIENT-5: effective symbol                                                 */
/* ------------------------------------------------------------------------- */

test('client validator accepts the real host payload from the chart-run fixture', async (t) => {
  const fixture = fileURLToPath(new URL('./fixtures/chart-run/', import.meta.url))
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dvt-client-contract-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  const runs = path.join(root, 'runs')
  const dir = path.join(runs, 'fixture-run')
  await fsp.mkdir(runs, { recursive: true })
  await fsp.cp(fixture, dir, { recursive: true })
  // Patch the two location-dependent fields so the host payload is complete.
  const strategyPath = path.join(dir, 'code/signal_engine.py')
  const strategy = await fsp.readFile(strategyPath, 'utf8')
  const cardPath = path.join(dir, 'run_card.json')
  const card = JSON.parse(await fsp.readFile(cardPath, 'utf8'))
  card.run_dir = dir
  card.reproducibility.strategy_hash = createHash('sha256').update(strategy, 'utf8').digest('hex')
  await fsp.writeFile(cardPath, JSON.stringify(card, null, 2))

  const payload = await buildChartPayload(runs, 'fixture-run')
  assert.equal(payload.ok, true)
  assert.equal(payload.quality.status, 'ok')
  const validated = validateChartResult(payload)
  assert.equal(validated.ok, true, validated.ok ? '' : JSON.stringify(validated.error))

  // Round-trip through JSON exactly as the browser fetch does.
  const parsed = parseChartResult(JSON.stringify(payload))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.symbols[0].bars.length, payload.symbols[0].bars.length)
})

test('client chart fixtures stay within the host annotation tolerance and bar grid', () => {
  for (const [label, payload] of [
    ['daily', makeDailyPayload()],
    ['intraday', makeIntradayPayload()],
  ]) {
    const barsByCode = new Map(payload.symbols.map((entry) => [entry.code, entry.bars]))
    for (const [code, bars] of barsByCode) {
      const times = new Set(bars.map((bar) => bar[0]))
      const low = Math.min(...bars.map((bar) => bar[3]))
      const high = Math.max(...bars.map((bar) => bar[2]))
      const slack = (high - low) * 0.01
      const expectPrice = (price, where) => {
        assert.equal(typeof price, 'number', `${label} ${where} has a numeric price`)
        assert.ok(
          price >= low - slack && price <= high + slack,
          `${label} ${where}: price ${price} outside host range [${low}, ${high}] ±1% (${slack})`,
        )
      }
      const expectTime = (time, where) => {
        assert.ok(times.has(time), `${label} ${where}: time ${String(time)} has no ${code} bar`)
      }
      for (const annotation of payload.annotations.filter((entry) => entry.symbol === code)) {
        const where = `${annotation.type}${annotation.mode ? `/${annotation.mode}` : ''} "${annotation.label ?? ''}"`
        if (annotation.type === 'line' && annotation.mode === 'vertical') expectTime(annotation.time, where)
        if (annotation.type === 'line' && annotation.mode === 'horizontal') expectPrice(annotation.price, where)
        if (annotation.type !== 'line' || annotation.mode === 'segment') {
          for (const anchor of ['from', 'to']) {
            if (annotation[anchor] === undefined) continue
            expectTime(annotation[anchor].time, `${where} ${anchor}`)
            expectPrice(annotation[anchor].price, `${where} ${anchor}`)
          }
        }
        if (annotation.type === 'point') {
          expectTime(annotation.time, where)
          expectPrice(annotation.price, where)
        }
      }
      // Every trade must be placeable by the host: its time is a real bar time
      // and its fill price lies inside that symbol's bar range.
      for (const trade of payload.trades.filter((entry) => entry.code === code)) {
        expectTime(trade.time, `trade ${trade.side}`)
        assert.equal(typeof trade.price, 'number', `${label} trade ${trade.side} has a numeric price`)
        assert.ok(
          trade.price >= low && trade.price <= high,
          `${label} trade ${trade.side}: price ${trade.price} outside bar range [${low}, ${high}]`,
        )
      }
    }
    assert.equal(new Set(payload.symbols.map((entry) => entry.code)).size, payload.symbols.length)
  }
})

test('a host-built payload with a declared chart_spec round-trips through client validation and mount', async (t) => {
  const fixture = fileURLToPath(new URL('./fixtures/chart-run/', import.meta.url))
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dvt-client-roundtrip-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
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
  // Valid against the chart-run fixture bars: [2024-01-01..04], low 9.8, high 10.9.
  await fsp.writeFile(
    path.join(dir, 'chart_spec.json'),
    JSON.stringify(
      {
        schema: 1,
        indicators: [
          { kind: 'ma', window: 2 },
          { kind: 'rsi', window: 2 },
          { kind: 'boll', window: 3, params: { width: 2 } },
        ],
        annotations: [
          { type: 'line', symbol: 'TEST.SH', mode: 'horizontal', price: 10.6, label: '压力位', tone: 'warn', lineStyle: 'dashed' },
          { type: 'line', symbol: 'TEST.SH', mode: 'vertical', time: '2024-01-03', label: '事件' },
          {
            type: 'line',
            symbol: 'TEST.SH',
            mode: 'segment',
            from: { time: '2024-01-01', price: 10.2 },
            to: { time: '2024-01-04', price: 10.8 },
            extend: 'right',
            label: '趋势',
          },
          {
            type: 'box',
            symbol: 'TEST.SH',
            from: { time: '2024-01-02', price: 10.2 },
            to: { time: '2024-01-04', price: 10.7 },
            label: '区间',
          },
          { type: 'point', symbol: 'TEST.SH', time: '2024-01-03', price: 10.7, icon: 'arrowUp', label: '突破' },
        ],
        series: [
          {
            id: 'z',
            label: 'z-score 累积',
            symbol: 'TEST.SH',
            pane: 'separate',
            source: { recipe: 'zscore_cumsum', window: 2 },
          },
        ],
      },
      null,
      2,
    ),
  )

  const payload = await buildChartPayload(runs, 'fixture-run')
  assert.equal(payload.ok, true)
  assert.equal(payload.spec.mode, 'declared')
  assert.equal(payload.spec.declaredIn, 'chart_spec.json')
  assert.deepEqual(
    payload.spec.indicators.map((indicator) => indicator.id),
    ['ma:2', 'rsi:2', 'boll:3:width2'],
  )
  assert.equal(payload.annotations.length, 5)
  assert.equal(payload.series.length, 1)
  assert.equal(payload.series[0].points.length, 4)
  assert.equal(payload.quality.status, 'ok', JSON.stringify(payload.quality))

  // The same JSON text the browser receives passes the runtime validator.
  const validated = validateChartResult(payload)
  assert.equal(validated.ok, true, validated.ok ? '' : JSON.stringify(validated.error))
  const parsed = parseChartResult(JSON.stringify(payload))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.annotations.length, 5)

  // Mount the parsed payload with the fake runtime: the real host output must
  // reach the chart path with anchors, markers and recomputed series intact.
  const fake = makeFakeChartRuntime()
  const { zones } = zonesOf(parsed)
  const controller = mountBacktestChart(
    { clientWidth: 800 },
    {
      payload: parsed,
      symbol: effectiveSymbol(parsed),
      overlayIds: parsed.spec.indicators
        .filter((indicator) => indicator.pane === 'overlay')
        .map((indicator) => indicator.id),
      subValue: initialSubValue(parsed.spec),
      range: 'ALL',
      zones,
      focus: null,
      runtime: fake.runtime,
      palette: TEST_PALETTE,
      fontFamily: '',
    },
  )
  assert.equal(effectiveSymbol(parsed), 'TEST.SH')
  assert.equal(fake.state.charts.length, 1)
  const chart = fake.state.charts[0]
  // candle + MA2 + BOLL(mid/upper/lower) + RSI2 + target/actual weights +
  // equity + benchmark + drawdown + custom z-score series.
  assert.equal(chart.seriesList.length, 12)
  assert.equal(chart.seriesList[0].data.length, 4)
  // Five base panes (price/sub/weights/equity/drawdown) plus one per custom series.
  assert.equal(chart.panes().length, 6)
  assert.equal(chart.options.height, 830)
  assert.equal(chart.seriesList[0].primitives.length, 2, 'zone + annotation primitives attach to the candle')
  const annotationDraw = drawPrimitive(chart.seriesList[0].primitives[1], { width: 400, height: 200 })
  assert.deepEqual(
    annotationDraw.texts.map((entry) => entry.text).sort(),
    ['压力位', '区间', '事件', '突破', '趋势'].sort(),
    'the sidecar annotations reach the canvas with their labels',
  )
  assert.equal(fake.state.markers.length, 1)
  assert.equal(fake.state.markers[0].markers.length, 2)
  controller.destroy()
  assert.equal(chart.removed, true)
})

test('effectiveSymbol prefers run.codes[0] only when a price series exists', () => {
  const daily = makeDailyPayload()
  assert.equal(effectiveSymbol(daily), 'BBB.SH', 'run.codes[0] exists in symbols')

  const unknownCode = clone(daily)
  unknownCode.run.codes = ['MISSING.SH', 'AAA.SH']
  assert.equal(effectiveSymbol(unknownCode), 'AAA.SH', 'unknown first code falls back to symbols[0]')

  const emptyCodes = clone(daily)
  emptyCodes.run.codes = []
  assert.equal(effectiveSymbol(emptyCodes), 'AAA.SH')

  const noSymbols = clone(daily)
  noSymbols.symbols = []
  assert.equal(effectiveSymbol(noSymbols), '')

  const onlySecond = clone(daily)
  onlySecond.run.codes = ['AAA.SH']
  assert.equal(effectiveSymbol(onlySecond), 'AAA.SH')
})

/* ------------------------------------------------------------------------- */
/* CLIENT-3: runtime payload validation + fetch error/abort/timeout behavior  */
/* ------------------------------------------------------------------------- */

test('validChart validation accepts canonical daily and intraday payloads', () => {
  const daily = makeDailyPayload()
  const intraday = makeIntradayPayload()
  assert.equal(validateChartResult(daily).ok, true)
  assert.equal(validateChartResult(intraday).ok, true)
  assert.equal(parseChartResult(JSON.stringify(daily)).ok, true)
  assert.equal(parseChartResult(JSON.stringify(intraday)).ok, true)
})

test('host error payloads keep their code; malformed responses become one bad-response', () => {
  const hostError = { schema: 1, ok: false, error: { code: 'run-not-found', message: '找不到回测 run' } }
  for (const status of [200, 404, 500]) {
    const result = parseChartResult(JSON.stringify(hostError), status)
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'run-not-found')
    assert.equal(result.error.message, '找不到回测 run')
  }

  // Non-JSON / HTML error pages carry the HTTP status in the message.
  const html = parseChartResult('<html>Bad Gateway</html>', 502)
  assert.equal(html.ok, false)
  assert.equal(html.error.code, 'bad-response')
  assert.match(html.error.message, /非 JSON/)
  assert.match(html.error.message, /502/)

  // A non-2xx response cannot claim success.
  const mismatch = parseChartResult(JSON.stringify(makeDailyPayload()), { status: 500, ok: false })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.error.code, 'bad-response')
  assert.match(mismatch.error.message, /HTTP 状态|标记成功|失败 HTTP/)

  // Error shapes are validated too.
  for (const body of [
    { schema: 1, ok: false },
    { schema: 1, ok: false, error: null },
    { schema: 1, ok: false, error: { code: 'x' } },
    { schema: 1, ok: false, error: { code: '', message: 'x' } },
    { schema: 1, ok: false, error: { code: 'x', message: 3 } },
  ]) {
    const result = parseChartResult(JSON.stringify(body))
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'bad-response', JSON.stringify(body))
  }
})

test('invalid payload shapes are rejected as bad-response with the offending path', () => {
  const daily = makeDailyPayload()
  const mutations = [
    ['non-object', null],
    ['schema', { ...clone(daily), schema: 2 }],
    ['ok type', { ...clone(daily), ok: 'true' }],
    ['missing run', (() => { const payload = clone(daily); delete payload.run; return payload })()],
    ['missing run.codes', (() => { const payload = clone(daily); delete payload.run.codes; return payload })()],
    ['symbols type', { ...clone(daily), symbols: {} }],
    ['symbols code', (() => { const payload = clone(daily); payload.symbols[0].code = ''; return payload })()],
    ['duplicate symbol', (() => { const payload = clone(daily); payload.symbols[1].code = 'AAA.SH'; return payload })()],
    ['bar time', (() => { const payload = clone(daily); payload.symbols[0].bars[0][0] = null; return payload })()],
    ['bar close', (() => { const payload = clone(daily); payload.symbols[0].bars[0][4] = '10'; return payload })()],
    ['trade side', (() => { const payload = clone(daily); payload.trades[0].side = 'short'; return payload })()],
    ['trade time', (() => { const payload = clone(daily); payload.trades[0].time = {}; return payload })()],
    ['weights dates', (() => { const payload = clone(daily); delete payload.weights.dates; return payload })()],
    ['weights actual', (() => { const payload = clone(daily); payload.weights.actual['AAA.SH'] = 'oops'; return payload })()],
    ['rebalance entries', (() => { const payload = clone(daily); delete payload.rebalances[0].entries; return payload })()],
    ['equity dates', (() => { const payload = clone(daily); payload.equity.dates = []; return payload })()],
    ['equity length', (() => { const payload = clone(daily); payload.equity.equity.pop(); return payload })()],
    ['benchmark missing', (() => { const payload = clone(daily); delete payload.equity.benchmark; return payload })()],
    ['spec indicators', (() => { const payload = clone(daily); payload.spec.indicators = {}; return payload })()],
    ['indicator id', (() => { const payload = clone(daily); payload.spec.indicators[0].id = ''; return payload })()],
    ['duplicate indicator id', (() => { const payload = clone(daily); payload.spec.indicators[1].id = 'ma:5'; return payload })()],
    ['indicator params', (() => { const payload = clone(daily); payload.spec.indicators[0].params = { window: '5' }; return payload })()],
    ['indicator input', (() => { const payload = clone(daily); payload.spec.indicators[5].input = { recipe: 'other', window: 5 }; return payload })()],
    ['annotation type', (() => { const payload = clone(daily); payload.annotations[0].type = 'circle'; return payload })()],
    ['annotation box', (() => { const payload = clone(daily); delete payload.annotations[2].to; return payload })()],
    ['series point', (() => { const payload = clone(daily); payload.series[0].points[0].value = null; return payload })()],
    ['quality notes', (() => { const payload = clone(daily); delete payload.quality.notes; return payload })()],
  ]
  for (const [label, value] of mutations) {
    const result = validateChartResult(value)
    assert.equal(result.ok, false, label)
    assert.equal(result.error.code, 'bad-response', label)
    assert.ok(result.error.message.length > 0, label)
    assert.match(result.error.message, /响应|schema|字段|缺少|失败|非 JSON|不受支持/, label)
  }
  // Missing optional trade fields (returnPct / qty / pnl) stays valid.
  const missingReturn = clone(daily)
  delete missingReturn.trades[2].returnPct
  assert.equal(validateChartResult(missingReturn).ok, true)

  // Mixed daily-string and epoch-second times violate the canonical axis.
  const mixed = clone(daily)
  mixed.trades[0].time = utc(2024, 1, 3, 16, 0)
  const mixedResult = validateChartResult(mixed)
  assert.equal(mixedResult.ok, false)
  assert.equal(mixedResult.error.code, 'bad-response')
  assert.match(mixedResult.error.message, /时间轴|混用/)
})

function jsonResponse(body, { status = 200, ok = status >= 200 && status < 300 } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return { status, ok, text: async () => text }
}

test('fetchChartPayload fetches the document-relative route and validates the body', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })
  const payload = makeDailyPayload()
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return jsonResponse(payload)
  }
  const controller = new AbortController()
  const result = await fetchChartPayload('dir/run 1', controller.signal)
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'api/vibe-trading.backtest?run=dir%2Frun%201')
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(calls[0].init.headers.accept, 'application/json')
  assert.ok(calls[0].init.signal instanceof AbortSignal)
  assert.equal(CHART_FETCH_TIMEOUT_MS, 20_000)
})

test('fetchChartPayload maps transport/body failures to structured retryable errors', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  globalThis.fetch = async () => jsonResponse('<html>500</html>', { status: 500 })
  const html = await fetchChartPayload('dir/run-1')
  assert.equal(html.ok, false)
  assert.equal(html.error.code, 'bad-response')
  assert.match(html.error.message, /HTTP 500/)

  globalThis.fetch = async () => jsonResponse({ schema: 1, ok: true }, { status: 200 })
  const malformed = await fetchChartPayload('dir/run-1')
  assert.equal(malformed.ok, false)
  assert.equal(malformed.error.code, 'bad-response')

  globalThis.fetch = async () => jsonResponse({ schema: 1, ok: false, error: { code: 'equity-missing', message: '缺少 equity.csv' } }, { status: 404 })
  const hostError = await fetchChartPayload('dir/run-1')
  assert.equal(hostError.ok, false)
  assert.equal(hostError.error.code, 'equity-missing')
  assert.equal(hostError.error.message, '缺少 equity.csv')

  globalThis.fetch = async () => {
    throw new TypeError('fetch failed: ECONNREFUSED')
  }
  const network = await fetchChartPayload('dir/run-1')
  assert.equal(network.ok, false)
  assert.equal(network.error.code, 'network')
  assert.match(network.error.message, /ECONNREFUSED/)

  globalThis.fetch = async () => ({ status: 200, ok: true })
  const noText = await fetchChartPayload('dir/run-1')
  assert.equal(noText.ok, false)
  assert.equal(noText.error.code, 'bad-response')

  globalThis.fetch = async () => ({
    status: 200,
    ok: true,
    text: async () => {
      throw new Error('body stream failed')
    },
  })
  const bodyError = await fetchChartPayload('dir/run-1')
  assert.equal(bodyError.ok, false)
  assert.equal(bodyError.error.code, 'bad-response')
  assert.match(bodyError.error.message, /body stream failed/)
})

test('fetchChartPayload times out a hung request with a retryable timeout error', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })
  let aborted = false
  globalThis.fetch = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener(
        'abort',
        () => {
          aborted = true
          reject(new DOMException('The operation was aborted.', 'AbortError'))
        },
        { once: true },
      )
    })
  const started = Date.now()
  const result = await fetchChartPayload('dir/run-1', undefined, 25)
  assert.equal(aborted, true)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'timeout')
  assert.match(result.error.message, /超时/)
  assert.ok(Date.now() - started < 1000)
})

test('fetchChartPayload propagates caller aborts (unmount) without turning them into errors', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })
  let aborted = false
  globalThis.fetch = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener(
        'abort',
        () => {
          aborted = true
          reject(new DOMException('The operation was aborted.', 'AbortError'))
        },
        { once: true },
      )
    })
  const controller = new AbortController()
  const pending = fetchChartPayload('dir/run-1', controller.signal)
  await Promise.resolve()
  controller.abort()
  await assert.rejects(pending, (error) => error?.name === 'AbortError')
  assert.equal(aborted, true)

  let called = false
  globalThis.fetch = async () => {
    called = true
    return jsonResponse(makeDailyPayload())
  }
  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(fetchChartPayload('dir/run-1', preAborted.signal), (error) => error?.name === 'AbortError')
  assert.equal(called, false)
})

/* ------------------------------------------------------------------------- */
/* Address/title helpers (CLIENT-11 + NIT)                                    */
/* ------------------------------------------------------------------------- */

test('resource addresses round-trip nested/Unicode keys and titles keep two segments', () => {
  const key = '会话 1/回测 run-1'
  const address = resourceAddress(key)
  assert.equal(runKeyFromAddress(address), key)
  assert.equal(runKeyFromAddress('dsh-resource://other/run/x'), null)
  assert.equal(runKeyFromAddress(`${address.slice(0, -2)}%ZZ`), null)
  assert.equal(runKeyFromAddress('dsh-resource://vibe-trading-backtest/run/%20%20'), null)

  assert.equal(displayRunKey('session-1/alpha/run-1'), 'alpha/run-1')
  assert.equal(displayRunKey('alpha/run-1'), 'alpha/run-1')
  assert.equal(displayRunKey('alpha'), 'alpha')
  assert.equal(titleFromAddress(`${resourceAddress('dir/run-1')}`), '回测 · dir/run-1')
  assert.equal(titleFromAddress(resourceAddress('session-1/alpha/run-1')), '回测 · alpha/run-1')
  assert.equal(titleFromAddress(resourceAddress('alpha')), '回测 · alpha')
  assert.equal(titleFromAddress('dsh-resource://other/run/x'), '回测')
  assert.equal(titleForRunKey(''), '回测')
  assert.equal(titleForRunKey(null), '回测')

  assert.equal(
    runKeyFromNavigation({ address: resourceAddress('dir/run-1'), params: { run: 'ignored' } }),
    'dir/run-1',
  )
  assert.equal(runKeyFromNavigation({ params: { run: ' dir/run-2 ' } }), 'dir/run-2')
  assert.equal(runKeyFromNavigation(undefined), '')
  assert.equal(runKeyFromNavigation({ address: 'foreign', params: { run: 7 } }), '')
})

/* ------------------------------------------------------------------------- */
/* CLIENT-6/12/13: chart mount, range/focus incremental, palette-derived      */
/* ------------------------------------------------------------------------- */

test('mountBacktestChart builds panes, series, markers, annotations and palette colors', () => {
  const daily = makeDailyPayload()
  const { zones } = zonesOf(daily)
  const { state } = mountWith(daily, {
    symbol: 'BBB.SH',
    overlayIds: ['ma:5'],
    subValue: indicatorSubValue('rsi:6'),
    zones,
    fontFamily: 'Inter, sans-serif',
  })
  const chart = state.charts[0]
  assert.equal(state.charts.length, 1)
  assert.equal(chart.options.width, 800)
  assert.equal(chart.options.height, 910)
  assert.equal(chart.options.layout.fontFamily, 'Inter, sans-serif')
  assert.equal(chart.options.layout.background.color, TEST_PALETTE.background)
  assert.equal(chart.options.layout.textColor, TEST_PALETTE.text)
  assert.equal(chart.options.timeScale.timeVisible, false)
  assert.equal(chart.options.timeScale.secondsVisible, false)
  assert.equal(chart.options.crosshair.mode, 'normal')
  assert.equal(chart.panes().length, 7)
  const factorSum = chart.panes().reduce((sum, pane) => sum + pane.factor, 0)
  assert.ok(Math.abs(factorSum - 1) < 1e-9, 'stretch factors cover the full chart height')
  assert.deepEqual(
    chart.panes().map((pane) => Math.round(pane.factor * 910)),
    [300, 110, 90, 130, 100, 100, 80],
  )

  // 11 series: candle, MA5 overlay, RSI(6), 3 weight lines, equity,
  // benchmark, drawdown, custom series (BBB only), derived MA of zscore.
  assert.equal(chart.seriesList.length, 11)
  const [candle, overlay, sub, targetAaa, targetBbb, actual, equitySeries, benchmark, drawdown, custom, derived] =
    chart.seriesList
  assert.equal(candle.definition, 'candlestick')
  assert.equal(candle.paneIndex, 0)
  assert.equal(candle.data.length, 30)
  assert.deepEqual(Object.keys(candle.data[0]).sort(), ['close', 'high', 'low', 'open', 'time'])
  assert.equal(overlay.definition, 'line')
  assert.equal(overlay.paneIndex, 0)
  assert.equal(overlay.data.length, 26, 'MA5 warms up over the first five bars')
  assert.equal(sub.definition, 'line')
  assert.equal(sub.paneIndex, 1)
  assert.deepEqual(sub.data, subSeries(daily.symbols[1].bars, 'rsi', { window: 6 })[0].points)
  assert.deepEqual([targetAaa.paneIndex, targetBbb.paneIndex, actual.paneIndex], [2, 2, 2])
  assert.equal(actual.options.lineStyle, 'dashed')
  assert.equal(actual.options.color, TEST_PALETTE.muted)
  assert.equal(equitySeries.options.color, TEST_PALETTE.accent)
  assert.equal(benchmark.options.lineStyle, 'dotted')
  assert.equal(benchmark.options.color, TEST_PALETTE.muted)
  assert.equal(benchmark.data.length, 8)
  assert.equal(drawdown.definition, 'area')
  assert.equal(drawdown.options.lineColor, TEST_PALETTE.down)
  assert.equal(drawdown.options.topColor, alphaColor(TEST_PALETTE.down, 0.2))
  assert.equal(drawdown.options.bottomColor, alphaColor(TEST_PALETTE.down, 0.06))
  assert.equal(custom.paneIndex, 5)
  assert.deepEqual(custom.data, daily.series[0].points)
  assert.equal(derived.paneIndex, 6)
  assert.equal(derived.options.title, 'MA(5) of zscore')
  assert.ok(derived.data.length > 0)

  // Trade markers for the selected symbol use palette up/down colors.
  assert.equal(state.markers.length, 1)
  const markers = state.markers[0].markers
  assert.equal(markers.length, 3)
  assert.deepEqual(
    markers.map((marker) => [marker.time, marker.color, marker.shape, marker.position, marker.text]),
    [
      ['2024-01-03', TEST_PALETTE.up, 'arrowUp', 'belowBar', 'B'],
      ['2024-01-05', TEST_PALETTE.down, 'arrowDown', 'aboveBar', 'S 50'],
      ['2024-01-08', TEST_PALETTE.up, 'arrowUp', 'belowBar', 'B'],
    ],
  )

  // Annotations: the candle carries the zone and annotation primitives.
  assert.equal(candle.primitives.length, 2)
  state.coordMap.set('2024-01-05', 395)
  state.coordMap.set('2024-01-03', 50)
  state.coordMap.set('2024-01-08', 120)
  const drawn = drawPrimitive(candle.primitives[1], { width: 400, height: 200 })
  const texts = drawn.texts.map((entry) => entry.text)
  assert.deepEqual(texts, ['目标价', '卖出', '区间'])
  const sellLabel = drawn.texts.find((entry) => entry.text === '卖出')
  assert.ok(sellLabel.x <= 400 - sellLabel.text.length * 6 - 8 + 1e-9, 'right-edge label is clamped inside the canvas')
  assert.ok(sellLabel.x >= 2)
})

test('sub-pane selection draws the chosen same-kind indicator by id', () => {
  const daily = makeDailyPayload()
  const bars = daily.symbols[1].bars
  const expected6 = subSeries(bars, 'rsi', { window: 6 })[0].points
  const expected14 = subSeries(bars, 'rsi', { window: 14 })[0].points
  assert.notEqual(expected6.length, expected14.length)

  const six = mountWith(daily, { symbol: 'BBB.SH', subValue: indicatorSubValue('rsi:6') })
  const sixSub = six.state.charts[0].seriesList.filter((series) => series.paneIndex === 1)
  assert.equal(sixSub.length, 1)
  assert.deepEqual(sixSub[0].data, expected6)

  const fourteen = mountWith(daily, { symbol: 'BBB.SH', subValue: indicatorSubValue('rsi:14') })
  const fourteenSub = fourteen.state.charts[0].seriesList.filter((series) => series.paneIndex === 1)
  assert.equal(fourteenSub.length, 1)
  assert.deepEqual(fourteenSub[0].data, expected14)

  const atr = mountWith(daily, { symbol: 'BBB.SH', subValue: kindSubValue('atr') })
  const atrSub = atr.state.charts[0].seriesList.filter((series) => series.paneIndex === 1)
  assert.deepEqual(atrSub[0].data, subSeries(bars, 'atr', { window: 14 })[0].points)

  const volume = mountWith(daily, { symbol: 'BBB.SH', subValue: VOLUME_SUB_VALUE })
  const volumeSub = volume.state.charts[0].seriesList.filter((series) => series.paneIndex === 1)
  assert.equal(volumeSub.length, 1)
  assert.equal(volumeSub[0].definition, 'histogram')
  assert.equal(volumeSub[0].data.length, 30)
  assert.equal(volumeSub[0].data[0].color, TEST_PALETTE.up)

  const unknown = mountWith(daily, { symbol: 'BBB.SH', subValue: 'indicator:deleted' })
  const unknownSub = unknown.state.charts[0].seriesList.filter((series) => series.paneIndex === 1)
  assert.equal(unknownSub[0].definition, 'histogram', 'a stale selection degrades to volume')
})

test('intraday payloads turn on timeVisible and keep numeric times through every series', () => {
  const intraday = makeIntradayPayload()
  const { state } = mountWith(intraday, {
    symbol: 'AAA.SH',
    subValue: VOLUME_SUB_VALUE,
    focus: null,
  })
  const chart = state.charts[0]
  assert.equal(chart.options.timeScale.timeVisible, true)
  assert.equal(chart.options.timeScale.secondsVisible, false)
  assert.equal(chart.options.height, 730)
  assert.equal(chart.seriesList.length, 7)
  const [candle, volume, target, actual, equitySeries, benchmark, drawdown] = chart.seriesList
  assert.equal(typeof candle.data[0].time, 'number')
  assert.equal(candle.data[0].time, utc(2024, 1, 2, 15, 0))
  assert.equal(volume.data[0].time, utc(2024, 1, 2, 15, 0))
  assert.equal(target.data[0].time, utc(2024, 1, 2, 15, 0))
  assert.equal(actual.data[0].time, utc(2024, 1, 2, 15, 0))
  assert.equal(equitySeries.data[0].time, utc(2024, 1, 2, 15, 0))
  // Benchmark skips the leading null but keeps epoch seconds.
  assert.equal(benchmark.data.length, 4)
  assert.equal(typeof benchmark.data[0].time, 'number')
  assert.equal(drawdown.data[0].time, utc(2024, 1, 2, 15, 0))

  // Both fixture trades sit on bar times, so both become markers.
  assert.equal(state.markers.length, 1)
  assert.deepEqual(
    state.markers[0].markers.map((marker) => marker.time),
    [utc(2024, 1, 2, 16, 0), utc(2024, 1, 2, 17, 0)],
  )
})

test('range/focus updates do not rebuild the chart and force a repaint on focus changes', () => {
  const daily = makeDailyPayload()
  const fake = makeFakeChartRuntime()
  const { runtime, state } = fake
  state.coordMap.set('2024-01-04', 100)
  state.coordMap.set('2024-01-10', 200)
  const { zones, episodes } = zonesOf(daily)
  assert.ok(episodes.length > 0, 'fixture has at least one drawdown episode')
  const controller = mountBacktestChart(
    { clientWidth: 800 },
    {
      payload: daily,
      symbol: 'BBB.SH',
      overlayIds: [],
      subValue: VOLUME_SUB_VALUE,
      range: 'ALL',
      zones,
      focus: null,
      themeTick: 0,
      runtime,
      palette: TEST_PALETTE,
      fontFamily: '',
    },
  )
  assert.equal(state.charts.length, 1)
  const chart = state.charts[0]
  assert.deepEqual(chart.timeScaleCalls, [{ type: 'fitContent' }])

  // Range change: logical range update only, same chart instance.
  controller.setView('1M', null)
  assert.equal(state.charts.length, 1)
  assert.deepEqual(chart.timeScaleCalls.at(-1), {
    type: 'setVisibleLogicalRange',
    range: { from: 8, to: 29 },
  })
  assert.equal(chart.resizeCalls.length, 0, 'no repaint needed when only the range changes')

  // Focus change: zoom to the episode + one forced repaint, still no rebuild.
  const episode = episodes[0]
  const focus = { start: episode.peakTime, end: episode.recoveryTime ?? '2024-01-11', nonce: 1 }
  controller.setView('ALL', focus)
  assert.equal(state.charts.length, 1)
  assert.deepEqual(chart.timeScaleCalls.at(-1), {
    type: 'setVisibleRange',
    range: { from: episode.peakTime, to: focus.end },
  })
  assert.equal(chart.resizeCalls.length, 1)
  assert.equal(chart.resizeCalls[0].force, true)
  assert.equal(chart.resizeCalls[0].width, 800)
  assert.equal(chart.resizeCalls[0].height, 910)

  // Reset: still the same chart, back to fitContent, one more repaint.
  controller.setView('ALL', null)
  assert.equal(state.charts.length, 1)
  assert.deepEqual(chart.timeScaleCalls.at(-1), { type: 'fitContent' })
  assert.equal(chart.resizeCalls.length, 2)

  // Resize updates the width without replacing the chart.
  controller.resize(500)
  assert.equal(state.charts.length, 1)
  assert.deepEqual(chart.appliedOptions.at(-1), { width: 500 })
  assert.deepEqual(controller.size(), { width: 500, height: 910 })

  controller.destroy()
  assert.equal(chart.removed, true)
})

test('zone primitive highlights the focused episode after setView (same chart)', () => {
  const daily = makeDailyPayload()
  const { zones } = zonesOf(daily)
  const fake = makeFakeChartRuntime()
  // Adjacent episodes share a boundary time (recovery == next peak), so assign
  // each distinct timestamp one coordinate instead of overwriting shared keys.
  const assigned = new Set()
  let coordinate = 40
  for (const zone of zones) {
    for (const time of [zone.startTime, zone.endTime]) {
      if (assigned.has(time)) continue
      assigned.add(time)
      fake.state.coordMap.set(time, coordinate)
      coordinate += 80
    }
  }
  const controller = mountBacktestChart(
    { clientWidth: 800 },
    {
      payload: daily,
      symbol: 'BBB.SH',
      overlayIds: [],
      subValue: VOLUME_SUB_VALUE,
      range: 'ALL',
      zones,
      focus: null,
      themeTick: 0,
      runtime: fake.runtime,
      palette: TEST_PALETTE,
      fontFamily: '',
    },
  )
  const candle = fake.state.charts[0].seriesList[0]
  const zonePrimitive = candle.primitives[0]
  const focusColor = alphaColor(TEST_PALETTE.down, 0.14)
  const zoneColor = 'rgba(128, 128, 128, 0.06)'
  const before = drawPrimitive(zonePrimitive)
  assert.equal(before.fills.length, zones.length)
  assert.equal(before.fills[0].x, 40)
  assert.equal(before.fills[0].width, 80)
  assert.ok(before.fills.every((fill) => fill.fill === zoneColor))

  const focusStart = zones[0].startTime
  controller.setView('ALL', { start: focusStart, end: zones[0].endTime, nonce: 1 })
  const after = drawPrimitive(zonePrimitive)
  assert.equal(fake.state.charts.length, 1)
  assert.equal(after.fills.length, zones.length)
  assert.equal(after.fills[0].fill, focusColor, 'the focused episode uses the palette-derived focus fill')
  assert.ok(after.fills.slice(1).every((fill) => fill.fill === zoneColor))
  controller.setView('ALL', null)
  const reset = drawPrimitive(zonePrimitive)
  assert.ok(reset.fills.every((fill) => fill.fill === zoneColor))
})

test('numeric intraday annotations and zones use epoch coordinates', () => {
  const intraday = makeIntradayPayload()
  const { zones } = zonesOf(intraday)
  const fake = makeFakeChartRuntime()
  const time = utc(2024, 1, 2, 16, 0)
  fake.state.coordMap.set(time, 123)
  for (const zone of zones) {
    fake.state.coordMap.set(zone.startTime, 30)
    fake.state.coordMap.set(zone.endTime, 130)
  }
  const controller = mountBacktestChart(
    { clientWidth: 800 },
    {
      payload: intraday,
      symbol: 'AAA.SH',
      overlayIds: [],
      subValue: VOLUME_SUB_VALUE,
      range: 'ALL',
      zones,
      focus: null,
      themeTick: 0,
      runtime: fake.runtime,
      palette: TEST_PALETTE,
      fontFamily: '',
    },
  )
  const chart = fake.state.charts[0]
  const candle = chart.seriesList[0]
  // Candle primitives: zones first, annotations second.
  const zoneDraw = drawPrimitive(candle.primitives[0])
  assert.equal(zoneDraw.fills.length, zones.length)
  assert.equal(zoneDraw.fills[0].x, 30)
  const annotationDraw = drawPrimitive(candle.primitives[1])
  const vertical = annotationDraw.points.filter((point) => point.op === 'moveTo')
  assert.equal(vertical[0].x, 123, 'annotation vertical line uses the numeric epoch coordinate')
  assert.deepEqual(annotationDraw.texts.map((entry) => entry.text), ['调仓'])
  // Focus with numeric start/end reaches the time scale unchanged.
  controller.setView('ALL', { start: utc(2024, 1, 2, 16, 0), end: utc(2024, 1, 3, 15, 0), nonce: 1 })
  assert.deepEqual(chart.timeScaleCalls.at(-1), {
    type: 'setVisibleRange',
    range: { from: utc(2024, 1, 2, 16, 0), to: utc(2024, 1, 3, 15, 0) },
  })
})

test('fontFamily is read from the host body (or omitted), never passed as inherit', (t) => {
  const daily = makeDailyPayload()
  const omitted = mountWith(daily, { symbol: 'BBB.SH', fontFamily: '' })
  assert.equal('fontFamily' in omitted.state.charts[0].options.layout, false)

  const explicit = mountWith(daily, { symbol: 'BBB.SH', fontFamily: 'Inter, sans-serif' })
  assert.equal(explicit.state.charts[0].options.layout.fontFamily, 'Inter, sans-serif')

  const original = globalThis.getComputedStyle
  t.after(() => {
    globalThis.getComputedStyle = original
  })
  globalThis.getComputedStyle = () => ({
    getPropertyValue(name) {
      return (
        {
          '--dsw-alias-state-warn-primary': '#ffaa00',
          '--dsw-alias-link': '#0000ff',
          '--dsw-alias-state-success-primary': '#00aa00',
          '--dsw-alias-state-error-primary': '#aa0000',
          '--dsw-alias-label-secondary': '#777777',
        }[name] ?? ''
      )
    },
    fontFamily: '  "Inter", system-ui  ',
  })
  const palette = readPalette({ body: {} })
  assert.equal(palette.warn, '#ffaa00', 'warning color comes from --dsw-alias-state-warn-primary')
  assert.equal(palette.accent, '#0000ff')
  assert.equal(palette.up, '#00aa00')
  assert.equal(palette.down, '#aa0000')
  assert.equal(palette.muted, '#777777')
  assert.equal(palette.background, '#ffffff', 'missing tokens fall back safely')
  assert.equal(readFontFamily({ body: {} }), '"Inter", system-ui')
  // With no document/getComputedStyle the chart keeps the library default.
  globalThis.getComputedStyle = undefined
  const fallback = readPalette({ body: {} })
  assert.equal(fallback.background, '#ffffff')
  assert.equal(fallback.warn, '#b45309')
  assert.equal(readFontFamily({ body: {} }), undefined)
})

test('pane layout shrinks the empty weights pane and logical ranges match bar counts', () => {
  const daily = makeDailyPayload()
  const withWeights = buildPaneLayout(daily, 'BBB.SH')
  assert.deepEqual(withWeights.heights, [300, 110, 90, 130, 100, 100, 80])
  assert.equal(withWeights.totalHeight, 910)

  const noWeights = clone(daily)
  noWeights.weights.dates = []
  noWeights.weights.actual = {}
  noWeights.weights.target = {}
  const layout = buildPaneLayout(noWeights, 'BBB.SH')
  assert.deepEqual(layout.heights, [300, 110, 48, 130, 100, 100, 80])
  assert.equal(layout.totalHeight, 868)

  const bars = Array.from({ length: 300 }, (_, index) => [`2024-01-${String((index % 28) + 1).padStart(2, '0')}`, 1, 1, 1, 1, 1])
  assert.deepEqual(logicalRangeFor(bars, '1M'), { from: 278, to: 299 })
  assert.deepEqual(logicalRangeFor(bars, '3M'), { from: 237, to: 299 })
  assert.deepEqual(logicalRangeFor(bars, '1Y'), { from: 48, to: 299 })
  assert.equal(logicalRangeFor(bars, 'ALL'), null)
  assert.equal(logicalRangeFor(bars.slice(0, 10), '1M'), null)
  assert.equal(logicalRangeFor([], 'ALL'), null)
})

test('alphaColor and annotation label clamping stay inside the canvas', () => {
  assert.equal(alphaColor('#aa0000', 0.14), 'rgba(170, 0, 0, 0.14)')
  assert.equal(alphaColor('#abc', 0.5), 'rgba(170, 187, 204, 0.5)')
  assert.equal(alphaColor('#aabbccdd', 0.2), 'rgba(170, 187, 204, 0.2)')
  assert.equal(alphaColor('rgb(10, 20, 30)', 0.3), 'rgba(10, 20, 30, 0.3)')
  assert.equal(alphaColor('rgba(10, 20, 30, 0.5)', 0.3), 'rgba(10, 20, 30, 0.3)')
  assert.equal(alphaColor('var(--x)', 0.3), 'rgba(127, 127, 127, 0.3)')
  assert.equal(alphaColor('#aa0000', 4), 'rgba(170, 0, 0, 1)')
  assert.equal(alphaColor('#aa0000', -1), 'rgba(170, 0, 0, 0)')

  assert.equal(clampLabelLeft(395, 42, 400), 350)
  assert.equal(clampLabelLeft(1, 42, 400), 2)
  assert.equal(clampLabelLeft(5, 500, 400), 2)
  assert.equal(clampLabelLeft(10, 42, 400), 10)
})
