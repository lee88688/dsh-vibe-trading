/**
 * Built-client UI regression tests for the backtest chart tab and turnTail card.
 *
 * Executes the real `dist/client.js` bundle in a vm with a small React hooks
 * runtime: effects run, state updates re-render, unmount runs cleanups. Covers
 * CLIENT-1 (collapse really hides rows), CLIENT-3/10 (validation errors, retry,
 * unmount abort, open-failure distinction), CLIENT-4 (same-kind sub indicators),
 * CLIENT-5 (effective symbol), CLIENT-6/12 (payload rebuild vs incremental
 * range/focus, theme rebuild), CLIENT-9 (a11y roles/keys) and CLIENT-11
 * (missing returnPct, totals in table titles, tab title, duplicate keys).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  BACKTEST_TAIL_KEY,
  GATE_SLOT,
  TAB_SLOT,
  TAB_TITLE_SLOT,
  byClass,
  byTag,
  findNode,
  jsonResponse,
  keysOf,
  loadClient,
  nodesOf,
  selectByLabel,
  textOf,
} from './fixtures/chart-client/harness.mjs'
import { clone, makeDailyPayload, makeIntradayPayload } from './fixtures/chart-client/payloads.mjs'
import { TEST_PALETTE, makeFakeChartRuntime } from './fixtures/chart-client/fake-chart.mjs'
import { indicatorSubValue } from '../client/backtest/model.ts'
import { subSeries } from '../src/lib/chart/indicators.ts'

const RESOURCE_PREFIX = 'dsh-resource://vibe-trading-backtest/run/'
const runAddress = (key) => `${RESOURCE_PREFIX}${encodeURIComponent(key)}`
/** Normalize vm-realm objects before strict deep comparison. */
const plain = (value) => JSON.parse(JSON.stringify(value))

/* ------------------------------------------------------------------------- */
/* Registration, titles and the open action                                   */
/* ------------------------------------------------------------------------- */

test('tab title uses the shared helper: last two key segments plus full-key tooltip', () => {
  const harness = loadClient()
  harness.apply()
  const Title = harness.registered.get(TAB_TITLE_SLOT).component
  const fullKey = 'session-1/alpha/run-1'
  const rendered = Title({ useTabInfo: () => ({ tab: { navigation: { address: runAddress(fullKey) } } }) })
  assert.equal(textOf(rendered), '回测 · alpha/run-1')
  assert.equal(rendered.props.title, fullKey)

  const fromType = harness.tabs[0].title(runAddress(fullKey))
  assert.equal(fromType, '回测 · alpha/run-1')
  assert.equal(harness.tabs[0].title(runAddress('dir/run-1')), '回测 · dir/run-1')
  assert.equal(harness.tabs[0].title(runAddress('alpha')), '回测 · alpha')
  assert.equal(harness.tabs[0].title('dsh-resource://other/run/x'), '回测')

  // Fallback to navigation.params.run when the address is absent/foreign.
  const fallback = Title({ useTabInfo: () => ({ tab: { navigation: { address: 'foreign', params: { run: ' dir/run-2 ' } } } }) })
  assert.equal(textOf(fallback), '回测 · dir/run-2')
  const bare = Title({})
  assert.equal(textOf(bare), '回测')
})

test('openBacktest reports no-sidebar vs openResource throw vs success distinctly', () => {
  {
    const harness = loadClient()
    const { opened } = harness.apply()
    const face = harness.registered.get(BACKTEST_TAIL_KEY).meta.inject()
    assert.deepEqual(plain(face.openBacktest('dir/alpha')), { ok: true })
    assert.equal(opened.length, 1)
    assert.equal(opened[0].address, `${RESOURCE_PREFIX}dir%2Falpha`)
    assert.deepEqual(plain(opened[0].options), { params: { run: 'dir/alpha' } })
    assert.deepEqual(plain(face.openBacktest('  dir/alpha  ')), { ok: true })
    assert.equal(opened[1].address, `${RESOURCE_PREFIX}dir%2Falpha`)
    assert.deepEqual(plain(opened[1].options), { params: { run: 'dir/alpha' } })
    assert.deepEqual(plain(face.openBacktest('')), { ok: false, reason: 'invalid-run' })
    assert.equal(opened.length, 2)
  }
  {
    const harness = loadClient()
    harness.apply({ getSidebar: () => undefined })
    const face = harness.registered.get(BACKTEST_TAIL_KEY).meta.inject()
    assert.deepEqual(plain(face.openBacktest('dir/alpha')), { ok: false, reason: 'no-sidebar' })
  }
  {
    const harness = loadClient()
    harness.apply({
      sidebarRight: {
        openResource() {
          throw new Error('sidebar rejected')
        },
      },
    })
    const face = harness.registered.get(BACKTEST_TAIL_KEY).meta.inject()
    assert.deepEqual(plain(face.openBacktest('dir/alpha')), {
      ok: false,
      reason: 'open-failed',
      detail: 'sidebar rejected',
    })
  }
})

test('the shipped backtest stylesheet uses the real warn token and new error/a11y rules', () => {
  const harness = loadClient()
  harness.apply()
  const style = harness.document.styles.find((entry) => entry.dataset.pluginCss === 'dsh-vibe-trading/backtest.css')
  assert.ok(style, 'backtest stylesheet is injected')
  const css = style.textContent
  assert.match(css, /--dsw-alias-state-warn-primary/)
  assert.doesNotMatch(css, /--dsw-alias-state-warning-primary/)
  assert.match(css, /\.dvt-bt-chart-error\b/)
  assert.match(css, /\.dvt-bt-chart-error__text\b/)
  assert.match(css, /\.dvt-bt-error__text\b/)
  assert.match(css, /\.dvt-bt-dd-toolbar\b/)
  assert.match(css, /\.dvt-bt-ddrow:focus-visible\b/)
  assert.match(css, /min-height:\s*688px/)
})

/* ------------------------------------------------------------------------- */
/* TurnTail backtest card (CLIENT-1/10/11)                                    */
/* ------------------------------------------------------------------------- */

function makeTail() {
  const harness = loadClient()
  harness.apply()
  const Tail = harness.registered.get(BACKTEST_TAIL_KEY).component
  return { harness, Tail }
}

function tailProps(refs, openBacktest, turn = 2) {
  return {
    turn: { turn },
    useProjection: () => ({ backtests: { [String(turn)]: refs } }),
    openBacktest,
  }
}

test('single-run card shows run · codes tooltip, metrics, status only when non-ok, and open failures', async () => {
  const { harness, Tail } = makeTail()
  const ref = {
    run: 'dir/alpha',
    title: 'AAA.SH · BBB.SH',
    status: 'ok',
    metrics: { totalReturn: 0.2, maxDrawdown: -0.1, sharpe: 1.5 },
  }
  const calls = []
  let outcome = { ok: false, reason: 'no-sidebar' }
  const openBacktest = (run) => {
    calls.push(run)
    if (outcome instanceof Error) throw outcome
    return outcome
  }
  const api = harness.reactRuntime.mount(Tail, tailProps([ref], openBacktest))
  let tree = api.tree
  assert.match(textOf(byClass(tree, 'dvt-bt-card__label')[0]), /回测结果/)
  assert.match(textOf(byClass(tree, 'dvt-bt-card__name')[0]), /dir\/alpha/)
  assert.match(textOf(tree), /收益 20\.00% · 回撤 -10\.00% · Sharpe 1\.50/)
  assert.equal(findNode(tree, (node) => node.props?.className === 'dvt-bt-card__status'), null, 'ok status has no badge')
  const header = findNode(tree, (node) => node.type === 'button' && node.props?.className === 'dvt-bt-card__header')
  assert.equal(header.props.title, 'dir/alpha · AAA.SH · BBB.SH', 'codes stay in the header tooltip')
  assert.equal(header.props['aria-expanded'], undefined, 'single-run header is an action, not a disclosure')
  assert.equal(findNode(tree, (node) => node.props?.className === 'dvt-bt-card__more'), null)
  assert.equal(byClass(tree, 'dvt-bt-card__row').length, 0)

  await api.act(() => header.props.onClick())
  tree = api.tree
  assert.deepEqual(calls, ['dir/alpha'])
  let failure = byClass(tree, 'dvt-bt-card__failure')[0]
  assert.ok(failure)
  assert.equal(failure.props.role, 'alert')
  assert.equal(textOf(failure), '当前宿主未提供右侧栏，无法打开图表')

  // A thrown openResource is reported with its own cause, not as "no sidebar".
  outcome = { ok: false, reason: 'open-failed', detail: 'sidebar rejected' }
  let currentHeader = findNode(tree, (node) => node.type === 'button' && node.props?.className === 'dvt-bt-card__header')
  await api.act(() => currentHeader.props.onClick())
  tree = api.tree
  failure = byClass(tree, 'dvt-bt-card__failure')[0]
  assert.equal(textOf(failure), '打开图表失败：sidebar rejected')

  // A thrown exception from the injected opener is also caught and explained.
  outcome = new Error('kaboom')
  currentHeader = findNode(tree, (node) => node.type === 'button' && node.props?.className === 'dvt-bt-card__header')
  await api.act(() => currentHeader.props.onClick())
  tree = api.tree
  failure = byClass(tree, 'dvt-bt-card__failure')[0]
  assert.equal(textOf(failure), '打开图表失败：kaboom')

  // A successful open clears the failure banner.
  outcome = { ok: true }
  currentHeader = findNode(tree, (node) => node.type === 'button' && node.props?.className === 'dvt-bt-card__header')
  await api.act(() => currentHeader.props.onClick())
  tree = api.tree
  assert.equal(byClass(tree, 'dvt-bt-card__failure').length, 0, 'failure clears after a successful open')
  assert.equal(calls.length, 4)

  // Non-ok status gets a badge; missing metric values read as `—`.
  const errored = {
    run: 'dir/beta',
    status: 'error',
    metrics: { totalReturn: 0.2 },
  }
  api.setProps(tailProps([errored], openBacktest, 3))
  await api.settle()
  tree = api.tree
  assert.match(textOf(tree), /收益 20\.00% · 回撤 — · Sharpe —/)
  const status = byClass(tree, 'dvt-bt-card__status')[0]
  assert.match(textOf(status), /失败/)

  // A projection that only provides `codes` still surfaces them in the tooltip.
  api.setProps(tailProps([{ run: 'dir/codes', status: 'ok', codes: ['AAA.SH', 'BBB.SH'] }], openBacktest, 4))
  await api.settle()
  const codedHeader = findNode(
    api.tree,
    (node) => node.type === 'button' && node.props?.className === 'dvt-bt-card__header',
  )
  assert.equal(codedHeader.props.title, 'dir/codes · AAA.SH · BBB.SH')
})

test('multi-run card collapse hides rows and the "all" button; "all" toggles preview vs full list', async () => {
  const { harness, Tail } = makeTail()
  const run = (index) => ({
    run: `dir/run-${index}`,
    title: `CODE${index}.SH`,
    status: index === 2 ? 'error' : 'ok',
    metrics: { totalReturn: index / 100 },
  })
  const refs = [1, 2, 3, 4, 5, 6].map(run)
  const calls = []
  let outcome = { ok: false, reason: 'no-sidebar' }
  const api = harness.reactRuntime.mount(
    Tail,
    tailProps(refs, (name) => {
      calls.push(name)
      return outcome
    }),
  )
  let tree = api.tree
  assert.match(textOf(tree), /回测结果（6）/)
  assert.match(textOf(tree), /部分未完成/)
  assert.equal(byClass(tree, 'dvt-bt-card__row').length, 4, 'preview shows four rows')
  let header = findNode(tree, (node) => node.type === 'button' && node.props?.className === 'dvt-bt-card__header')
  let more = findNode(tree, (node) => node.type === 'button' && node.props?.className === 'dvt-bt-card__more')
  assert.equal(header.props['aria-expanded'], true)
  assert.equal(header.props.title, '收起回测结果')
  assert.equal(more.props['aria-expanded'], false)
  assert.match(textOf(more), /全部 6 个/)

  // Collapse: rows and the "全部 N 个" button are removed from the tree (not CSS-hidden).
  await api.act(() => header.props.onClick())
  tree = api.tree
  assert.equal(byClass(tree, 'dvt-bt-card__row').length, 0, 'collapse truly hides the rows')
  assert.equal(findNode(tree, (node) => node.props?.className === 'dvt-bt-card__more'), null, 'more is not left behind')
  header = findNode(tree, (node) => node.type === 'button' && node.props?.className === 'dvt-bt-card__header')
  assert.equal(header.props['aria-expanded'], false)
  assert.equal(header.props.title, '展开回测结果')
  assert.equal(byClass(tree, 'dvt-bt-card')[0].props['data-open'], 'false')
  assert.doesNotMatch(textOf(tree), /dir\/run-1/)

  // Expand again: preview rows and the "all" footer return.
  await api.act(() => header.props.onClick())
  tree = api.tree
  assert.equal(byClass(tree, 'dvt-bt-card__row').length, 4)
  header = findNode(tree, (node) => node.type === 'button' && node.props?.className === 'dvt-bt-card__header')
  more = findNode(tree, (node) => node.type === 'button' && node.props?.className === 'dvt-bt-card__more')
  assert.equal(header.props['aria-expanded'], true)
  assert.equal(byClass(tree, 'dvt-bt-card')[0].props['data-open'], 'true')

  // "全部 6 个" expands to all rows and becomes a "收起" toggle back to the preview.
  await api.act(() => more.props.onClick())
  tree = api.tree
  assert.equal(byClass(tree, 'dvt-bt-card__row').length, 6)
  more = findNode(tree, (node) => node.type === 'button' && node.props?.className === 'dvt-bt-card__more')
  assert.equal(more.props['aria-expanded'], true)
  assert.match(textOf(more), /收起/)
  assert.equal(byClass(tree, 'dvt-bt-card__row').length, 6)

  // Row click opens the run; a later success clears the failure banner.
  let rows = byClass(tree, 'dvt-bt-card__row')
  await api.act(() => rows[0].props.onClick())
  tree = api.tree
  assert.deepEqual(calls, ['dir/run-1'])
  assert.equal(byClass(tree, 'dvt-bt-card__failure').length, 1)
  outcome = { ok: true }
  rows = byClass(tree, 'dvt-bt-card__row')
  await api.act(() => rows[1].props.onClick())
  tree = api.tree
  assert.equal(byClass(tree, 'dvt-bt-card__failure').length, 0)
  assert.deepEqual(calls, ['dir/run-1', 'dir/run-2'])

  // "收起" returns to the four-row preview.
  more = findNode(tree, (node) => node.type === 'button' && node.props?.className === 'dvt-bt-card__more')
  await api.act(() => more.props.onClick())
  tree = api.tree
  assert.equal(byClass(tree, 'dvt-bt-card__row').length, 4)
  assert.match(textOf(findNode(tree, (node) => node.props?.className === 'dvt-bt-card__more')), /全部 6 个/)

  // Repeated run keys still produce unique React keys.
  const duplicates = [
    { run: 'dir/same', status: 'ok' },
    { run: 'dir/same', status: 'error' },
    { run: 'dir/other', status: 'ok' },
    { run: 'dir/four', status: 'ok' },
    { run: 'dir/five', status: 'ok' },
  ]
  api.setProps(tailProps(duplicates, () => ({ ok: true })))
  await api.settle()
  const rowNodes = byClass(api.tree, 'dvt-bt-card__row')
  const keys = keysOf(rowNodes)
  assert.equal(keys.length, 4)
  assert.equal(new Set(keys).size, keys.length, 'duplicate run keys get distinct React keys')
})

/* ------------------------------------------------------------------------- */
/* Right-Sidebar panel                                                        */
/* ------------------------------------------------------------------------- */

function mountPanel({ responder, navigation, MutationObserver: MO, runtime, fetchImpl: customFetch } = {}) {
  const fetches = []
  const fetchImpl =
    customFetch ??
    ((url, init) => {
      const call = { url, init, aborted: false }
      fetches.push(call)
      init.signal?.addEventListener(
        'abort',
        () => {
          call.aborted = true
        },
        { once: true },
      )
      return Promise.resolve().then(() => responder(call, fetches.length))
    })
  const harness = loadClient({ fetch: fetchImpl, MutationObserver: MO })
  harness.apply()
  const Body = harness.registered.get(TAB_SLOT).component
  const fake = makeFakeChartRuntime()
  const info = { tab: { navigation: navigation ?? { address: runAddress('session-1/alpha/run-1') } } }
  const bodyProps = () => ({
    useTabInfo: () => info,
    chartRuntime: runtime ?? fake.runtime,
    chartPalette: TEST_PALETTE,
    chartFontFamily: '',
  })
  const api = harness.reactRuntime.mount(Body, bodyProps())
  return { harness, Body, fake, api, fetches, info, bodyProps }
}

test('panel: loading status, then metrics/controls/tables and the effective symbol', async () => {
  const payload = makeDailyPayload()
  const { api, fake } = mountPanel({ responder: () => jsonResponse(payload) })
  // First commit: loading state with an assistive status role.
  assert.match(textOf(api.tree), /正在读取回测产物/)
  const status = findNode(api.tree, (node) => node.props?.role === 'status')
  assert.ok(status)
  assert.equal(status.props['aria-live'], 'polite')
  assert.equal(fake.state.charts.length, 0)

  await api.settle()
  const tree = api.tree
  assert.equal(findNode(tree, (node) => node.props?.role === 'status'), null)
  assert.match(textOf(tree), /AAA\.SH · BBB\.SH/)
  assert.match(textOf(tree), /2024-01-02 → 2024-01-11 · 1d · tushare/)
  assert.match(textOf(tree), /产物完整/)
  assert.match(textOf(tree), /回测警告（1）/)
  assert.match(textOf(tree), /fixture warning/)

  const metricValues = byClass(tree, 'dvt-bt-metric__value').map((node) => textOf(node))
  assert.deepEqual(metricValues, ['5.00%', '18.00%', '-2.88%', '1.42', '50.00%', '3', '2.00%', '3.00%'])

  // CLIENT-5: run.codes[0] = BBB.SH wins over symbols[0] = AAA.SH.
  const symbolSelect = selectByLabel(tree, '选择标的')
  assert.equal(symbolSelect.props.value, 'BBB.SH')
  assert.deepEqual(
    byTag(symbolSelect, 'option').map((option) => option.props.value),
    ['AAA.SH', 'BBB.SH'],
  )

  // CLIENT-4: options are keyed by indicator id and same-kind indicators stay distinct.
  const subSelect = selectByLabel(tree, '选择副图指标')
  assert.equal(subSelect.props.value, indicatorSubValue('rsi:6'))
  assert.deepEqual(
    byTag(subSelect, 'option').map((option) => textOf(option)),
    ['RSI(6)', 'RSI(14)', 'MACD(12,26,9)', 'KDJ(9,3,3)', '成交量', '动量', '波动率', 'ATR'],
  )
  assert.deepEqual(
    byTag(subSelect, 'option').map((option) => option.props.value),
    [
      indicatorSubValue('rsi:6'),
      indicatorSubValue('rsi:14'),
      indicatorSubValue('macd:12-26-9'),
      indicatorSubValue('kdj:9-3-3'),
      'volume',
      'kind:momentum',
      'kind:volatility',
      'kind:atr',
    ],
  )

  // Chart host and palette-derived chart options.
  assert.equal(fake.state.charts.length, 1)
  const chart = fake.state.charts[0]
  assert.equal(chart.options.layout.background.color, TEST_PALETTE.background)
  assert.equal(chart.options.layout.fontFamily, undefined, 'fontFamily resolved/omitted, never inherit')
  assert.equal(chart.options.timeScale.timeVisible, false)
  assert.equal(chart.options.height, 910)
  const host = byClass(tree, 'dvt-bt-chart')[0]
  assert.ok(host)
  assert.equal(host.props.style.height, '910px')

  // Trades table: only BBB.SH rows, total in the title, missing returnPct as `—`.
  const tradesDetails = findNode(
    tree,
    (node) => node.type === 'details' && textOf(node.children[0]) === '交易明细（3）',
  )
  assert.ok(tradesDetails, 'trades title carries the total for the selected symbol')
  const tradeRows = byTag(tradesDetails, 'tbody')[0].children
  assert.equal(tradeRows.length, 3)
  const tradeCells = tradeRows.map((row) => row.children.map((cell) => textOf(cell)))
  assert.deepEqual(tradeCells[0], ['2024-01-08', '买入', '11.000', '100', '—', '—', 'entry'])
  assert.equal(tradeCells[1][0], '2024-01-05')
  assert.equal(tradeCells[1][4], '50.00')
  assert.equal(tradeCells[1][5], '4.88%')
  assert.equal(tradeCells[2][0], '2024-01-03')

  // Drawdown rows are focusable controls; no reset button until a row is focused.
  const drawdownRows = byClass(tree, 'dvt-bt-ddrow')
  assert.ok(drawdownRows.length > 0)
  for (const row of drawdownRows) {
    assert.equal(row.props.tabIndex, 0)
    assert.equal(typeof row.props.onKeyDown, 'function')
    assert.match(row.props['aria-label'], /按 Enter 或空格/)
  }
  assert.equal(byClass(tree, 'dvt-bt-reset').length, 0)

  // Duplicate rebalance dates still get unique keys.
  const rebalanceRows = nodesOf(
    findNode(tree, (node) => node.type === 'details' && textOf(node.children[0]) === '调仓记录（最近 2 次）'),
    (node) => node.type === 'tr' && node.props?.key !== undefined && textOf(node).includes('2024-01-03'),
  )
  assert.equal(rebalanceRows.length, 2, 'both same-day rebalances render')
  assert.equal(new Set(keysOf(rebalanceRows)).size, 2)

  // Indicator evidence lists every declared indicator.
  const evidence = findNode(tree, (node) => node.type === 'details' && textOf(node.children[0]) === '指标来源（6）')
  assert.ok(evidence)
  assert.equal(byTag(evidence, 'tbody')[0].children.length, 6)
})

test('panel: symbol switch updates tables/chart; sub selection by id and overlay toggles rebuild', async () => {
  const payload = makeDailyPayload()
  const { api, fake } = mountPanel({ responder: () => jsonResponse(payload) })
  await api.settle()
  assert.equal(fake.state.charts.length, 1)

  // Switch to AAA.SH: chart rebuilds once for the symbol; tables follow.
  let tree = api.tree
  const symbolSelect = selectByLabel(tree, '选择标的')
  await api.act(() => symbolSelect.props.onChange({ target: { value: 'AAA.SH' } }))
  tree = api.tree
  assert.equal(selectByLabel(tree, '选择标的').props.value, 'AAA.SH')
  assert.equal(fake.state.charts.length, 2)
  assert.equal(fake.state.charts[1].seriesList[0].data[0].open, payload.symbols[0].bars[0][1], 'candle data is AAA.SH')
  const tradesDetails = findNode(tree, (node) => node.type === 'details' && textOf(node.children[0]) === '交易明细（1）')
  assert.ok(tradesDetails, 'trades table switches to the selected symbol')
  const tradeCells = byTag(tradesDetails, 'tbody')[0].children[0].children.map((cell) => textOf(cell))
  assert.equal(tradeCells[0], '2024-01-04')
  assert.equal(tradeCells[5], '-2.34%')

  // Select RSI(14) by indicator id: the chart rebuild picks window 14, not RSI(6).
  const subSelect = selectByLabel(tree, '选择副图指标')
  await api.act(() => subSelect.props.onChange({ target: { value: indicatorSubValue('rsi:14') } }))
  tree = api.tree
  assert.equal(selectByLabel(tree, '选择副图指标').props.value, indicatorSubValue('rsi:14'))
  assert.equal(fake.state.charts.length, 3)
  const sub14 = fake.state.charts[2].seriesList.filter((series) => series.paneIndex === 1)[0]
  const expected14 = subSeries(payload.symbols[0].bars, 'rsi', { window: 14 })[0].points
  assert.deepEqual(plain(sub14.data), plain(expected14), 'RSI(14) series is computed for the selected indicator id')
  const sub6 = fake.state.charts[1].seriesList.filter((series) => series.paneIndex === 1)[0]
  assert.notDeepEqual(plain(sub6.data), plain(sub14.data), 'RSI(6) and RSI(14) differ')

  // Toggling an overlay rebuilds the chart (overlay set is part of the build key).
  const toggle = findNode(
    tree,
    (node) => node.type === 'input' && node.props?.type === 'checkbox',
  )
  assert.ok(toggle)
  assert.equal(toggle.props.checked, true)
  await api.act(() => toggle.props.onChange({ target: { checked: false } }))
  tree = api.tree
  assert.equal(fake.state.charts.length, 4)
  assert.equal(findNode(tree, (node) => node.type === 'input' && node.props?.type === 'checkbox').props.checked, false)
})

test('panel: range/focus only adjust the view; drawdown rows are keyboard reachable; reset sits outside summary', async () => {
  const payload = makeDailyPayload()
  const { api, fake } = mountPanel({ responder: () => jsonResponse(payload) })
  await api.settle()
  assert.equal(fake.state.charts.length, 1)
  const chart = fake.state.charts[0]

  // Range change: no rebuild, only the time scale moves.
  await api.act(() => selectByLabel(api.tree, '选择时间区间').props.onChange({ target: { value: '1M' } }))
  assert.equal(fake.state.charts.length, 1, 'range change must not rebuild the chart')
  assert.deepEqual(plain(chart.timeScaleCalls.at(-1)), {
    type: 'setVisibleLogicalRange',
    range: { from: 8, to: 29 },
  })

  // Click a drawdown row: zoom to the episode + repaint, still the same chart.
  let rows = byClass(api.tree, 'dvt-bt-ddrow')
  await api.act(() => rows[0].props.onClick())
  assert.equal(fake.state.charts.length, 1, 'focus change must not rebuild the chart')
  assert.equal(plain(chart.timeScaleCalls.at(-1)).type, 'setVisibleRange')
  assert.equal(chart.resizeCalls.at(-1).force, true)
  rows = byClass(api.tree, 'dvt-bt-ddrow')
  assert.match(rows[0].props.className, /is-active/)
  assert.equal(rows[0].props['aria-current'], 'true')
  assert.doesNotMatch(rows[1].props.className, /is-active/)

  // Reset button moved out of <summary>.
  const resetButton = findNode(api.tree, (node) => node.type === 'button' && textOf(node) === '重置缩放')
  assert.ok(resetButton)
  const summaries = byTag(api.tree, 'summary')
  for (const summary of summaries) {
    assert.equal(nodesOf(summary, (node) => node.type === 'button').length, 0, 'no interactive button inside summary')
  }
  const drawdownDetails = findNode(
    api.tree,
    (node) => node.type === 'details' && byClass(node, 'dvt-bt-ddrow').length > 0,
  )
  assert.ok(drawdownDetails)
  assert.equal(nodesOf(drawdownDetails, (node) => node === resetButton).length, 1, 'reset button lives inside the details, after the summary')
  assert.match(textOf(byClass(api.tree, 'dvt-bt-dd-toolbar')[0]), /重置缩放/)

  // Keyboard: Enter on the second row moves the focus; Space on the first moves it back.
  let prevented = 0
  await api.act(() => rows[1].props.onKeyDown({ key: 'Enter', preventDefault: () => (prevented += 1) }))
  rows = byClass(api.tree, 'dvt-bt-ddrow')
  assert.match(rows[1].props.className, /is-active/)
  assert.doesNotMatch(rows[0].props.className, /is-active/)
  assert.equal(fake.state.charts.length, 1)
  await api.act(() => rows[0].props.onKeyDown({ key: ' ', preventDefault: () => (prevented += 1) }))
  rows = byClass(api.tree, 'dvt-bt-ddrow')
  assert.match(rows[0].props.className, /is-active/)
  assert.equal(prevented, 2, 'both Enter and Space call preventDefault (Space must not scroll)')
  assert.equal(fake.state.charts.length, 1)

  // Reset via the button: focus clears, range control applies again, no rebuild.
  const currentReset = findNode(api.tree, (node) => node.type === 'button' && textOf(node) === '重置缩放')
  await api.act(() => currentReset.props.onClick())
  assert.equal(fake.state.charts.length, 1)
  assert.equal(byClass(api.tree, 'dvt-bt-reset').length, 0)
  assert.equal(byClass(api.tree, 'dvt-bt-ddrow').some((row) => /is-active/.test(row.props.className)), false)
  assert.deepEqual(plain(chart.timeScaleCalls.at(-1)), {
    type: 'setVisibleLogicalRange',
    range: { from: 8, to: 29 },
  })

  // Changing the range while focused clears the focus and zooms by range.
  rows = byClass(api.tree, 'dvt-bt-ddrow')
  await api.act(() => rows[0].props.onClick())
  assert.equal(byClass(api.tree, 'dvt-bt-ddrow')[0].props['aria-current'], 'true')
  // 3M is 63 bars, more than the 30-bar fixture: the range applies fitContent.
  await api.act(() => selectByLabel(api.tree, '选择时间区间').props.onChange({ target: { value: '3M' } }))
  assert.equal(fake.state.charts.length, 1)
  assert.equal(byClass(api.tree, 'dvt-bt-reset').length, 0)
  assert.equal(byClass(api.tree, 'dvt-bt-ddrow').some((row) => /is-active/.test(row.props.className)), false)
  assert.deepEqual(plain(chart.timeScaleCalls.at(-1)), { type: 'fitContent' })
})

test('panel: theme mutations rebuild the chart; a new run key refetches and rebuilds on new payload identity', async () => {
  const payload = makeDailyPayload()
  const observers = []
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      observers.push(this)
    }
    observe() {}
    disconnect() {}
  }
  const navigation = { address: runAddress('session-1/alpha/run-1') }
  let responderCalls = 0
  const { api, fake, fetches, bodyProps } = mountPanel({
    MutationObserver: FakeMutationObserver,
    navigation,
    responder: () => {
      responderCalls += 1
      return jsonResponse(responderCalls === 1 ? payload : clone(payload))
    },
  })
  await api.settle()
  assert.equal(fake.state.charts.length, 1)
  assert.equal(observers.length, 1)

  // A host theme attribute change bumps themeTick and re-reads the palette.
  await api.act(() => observers[0].callback())
  assert.equal(fake.state.charts.length, 2, 'theme change rebuilds the chart')

  // Changing the tab resource refetches; even identical payload content is a
  // new payload identity, so the build effect re-runs.
  navigation.address = runAddress('session-1/alpha/run-2')
  api.setProps(bodyProps())
  await api.settle()
  assert.equal(fetches.length, 2)
  assert.match(fetches[1].url, /run=session-1%2Falpha%2Frun-2/)
  assert.equal(fake.state.charts.length, 3)
  assert.equal(fake.state.charts[2].seriesList[0].data.length, 30)
})

test('panel: missing key shows an alert with retry and never fetches', async () => {
  const { api, fetches } = mountPanel({ navigation: {}, responder: () => jsonResponse(makeDailyPayload()) })
  await api.settle()
  const tree = api.tree
  assert.equal(fetches.length, 0)
  const alert = findNode(tree, (node) => node.props?.role === 'alert')
  assert.ok(alert)
  assert.match(textOf(alert), /缺少回测标识/)
  const retry = findNode(alert, (node) => node.type === 'button')
  assert.ok(retry)
  await api.act(() => retry.props.onClick())
  await api.settle()
  assert.equal(fetches.length, 0, 'retrying without a run key still cannot fetch')
  assert.match(textOf(findNode(api.tree, (node) => node.props?.role === 'alert')), /缺少回测标识/)
  assert.equal(api.tree.children.length > 0, true)
})

test('panel: bad response and host errors show role=alert and retry recovers', async () => {
  const payload = makeDailyPayload()
  let mode = 'html'
  const { api, fetches, fake } = mountPanel({
    responder: (call, count) => {
      if (mode === 'html') return jsonResponse('<html>Bad Gateway</html>', { status: 502 })
      if (mode === 'schema') return jsonResponse({ schema: 2, ok: true })
      if (mode === 'host-error') {
        return jsonResponse({ schema: 1, ok: false, error: { code: 'run-not-found', message: '找不到回测' } }, { status: 404 })
      }
      if (mode === 'network') throw new TypeError('connection refused')
      return jsonResponse(payload)
    },
  })
  await api.settle()
  let tree = api.tree
  let alert = findNode(tree, (node) => node.props?.role === 'alert')
  assert.ok(alert)
  assert.match(textOf(alert), /bad-response/)
  assert.match(textOf(alert), /HTTP 502/)
  assert.equal(byClass(tree, 'dvt-bt-chart').length, 0)
  assert.equal(fake.state.charts.length, 0)
  let retry = findNode(alert, (node) => node.type === 'button')
  assert.equal(textOf(retry), '重试')

  // Retry after a host error keeps the host code visible.
  mode = 'host-error'
  await api.act(() => retry.props.onClick())
  await api.settle()
  tree = api.tree
  alert = findNode(tree, (node) => node.props?.role === 'alert')
  assert.match(textOf(alert), /run-not-found/)
  assert.match(textOf(alert), /找不到回测/)
  assert.equal(fetches.length, 2)
  retry = findNode(alert, (node) => node.type === 'button')

  // A wrong schema is a bad-response, not a TypeError.
  mode = 'schema'
  await api.act(() => retry.props.onClick())
  await api.settle()
  tree = api.tree
  alert = findNode(tree, (node) => node.props?.role === 'alert')
  assert.match(textOf(alert), /bad-response/)
  assert.match(textOf(alert), /schema/)
  retry = findNode(alert, (node) => node.type === 'button')

  // Network failure maps to the retryable network code.
  mode = 'network'
  await api.act(() => retry.props.onClick())
  await api.settle()
  tree = api.tree
  alert = findNode(tree, (node) => node.props?.role === 'alert')
  assert.match(textOf(alert), /network/)
  assert.match(textOf(alert), /connection refused/)
  retry = findNode(alert, (node) => node.type === 'button')

  // Retry succeeds: error disappears, payload/chart render.
  mode = 'ok'
  await api.act(() => retry.props.onClick())
  await api.settle()
  tree = api.tree
  assert.equal(findNode(tree, (node) => node.props?.role === 'alert'), null)
  assert.equal(fetches.length, 5)
  assert.equal(fake.state.charts.length, 1)
  assert.match(textOf(byClass(tree, 'dvt-bt-header__title')[0]), /AAA\.SH · BBB\.SH/)
})

test('panel: unmount aborts the in-flight request and ignores its late resolution', async () => {
  let resolveFetch
  const payload = makeDailyPayload()
  const calls = []
  const { api } = mountPanel({
    fetchImpl: (url, init) => {
      const call = { url, init, aborted: false }
      calls.push(call)
      init.signal?.addEventListener(
        'abort',
        () => {
          call.aborted = true
        },
        { once: true },
      )
      return new Promise((resolve) => {
        resolveFetch = resolve
      })
    },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].aborted, false)
  assert.match(textOf(api.tree), /正在读取回测产物/)
  api.unmount()
  await api.settle()
  assert.equal(calls[0].aborted, true, 'unmount aborts the fetch signal')
  resolveFetch(jsonResponse(payload))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(api.tree, null, 'late resolution after unmount does not update state')
})

test('panel: a chart build error shows an alert with retry while the tables stay usable', async () => {
  const payload = makeDailyPayload()
  const fake = makeFakeChartRuntime()
  let attempts = 0
  const flakyRuntime = {
    ...fake.runtime,
    createChart(host, options) {
      attempts += 1
      if (attempts === 1) throw new Error('canvas unavailable')
      return fake.runtime.createChart(host, options)
    },
  }
  const { api } = mountPanel({ responder: () => jsonResponse(payload), runtime: flakyRuntime })
  await api.settle()
  let tree = api.tree
  assert.equal(fake.state.charts.length, 0)
  const chartAlert = findNode(tree, (node) => node.props?.className === 'dvt-bt-chart-error')
  assert.ok(chartAlert, 'chart failure renders its own alert')
  assert.equal(chartAlert.props.role, 'alert')
  assert.match(textOf(chartAlert), /图表渲染失败：canvas unavailable/)
  // The rest of the panel is still rendered around the broken chart.
  assert.match(textOf(tree), /交易明细（3）/)
  assert.match(textOf(tree), /指标来源（6）/)
  const retry = findNode(chartAlert, (node) => node.type === 'button')
  assert.equal(textOf(retry), '重试')

  await api.act(() => retry.props.onClick())
  await api.settle()
  tree = api.tree
  assert.equal(attempts, 2)
  assert.equal(findNode(tree, (node) => node.props?.className === 'dvt-bt-chart-error'), null)
  assert.equal(byClass(tree, 'dvt-bt-chart').length, 1)
  assert.equal(fake.state.charts.length, 1)
  assert.equal(fake.state.charts[0].options.height, 910)
})

test('panel: intraday payload renders numeric times in tables, enables timeVisible and marker filtering', async () => {
  const payload = makeIntradayPayload()
  const { api, fake } = mountPanel({ responder: () => jsonResponse(payload) })
  await api.settle()
  const tree = api.tree
  assert.equal(fake.state.charts.length, 1)
  const chart = fake.state.charts[0]
  assert.equal(chart.options.timeScale.timeVisible, true)
  assert.equal(chart.options.timeScale.secondsVisible, false)
  assert.equal(chart.options.height, 730)
  // Both fixture trades sit on bar times (16:00 buy, 17:00 sell), so both
  // become markers; off-grid filtering is covered in client-backtest.test.mjs.
  assert.equal(fake.state.markers.length, 1)
  assert.deepEqual(
    plain(fake.state.markers[0].markers.map((marker) => marker.time)),
    [1704211200, 1704214800],
  )

  // No separate indicators: the dropdown falls back to the built-in kinds.
  const subSelect = selectByLabel(tree, '选择副图指标')
  assert.equal(subSelect.props.value, 'volume')
  assert.deepEqual(
    byTag(subSelect, 'option').map((option) => textOf(option)),
    ['成交量', '动量', '波动率', 'RSI', 'MACD', 'KDJ', 'ATR'],
  )

  // Numeric epoch seconds display as UTC `YYYY-MM-DD HH:mm` in both tables.
  const tradesDetails = findNode(tree, (node) => node.type === 'details' && textOf(node.children[0]) === '交易明细（2）')
  assert.ok(tradesDetails)
  const cells = byTag(tradesDetails, 'tbody')[0].children.map((row) => row.children.map((cell) => textOf(cell)))
  assert.equal(cells[0][0], '2024-01-02 17:00', '17:00 sell row renders its UTC clock time')
  assert.equal(cells[0][5], '0.50%')
  assert.equal(cells[1][0], '2024-01-02 16:00')
  const drawdownRows = byClass(tree, 'dvt-bt-ddrow')
  assert.equal(drawdownRows.length, 1)
  const drawdownCells = drawdownRows[0].children.map((cell) => textOf(cell))
  assert.equal(drawdownCells[2], '2024-01-02 17:00', 'drawdown peak time is formatted from epoch seconds')
})

test('panel: missing run.codes symbol falls back to symbols[0] as the effective symbol', async () => {
  const payload = makeDailyPayload()
  payload.run.codes = ['MISSING.SH', 'AAA.SH']
  const { api, fake } = mountPanel({ responder: () => jsonResponse(payload) })
  await api.settle()
  const tree = api.tree
  assert.equal(selectByLabel(tree, '选择标的').props.value, 'AAA.SH')
  assert.equal(fake.state.charts.length, 1)
  assert.equal(fake.state.charts[0].seriesList[0].data[0].open, payload.symbols[0].bars[0][1])
  const tradesDetails = findNode(tree, (node) => node.type === 'details' && textOf(node.children[0]) === '交易明细（1）')
  assert.ok(tradesDetails, 'trades table follows the fallback symbol')
})

test('panel: long trade histories keep the latest 60 and show the total in the title', async () => {
  const payload = makeDailyPayload()
  payload.trades = Array.from({ length: 65 }, (_, index) => ({
    time: '2024-01-03',
    code: 'BBB.SH',
    side: index % 2 === 0 ? 'buy' : 'sell',
    price: 20 + index,
    qty: 10,
    event: index % 2 === 0 ? 'entry' : 'exit',
    pnl: index % 2 === 0 ? null : index,
    returnPct: index % 2 === 0 ? null : 1.5,
    reason: '',
    holdingBars: null,
  }))
  const { api } = mountPanel({ responder: () => jsonResponse(payload) })
  await api.settle()
  const tree = api.tree
  const tradesDetails = findNode(
    tree,
    (node) => node.type === 'details' && textOf(node.children[0]) === '交易明细（最近 60 / 共 65）',
  )
  assert.ok(tradesDetails, 'title shows recent 60 of 65')
  const rows = byTag(tradesDetails, 'tbody')[0].children
  assert.equal(rows.length, 60)
  assert.equal(new Set(keysOf(rows)).size, 60, 'duplicate dates/sides/events still get unique keys')
  // Reversed order: the newest trade (index 64, a buy with null returnPct) comes first.
  assert.equal(textOf(rows[0].children[2]), '84.000')
  assert.equal(textOf(rows[0].children[5]), '—')
  assert.equal(textOf(rows[1].children[2]), '83.000')
  assert.equal(textOf(rows[1].children[5]), '1.50%')
})
