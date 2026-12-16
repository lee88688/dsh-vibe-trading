import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildChartPayload,
  chartCacheSize,
  clearChartCache,
  CHART_LIMITS,
} from '../dist/lib/chart/build.js'
import { createChartHandler } from '../dist/lib/chart/route.js'
import { CHART_ROUTE_PATH } from '../dist/lib/chart/types.js'
import { computeTopDrawdowns, drawdownZones } from '../dist/lib/chart/diagnosis.js'
import { parseChartTime } from '../dist/lib/chart/time.js'

const fixture = fileURLToPath(new URL('./fixtures/chart-run/', import.meta.url))

async function tempRoot(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dvt-host-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  return root
}

/** Copy the chart fixture into `<root>/runs/<key>` with a patched run_card. */
async function copyFixtureRun(t, { key = 'fixture-run', base = null } = {}) {
  const root = base ?? (await tempRoot(t))
  const runs = path.join(root, 'runs')
  const dir = path.join(runs, ...key.split('/'))
  await fsp.mkdir(path.dirname(dir), { recursive: true })
  await fsp.cp(fixture, dir, { recursive: true })
  const strategy = await fsp.readFile(path.join(dir, 'code/signal_engine.py'), 'utf8')
  const cardPath = path.join(dir, 'run_card.json')
  const card = JSON.parse(await fsp.readFile(cardPath, 'utf8'))
  card.run_dir = dir
  card.reproducibility.strategy_hash = createHash('sha256').update(strategy, 'utf8').digest('hex')
  await fsp.writeFile(cardPath, JSON.stringify(card, null, 2))
  return { root: runs, dir, key, base: root }
}

/** Write an arbitrary run tree under `<root>/runs/<key>`. */
async function writeRun(t, key, files, { base = null } = {}) {
  const root = base ?? (await tempRoot(t))
  const runs = path.join(root, 'runs')
  const dir = path.join(runs, ...key.split('/'))
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(dir, ...relative.split('/'))
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2))
  }
  return { root: runs, dir, key, base: root }
}

async function linkDir(target, link) {
  try {
    await fsp.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
}

const cardOf = (codes = ['TEST.SH'], extra = {}) => ({
  schema_version: '1.0',
  generated_at: '2024-01-05T00:00:00Z',
  backtest: {
    codes,
    start_date: '2024-01-01',
    end_date: '2024-01-04',
    interval: '1D',
    source: 'local',
    initial_cash: 1_000_000,
  },
  metrics: { total_return: 0.1 },
  warnings: [],
  ...extra,
})

const ohlcvCsv = (rows) => ['trade_date,open,high,low,close,volume', ...rows.map((row) => row.join(','))].join('\n')
const dailyOhlcv = ohlcvCsv([
  ['2024-01-01', 10, 10.5, 9.8, 10.2, 1000],
  ['2024-01-02', 10.2, 10.6, 10.0, 10.4, 1100],
  ['2024-01-03', 10.4, 10.8, 10.1, 10.5, 1200],
  ['2024-01-04', 10.5, 10.9, 10.2, 10.7, 1300],
])
const equityCsv = (rows) =>
  ['timestamp,ret,equity,drawdown,benchmark_equity,active_ret', ...rows.map((row) => row.join(','))].join('\n')
const simpleEquity = equityCsv([
  ['2024-01-02', 0.0, 1000000.0, 0.0, 1000000.0, 0.0],
  ['2024-01-03', 0.01, 1010000.0, -0.01, 1005000.0, 0.005],
  ['2024-01-04', 0.02, 1030200.0, 0.0, 1010000.0, 0.01],
])

/* ------------------------------------------------------------------------- */
/* HOST-2 / HOST-8: nested Unicode run keys end to end                        */
/* ------------------------------------------------------------------------- */

test('nested Unicode/space run keys round-trip through payload and route', async (t) => {
  const key = 'session-1/中文 run/阶段 1'
  const run = await copyFixtureRun(t, { key })
  const payload = await buildChartPayload(run.root, key)
  assert.equal(payload.ok, true)
  assert.equal(payload.run.key, key)

  const handler = createChartHandler(run.root)
  const response = await handler(new Request(`http://localhost${CHART_ROUTE_PATH}?run=${encodeURIComponent(key)}`))
  assert.equal(response.status, 200)
  const routed = await response.json()
  assert.equal(routed.ok, true)
  assert.equal(routed.run.key, key)

  // A key with surrounding whitespace is trimmed to the same run.
  const trimmed = await buildChartPayload(run.root, `  ${key}  `)
  assert.equal(trimmed.ok, true)
  assert.equal(trimmed.run.key, key)

  // `%2F` in the query decodes to the nested separator (not a literal `%2F`).
  const nested = await handler(new Request(`http://localhost${CHART_ROUTE_PATH}?run=session-1%2F%E4%B8%AD%E6%96%87%20run%2F%E9%98%B6%E6%AE%B5%201`))
  assert.equal(nested.status, 200)
  assert.equal((await nested.json()).run.key, key)
})

/* ------------------------------------------------------------------------- */
/* HOST-3: codes / ohlcv whitelist and containment                            */
/* ------------------------------------------------------------------------- */

test('traversal codes in run_card.json are ignored and never used as file paths', async (t) => {
  const run = await copyFixtureRun(t)
  const cardPath = path.join(run.dir, 'run_card.json')
  const card = JSON.parse(await fsp.readFile(cardPath, 'utf8'))
  card.backtest.codes = ['../../../../../evil', 'TEST.SH', 'BAD:CODE']
  await fsp.writeFile(cardPath, JSON.stringify(card, null, 2))
  // A CSV outside the run tree that a path-building implementation could reach.
  await fsp.writeFile(path.join(run.base, 'evil.csv'), ohlcvCsv([['2024-01-01', 1, 1, 1, 1, 1]]))

  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.symbols.map((entry) => entry.code), ['TEST.SH'])
  assert.deepEqual(payload.run.codes, ['TEST.SH'])
  assert.equal(payload.run.title, 'TEST.SH')
  assert.ok(payload.quality.notes.some((note) => note.includes('codes') && note.includes('非法')))
  assert.equal(payload.quality.status, 'partial')
})

test('index and futures symbols are supported while unsafe ohlcv file names are ignored', async (t) => {
  const bars = ohlcvCsv([
    ['2024-01-02', 10, 10.5, 9.8, 10.2, 1000],
    ['2024-01-03', 10.2, 10.6, 10.0, 10.4, 1100],
    ['2024-01-04', 10.4, 10.8, 10.1, 10.5, 1200],
  ])
  const run = await writeRun(t, 'index-symbols', {
    'run_card.json': cardOf(['^GSPC', 'ES=F']),
    'artifacts/equity.csv': simpleEquity,
    'artifacts/ohlcv_^GSPC.csv': bars,
    'artifacts/ohlcv_ES=F.csv': bars,
    // A file whose stem is not a safe symbol is never offered as a symbol.
    'artifacts/ohlcv_evil!.csv': bars,
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.symbols.map((entry) => entry.code), ['^GSPC', 'ES=F'])
  assert.deepEqual(payload.run.codes, ['^GSPC', 'ES=F'])
  assert.equal(payload.run.title, '^GSPC · ES=F')
})

test('a junction run directory escaping the runs root is rejected as invalid-run', async (t) => {
  const base = await tempRoot(t)
  const outside = await copyFixtureRun(t, { key: 'outside-run', base: await tempRoot(t) })
  const runs = path.join(base, 'runs')
  await fsp.mkdir(runs, { recursive: true })
  const linked = await linkDir(outside.dir, path.join(runs, 'evil'))
  if (!linked) return
  const payload = await buildChartPayload(runs, 'evil')
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'invalid-run')
})

test('a junction artifacts directory pointing outside the run is never read', async (t) => {
  const run = await writeRun(t, 'fixture-run', {
    'run_card.json': cardOf(['TEST.SH']),
  })
  const outside = path.join(run.base, 'outside-artifacts')
  await fsp.mkdir(outside, { recursive: true })
  await fsp.writeFile(path.join(outside, 'equity.csv'), simpleEquity)
  await fsp.writeFile(path.join(outside, 'ohlcv_TEST.SH.csv'), dailyOhlcv)
  const linked = await linkDir(outside, path.join(run.dir, 'artifacts'))
  if (!linked) return
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'equity-invalid')
  assert.match(payload.error.message, /指向回测目录之外/)
  assert.ok(!payload.error.message.includes(run.base), 'error message must not echo host paths')
  assert.ok(!payload.error.message.includes(outside))
})

test('a junction code directory pointing outside the run is ignored for strategy inference', async (t) => {
  const run = await copyFixtureRun(t)
  const outsideCode = path.join(run.base, 'outside-code')
  await fsp.mkdir(outsideCode, { recursive: true })
  await fsp.writeFile(
    path.join(outsideCode, 'signal_engine.py'),
    'class SignalEngine:\n    def generate(self, data_map):\n        return close.rolling(7).mean()\n',
  )
  const codeDir = path.join(run.dir, 'code')
  await fsp.rm(codeDir, { recursive: true, force: true })
  const linked = await linkDir(outsideCode, codeDir)
  if (!linked) return
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.equal(payload.spec.mode, 'default')
  assert.ok(payload.quality.missing.includes('code/signal_engine.py'))
  assert.ok(payload.quality.notes.some((note) => note.includes('code/signal_engine.py') && note.includes('指向回测目录之外')))
  assert.ok(!JSON.stringify(payload.quality.notes).includes(run.base))
})

/* ------------------------------------------------------------------------- */
/* HOST-5: empty/NaN equity cells skip the whole row                          */
/* ------------------------------------------------------------------------- */

test('equity rows with empty/NaN equity are skipped across all aligned arrays', async (t) => {
  const run = await writeRun(t, 'equity-bad', {
    'run_card.json': cardOf(),
    'artifacts/ohlcv_TEST.SH.csv': dailyOhlcv,
    'artifacts/equity.csv': equityCsv([
      ['2024-01-02', 0.0, 1000000.0, 0.0, 1000000.0, 0.0],
      ['2024-01-03', 0.01, '', -0.01, 1005000.0, 0.005],
      ['2024-01-04', 0.02, 'NaN', 0.0, 1010000.0, 0.01],
    ]),
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.equity.dates, ['2024-01-02'])
  assert.deepEqual(payload.equity.equity, [1000000])
  assert.deepEqual(payload.equity.drawdown, [0])
  assert.deepEqual(payload.equity.benchmark, [1000000])
  assert.deepEqual(payload.equity.ret, [0])
  assert.deepEqual(payload.equity.activeRet, [0])
  assert.ok(payload.quality.notes.some((note) => note.includes('equity') && note.includes('NaN') && note.includes('已跳过')))
  assert.equal(payload.quality.status, 'partial')
})

test('an equity file whose every row is invalid fails as equity-invalid', async (t) => {
  const run = await writeRun(t, 'equity-all-bad', {
    'run_card.json': cardOf(),
    'artifacts/ohlcv_TEST.SH.csv': dailyOhlcv,
    'artifacts/equity.csv': equityCsv([
      ['2024-01-02', 0.0, '', 0.0, 1000000.0, 0.0],
      ['2024-01-03', 0.01, 'NaN', -0.01, 1005000.0, 0.005],
    ]),
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'equity-invalid')
})

/* ------------------------------------------------------------------------- */
/* HOST-9: OHLCV/equity sort, dedupe, numeric validation                      */
/* ------------------------------------------------------------------------- */

test('OHLCV rows are sorted, de-duplicated (last wins) and bad rows skipped with notes', async (t) => {
  const run = await writeRun(t, 'bars-messy', {
    'run_card.json': cardOf(),
    'artifacts/ohlcv_TEST.SH.csv': ohlcvCsv([
      ['2024-01-03', 10.4, 10.8, 10.1, 12, 1200],
      ['2024-01-01', 10, 10.5, 9.8, 10.2, 1000],
      ['2024-01-02', 10.2, 10.6, 10.0, 11, 1100],
      ['2024-01-02', 10.3, 10.7, 10.1, 11.5, 1150],
      ['2024-01-04', 10.5, 10.9, 10.2, 'NaN', 1300],
      ['', 10, 10, 10, 10, 1],
      ['2024-01-05', '', 11, 10, 10.6, 900],
    ]),
    'artifacts/equity.csv': simpleEquity,
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  const [symbol] = payload.symbols
  assert.deepEqual(
    symbol.bars.map((bar) => [bar[0], bar[4]]),
    [
      ['2024-01-01', 10.2],
      ['2024-01-02', 11.5],
      ['2024-01-03', 12],
      ['2024-01-05', 10.6],
    ],
  )
  // Missing open falls back to close; volume survives.
  assert.deepEqual(symbol.bars.at(-1), ['2024-01-05', 10.6, 11, 10, 10.6, 900])
  assert.ok(payload.quality.notes.some((note) => note.includes('行时间或收盘价无效')))
  assert.ok(payload.quality.notes.some((note) => note.includes('重复时间')))
  assert.ok(payload.quality.notes.some((note) => note.includes('open/high/low/volume')))
})

test('equity rows are sorted and deduplicated (last row wins)', async (t) => {
  const run = await writeRun(t, 'equity-messy', {
    'run_card.json': cardOf(),
    'artifacts/ohlcv_TEST.SH.csv': dailyOhlcv,
    'artifacts/equity.csv': equityCsv([
      ['2024-01-04', 0.02, 1030200.0, 0.0, 1010000.0, 0.01],
      ['2024-01-02', 0.0, 1111111.0, 0.0, 1000000.0, 0.0],
      ['2024-01-02', 0.0, 1000000.0, 0.0, 1000000.0, 0.0],
      ['2024-01-03', 0.01, 1010000.0, -0.01, 1005000.0, 0.005],
    ]),
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.equity.dates, ['2024-01-02', '2024-01-03', '2024-01-04'])
  assert.deepEqual(payload.equity.equity, [1000000, 1010000, 1030200])
  assert.ok(payload.quality.notes.some((note) => note.includes('重复时间') && note.includes('资金曲线')))
})

/* ------------------------------------------------------------------------- */
/* CLIENT-2 host side: canonical time representation                           */
/* ------------------------------------------------------------------------- */

test('an intraday run uses UTC epoch seconds consistently across every artifact', async (t) => {
  const t0 = parseChartTime('2024-01-02 09:30:00').epochSeconds
  const t1 = parseChartTime('2024-01-02 10:30:00').epochSeconds
  const t2 = parseChartTime('2024-01-03 09:30:00').epochSeconds
  const run = await writeRun(t, 'intraday', {
    'run_card.json': cardOf(['TEST.SH'], {
      backtest: { codes: ['TEST.SH'], start_date: '2024-01-02', end_date: '2024-01-03', interval: '1H', source: 'local' },
    }),
    'artifacts/ohlcv_TEST.SH.csv': ohlcvCsv([
      ['2024-01-02 09:30:00', 10, 10.5, 9.8, 10.2, 1000],
      ['2024-01-02 10:30:00', 10.2, 10.6, 10.0, 10.4, 1100],
      ['2024-01-03 09:30:00', 10.4, 10.8, 10.1, 10.5, 1200],
    ]),
    'artifacts/equity.csv': equityCsv([
      ['2024-01-02 09:30:00', 0.0, 1000000.0, 0.0, 1000000.0, 0.0],
      ['2024-01-02 10:30:00', 0.01, 1010000.0, -0.01, 1005000.0, 0.005],
      ['2024-01-03 09:30:00', 0.02, 1020000.0, 0.0, 1010000.0, 0.01],
    ]),
    'artifacts/trades.csv': [
      'timestamp,code,side,price,qty,reason,pnl,holding_bars,return_pct,event',
      '2024-01-02,TEST.SH,buy,10.2,100,signal,0,0,0,entry',
      '2024-01-02 10:30:00,TEST.SH,sell,10.4,100,signal,20,1,1.9,exit',
      '2024-01-02 11:00:00,TEST.SH,buy,10.3,100,signal,0,0,0,entry',
    ].join('\n'),
    'artifacts/target_positions.csv': [
      'timestamp,TEST.SH',
      '2024-01-02 09:30:00,1.0',
      '2024-01-02 10:30:00,0.5',
      '2024-01-03 09:30:00,0.0',
    ].join('\n'),
    'artifacts/positions.csv': [
      'timestamp,TEST.SH',
      '2024-01-02 09:30:00,0.999',
      '2024-01-02 10:30:00,0.5',
      '2024-01-03 09:30:00,0.0',
    ].join('\n'),
    'artifacts/rebalance_notes.json': {
      rebalances: [
        { date: '2024-01-02', turnover: 0.5, entries: [{ code: 'TEST.SH', weight: 1 }], exits: [] },
        { date: '2024-01-02 10:30:00', turnover: 0.2, entries: [], exits: [{ code: 'TEST.SH', weight: 0.5 }] },
        { date: '2024-01-09', turnover: 0.1, entries: [], exits: [] },
      ],
    },
    'chart_spec.json': {
      schema: 1,
      annotations: [
        { type: 'line', mode: 'horizontal', price: 10.4, label: '压力' },
        { type: 'point', time: '2024-01-02', price: 10.2, label: '开盘' },
        { type: 'point', time: '2024-01-02 10:30:00', price: 10.4, label: '收盘' },
        { type: 'point', time: '2024-01-09', price: 10.4, label: '无 bar' },
      ],
      series: [{ id: 'z', label: 'z', source: { recipe: 'zscore_cumsum', window: 2 } }],
    },
  })

  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.symbols[0].bars.map((bar) => bar[0]), [t0, t1, t2])
  assert.deepEqual(payload.equity.dates, [t0, t1, t2])
  assert.deepEqual(payload.trades.map((trade) => trade.time), [t0, t1])
  assert.deepEqual(payload.weights.dates, [t0, t1, t2])
  assert.deepEqual(payload.weights.target['TEST.SH'], [1, 0.5, 0])
  assert.deepEqual(payload.weights.actual['TEST.SH'], [0.999, 0.5, 0])
  assert.deepEqual(payload.rebalances.map((entry) => entry.date), [t0, t1])
  assert.deepEqual(payload.annotations.map((entry) => entry.time), [undefined, t0, t1])
  assert.equal(payload.annotations[0].mode, 'horizontal')
  assert.deepEqual(payload.series[0].points.map((point) => point.time), [t0, t1, t2])
  // Unmatched trade at 11:00, rebalance on 01-09 and annotation on 01-09 are skipped with notes.
  assert.ok(payload.quality.notes.some((note) => note.includes('trades.csv') && note.includes('时间无法匹配')))
  assert.ok(payload.quality.notes.some((note) => note.includes('rebalance_notes.json') && note.includes('日期无法匹配')))
  assert.ok(payload.quality.notes.some((note) => note.includes('point')))
  assert.equal(payload.annotations.length, 3)
  assert.equal(payload.quality.status, 'partial')
})

test('time-bearing bars with at most one bar per day still normalize to date strings', async (t) => {
  const run = await writeRun(t, 'daily-midnight', {
    'run_card.json': cardOf(),
    'artifacts/ohlcv_TEST.SH.csv': ohlcvCsv([
      ['2024-01-02 00:00:00', 10.2, 10.6, 10.0, 10.4, 1100],
      ['2024-01-03 00:00:00', 10.4, 10.8, 10.1, 10.5, 1200],
    ]),
    'artifacts/equity.csv': equityCsv([
      ['2024-01-02 00:00:00', 0.0, 1000000.0, 0.0, 1000000.0, 0.0],
      ['2024-01-03 00:00:00', 0.01, 1010000.0, -0.01, 1005000.0, 0.005],
    ]),
    'artifacts/trades.csv': [
      'timestamp,code,side,price,qty,reason,pnl,holding_bars,return_pct,event',
      '2024-01-02 16:00:00,TEST.SH,buy,10.4,100,signal,0,0,0,entry',
    ].join('\n'),
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.symbols[0].bars.map((bar) => bar[0]), ['2024-01-02', '2024-01-03'])
  assert.deepEqual(payload.equity.dates, ['2024-01-02', '2024-01-03'])
  // A daily trade with a clock time normalizes to its trading date.
  assert.deepEqual(payload.trades.map((trade) => trade.time), ['2024-01-02'])
})

/* ------------------------------------------------------------------------- */
/* HOST-12: corrupt vs missing artifacts, no host path echo                   */
/* ------------------------------------------------------------------------- */

test('corrupt and missing artifacts use distinct error codes with path-free messages', async (t) => {
  const base = await tempRoot(t)
  const runs = path.join(base, 'runs')
  const mk = (key, files) => writeRun(t, key, files, { base })

  const runCardMissing = await mk('card-missing', {
    'artifacts/ohlcv_TEST.SH.csv': dailyOhlcv,
    'artifacts/equity.csv': simpleEquity,
  })
  let payload = await buildChartPayload(runs, runCardMissing.key)
  assert.equal(payload.error.code, 'run-card-missing')

  const runCardInvalid = await mk('card-invalid', { 'run_card.json': '{not json' })
  payload = await buildChartPayload(runs, runCardInvalid.key)
  assert.equal(payload.error.code, 'run-card-invalid')
  assert.match(payload.error.message, /不是合法 JSON/)
  assert.ok(!payload.error.message.includes(base))
  assert.ok(!payload.error.message.includes(runCardInvalid.dir))

  const runCardArray = await mk('card-array', { 'run_card.json': '[]' })
  payload = await buildChartPayload(runs, runCardArray.key)
  assert.equal(payload.error.code, 'run-card-invalid')

  const equityMissing = await mk('equity-missing', {
    'run_card.json': cardOf(),
    'artifacts/ohlcv_TEST.SH.csv': dailyOhlcv,
  })
  payload = await buildChartPayload(runs, equityMissing.key)
  assert.equal(payload.error.code, 'equity-missing')

  const equityCorrupt = await mk('equity-corrupt', {
    'run_card.json': cardOf(),
    'artifacts/ohlcv_TEST.SH.csv': dailyOhlcv,
    'artifacts/equity.csv': 'timestamp,equity\n"unterminated\n',
  })
  payload = await buildChartPayload(runs, equityCorrupt.key)
  assert.equal(payload.error.code, 'equity-invalid')

  const equityNoColumn = await mk('equity-no-col', {
    'run_card.json': cardOf(),
    'artifacts/ohlcv_TEST.SH.csv': dailyOhlcv,
    'artifacts/equity.csv': 'timestamp,value\n2024-01-02,1\n',
  })
  payload = await buildChartPayload(runs, equityNoColumn.key)
  assert.equal(payload.error.code, 'equity-invalid')
  assert.match(payload.error.message, /timestamp\/equity/)

  const ohlcvMissing = await mk('ohlcv-missing', {
    'run_card.json': cardOf(),
    'artifacts/equity.csv': simpleEquity,
  })
  payload = await buildChartPayload(runs, ohlcvMissing.key)
  assert.equal(payload.error.code, 'ohlcv-missing')

  const ohlcvCorrupt = await mk('ohlcv-corrupt', {
    'run_card.json': cardOf(),
    'artifacts/equity.csv': simpleEquity,
    'artifacts/ohlcv_TEST.SH.csv': 'trade_date,open,high,low,volume\n2024-01-02,1,2,3,4\n',
  })
  payload = await buildChartPayload(runs, ohlcvCorrupt.key)
  assert.equal(payload.error.code, 'ohlcv-invalid')

  const ohlcvNaN = await mk('ohlcv-nan', {
    'run_card.json': cardOf(),
    'artifacts/equity.csv': simpleEquity,
    'artifacts/ohlcv_TEST.SH.csv': 'trade_date,open,high,low,close,volume\n2024-01-02,1,2,3,NaN,4\n',
  })
  payload = await buildChartPayload(runs, ohlcvNaN.key)
  assert.equal(payload.error.code, 'ohlcv-invalid')
})

test('optional corrupt JSON artifacts become notes instead of failing the payload', async (t) => {
  const run = await copyFixtureRun(t)
  await fsp.writeFile(path.join(run.dir, 'artifacts/rebalance_notes.json'), '{oops')
  await fsp.writeFile(path.join(run.dir, 'artifacts/risk_xray.json'), 'not json')
  await fsp.writeFile(path.join(run.dir, 'artifacts/metrics.csv'), '')
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.equal(payload.rebalances.length, 0)
  assert.equal(payload.risk, null)
  assert.ok(payload.quality.notes.some((note) => note.includes('rebalance_notes.json')))
  assert.ok(payload.quality.notes.some((note) => note.includes('risk_xray.json')))
  assert.equal(payload.quality.status, 'partial')
  // Metrics fell back to run_card.json.
  assert.equal(payload.metrics.total_return, 0.0302)
})

test('a stale run_dir note never echoes the recorded absolute path', async (t) => {
  const run = await copyFixtureRun(t)
  const cardPath = path.join(run.dir, 'run_card.json')
  const card = JSON.parse(await fsp.readFile(cardPath, 'utf8'))
  card.run_dir = path.join(run.base, 'elsewhere', 'another-run')
  await fsp.writeFile(cardPath, JSON.stringify(card, null, 2))
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  const note = payload.quality.notes.find((entry) => entry.includes('run_dir'))
  assert.ok(note !== undefined)
  assert.ok(!note.includes(run.base), 'note must not echo the recorded path')
  assert.ok(!payload.run.title.includes(run.base))
  assert.equal(payload.run.key, run.key)
})

/* ------------------------------------------------------------------------- */
/* HOST-14: resource limits                                                   */
/* ------------------------------------------------------------------------- */

test('oversized artifacts are rejected/ignored by the 8 MB cap', async (t) => {
  const base = await tempRoot(t)
  const runs = path.join(base, 'runs')

  const bigCard = await writeRun(
    t,
    'big-card',
    {
      'run_card.json': '{"pad":"' + 'x'.repeat(CHART_LIMITS.maxArtifactBytes) + '"}',
      'artifacts/ohlcv_TEST.SH.csv': dailyOhlcv,
      'artifacts/equity.csv': simpleEquity,
    },
    { base },
  )
  let payload = await buildChartPayload(runs, bigCard.key)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'run-card-invalid')
  assert.match(payload.error.message, /超过 8MB/)

  const bigEquity = await writeRun(
    t,
    'big-equity',
    {
      'run_card.json': cardOf(),
      'artifacts/ohlcv_TEST.SH.csv': dailyOhlcv,
      'artifacts/equity.csv': 'timestamp,equity\n' + 'x'.repeat(CHART_LIMITS.maxArtifactBytes),
    },
    { base },
  )
  payload = await buildChartPayload(runs, bigEquity.key)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'equity-invalid')
  assert.match(payload.error.message, /超过 8MB/)

  // Optional artifacts over the cap are skipped with a note; the run still loads.
  const bigOptional = await copyFixtureRun(t, { base })
  await fsp.writeFile(path.join(bigOptional.dir, 'artifacts/risk_xray.json'), 'x'.repeat(CHART_LIMITS.maxArtifactBytes + 1))
  payload = await buildChartPayload(bigOptional.root, bigOptional.key)
  assert.equal(payload.ok, true)
  assert.equal(payload.risk, null)
  assert.ok(payload.quality.notes.some((note) => note.includes('risk_xray.json') && note.includes('超过')))
})

test('OHLCV files beyond 64 are truncated with a note', async (t) => {
  const symbols = Array.from({ length: CHART_LIMITS.maxOhlcvFiles + 2 }, (_, index) => `S${String(index).padStart(2, '0')}.SH`)
  const files = {
    'run_card.json': cardOf(symbols.slice(0, 32)),
    'artifacts/equity.csv': simpleEquity,
  }
  for (const code of symbols) {
    files[`artifacts/ohlcv_${code}.csv`] = ohlcvCsv([
      ['2024-01-02', 10, 10.5, 9.8, 10.2, 1000],
      ['2024-01-03', 10.2, 10.6, 10.0, 10.4, 1100],
      ['2024-01-04', 10.4, 10.8, 10.1, 10.5, 1200],
    ])
  }
  const run = await writeRun(t, 'many-ohlcv', files)
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.equal(payload.symbols.length, CHART_LIMITS.maxOhlcvFiles)
  assert.ok(payload.quality.notes.some((note) => note.includes('64')))
})

test('a single symbol beyond 20k bars is truncated with a note', async (t) => {
  const dates = []
  const start = Date.UTC(2000, 0, 1)
  for (let index = 0; index <= CHART_LIMITS.maxBarsPerSymbol; index += 1) {
    dates.push(new Date(start + index * 86_400_000).toISOString().slice(0, 10))
  }
  const csv = ['trade_date,open,high,low,close,volume', ...dates.map((date) => `${date},10,11,9,10,100`)].join('\n')
  const run = await writeRun(t, 'many-bars', {
    'run_card.json': cardOf(['TEST.SH']),
    'artifacts/equity.csv': equityCsv([
      [dates[0], 0, 100, 0, 100, 0],
      [dates[1], 0, 101, 0, 101, 0],
    ]),
    'artifacts/ohlcv_TEST.SH.csv': csv,
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.equal(payload.symbols[0].bars.length, CHART_LIMITS.maxBarsPerSymbol)
  assert.ok(payload.quality.notes.some((note) => note.includes('超过 20000 根 K 线')))
})

test('total bar count is capped across symbols', async (t) => {
  const symbols = Array.from({ length: 11 }, (_, index) => `S${String(index).padStart(2, '0')}.SH`)
  const dates = []
  const start = Date.UTC(2000, 0, 1)
  for (let index = 0; index < CHART_LIMITS.maxBarsPerSymbol; index += 1) {
    dates.push(new Date(start + index * 86_400_000).toISOString().slice(0, 10))
  }
  const lines = ['trade_date,open,high,low,close,volume', ...dates.map((date) => `${date},10,11,9,10,100`)]
  const csv = lines.join('\n')
  const files = {
    'run_card.json': cardOf(symbols.slice(0, 32)),
    'artifacts/equity.csv': equityCsv([
      [dates[0], 0, 100, 0, 100, 0],
      [dates[1], 0, 101, 0, 101, 0],
    ]),
  }
  for (const code of symbols) files[`artifacts/ohlcv_${code}.csv`] = csv
  const run = await writeRun(t, 'total-bars', files)
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  const total = payload.symbols.reduce((sum, entry) => sum + entry.bars.length, 0)
  assert.equal(total, CHART_LIMITS.maxTotalBars)
  assert.ok(payload.quality.notes.some((note) => note.includes('总 bar 数')))
  // The equity rows sit on the first two bars of the long grid.
  assert.deepEqual(payload.equity.dates, [dates[0], dates[1]])
})

test('trade and rebalance caps keep the latest entries and report a note', async (t) => {
  // Two old rows followed by 5,000 recent rows cycling 2024-01-03/04: sorting
  // puts the two old rows first, so keeping the tail drops exactly those two.
  const tradeRows = ['timestamp,code,side,price,qty,reason,pnl,holding_bars,return_pct,event']
  const tradeCount = CHART_LIMITS.maxTrades + 2
  for (let index = 0; index < tradeCount; index += 1) {
    const date = index === 0 ? '2024-01-01' : index === 1 ? '2024-01-02' : index % 2 === 0 ? '2024-01-03' : '2024-01-04'
    const side = index % 2 === 0 ? 'buy' : 'sell'
    // `qty` carries the row identity: qty = index + 1.
    tradeRows.push(`${date},TEST.SH,${side},10,${index + 1},signal,0,0,0,${side === 'buy' ? 'entry' : 'exit'}`)
  }
  const rebalanceCount = CHART_LIMITS.maxRebalances + 2
  const rebalances = Array.from({ length: rebalanceCount }, (_, index) => ({
    date: index === 0 ? '2024-01-01' : index === 1 ? '2024-01-02' : index % 2 === 0 ? '2024-01-03' : '2024-01-04',
    turnover: (index + 1) / 1000,
    entries: [{ code: 'TEST.SH', weight: 1 }],
    exits: [],
    top_moves: [{ code: 'TEST.SH', from: 0, to: 1, delta: 1 }],
  }))
  const run = await writeRun(t, 'caps-keep-latest', {
    'run_card.json': cardOf(),
    'artifacts/ohlcv_TEST.SH.csv': dailyOhlcv,
    'artifacts/equity.csv': simpleEquity,
    'artifacts/trades.csv': tradeRows.join('\n'),
    'artifacts/rebalance_notes.json': { rebalances },
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)

  // Trades: the kept 5,000 start at row 3 (2024-01-03) and end on the newest
  // row (2024-01-04, qty 5002), still in ascending time order.
  assert.equal(payload.trades.length, CHART_LIMITS.maxTrades)
  assert.equal(payload.trades[0].time, '2024-01-03')
  assert.equal(payload.trades[0].qty, 3)
  assert.equal(payload.trades.at(-1).time, '2024-01-04')
  assert.equal(payload.trades.at(-1).qty, tradeCount)
  assert.ok(
    payload.trades.every((trade, index) => index === 0 || payload.trades[index - 1].time <= trade.time),
    'retained trades stay ascending',
  )
  assert.ok(
    payload.quality.notes.some((note) => note.includes(`超过 ${CHART_LIMITS.maxTrades} 行`) && note.includes('最近')),
  )

  // Rebalances: same rule, with the newest entry (index 501) retained.
  assert.equal(payload.rebalances.length, CHART_LIMITS.maxRebalances)
  assert.equal(payload.rebalances[0].date, '2024-01-03')
  assert.equal(payload.rebalances[0].turnover, 0.003)
  assert.equal(payload.rebalances.at(-1).date, '2024-01-04')
  assert.equal(payload.rebalances.at(-1).turnover, rebalanceCount / 1000)
  assert.ok(
    payload.rebalances.every((entry, index) => index === 0 || payload.rebalances[index - 1].date <= entry.date),
    'retained rebalances stay ascending',
  )
  assert.ok(
    payload.quality.notes.some(
      (note) => note.includes(`超过 ${CHART_LIMITS.maxRebalances} 条`) && note.includes('最近'),
    ),
  )
})

/* ------------------------------------------------------------------------- */
/* HOST-6: cache signature includes OHLCV; true LRU eviction                  */
/* ------------------------------------------------------------------------- */

test('editing only an OHLCV file invalidates the cached payload', async (t) => {
  clearChartCache()
  t.after(() => clearChartCache())
  const run = await copyFixtureRun(t)
  const first = await buildChartPayload(run.root, run.key)
  assert.equal(first.ok, true)
  assert.equal(first.symbols[0].bars[0][4], 10.2)
  assert.equal(chartCacheSize(), 1)

  // Hit: same result object and no re-read.
  const hit = await buildChartPayload(run.root, run.key)
  assert.equal(hit, first)
  assert.equal(chartCacheSize(), 1)

  // Change ONLY artifacts/ohlcv_TEST.SH.csv (close values + row count).
  await fsp.writeFile(
    path.join(run.dir, 'artifacts/ohlcv_TEST.SH.csv'),
    ohlcvCsv([
      ['2024-01-01', 10, 10.5, 9.8, 20.2, 1000],
      ['2024-01-02', 10.2, 10.6, 10.0, 20.4, 1100],
      ['2024-01-03', 10.4, 10.8, 10.1, 20.5, 1200],
      ['2024-01-04', 10.5, 10.9, 10.2, 20.7, 1300],
      ['2024-01-05', 10.5, 10.9, 10.2, 20.9, 1300],
    ]),
  )
  const refreshed = await buildChartPayload(run.root, run.key)
  assert.equal(refreshed.ok, true)
  assert.notEqual(refreshed, first)
  assert.equal(refreshed.symbols[0].bars[0][4], 20.2)
  assert.equal(refreshed.symbols[0].bars.length, 5)
})

test('the payload cache behaves as an LRU capped at 8 entries', async (t) => {
  clearChartCache()
  t.after(() => clearChartCache())
  const base = await tempRoot(t)
  const runs = []
  for (let index = 1; index <= 9; index += 1) {
    const run = await copyFixtureRun(t, { key: `run-${index}`, base })
    runs.push(run)
  }
  const results = []
  for (let index = 0; index < 8; index += 1) {
    results.push(await buildChartPayload(runs[index].root, runs[index].key))
  }
  assert.equal(chartCacheSize(), 8)

  // Touch run-1: a hit refreshes its recency (LRU, not FIFO).
  const touched = await buildChartPayload(runs[0].root, runs[0].key)
  assert.equal(touched, results[0])
  // Loading run-9 must evict the least-recently-used entry (run-2), not run-1.
  const ninth = await buildChartPayload(runs[8].root, runs[8].key)
  assert.equal(ninth.ok, true)
  assert.equal(chartCacheSize(), 8)
  const hitOne = await buildChartPayload(runs[0].root, runs[0].key)
  assert.equal(hitOne, results[0], 'run-1 should still be cached after the LRU refresh')
  const missTwo = await buildChartPayload(runs[1].root, runs[1].key)
  assert.notEqual(missTwo, results[1], 'run-2 should have been evicted as least recently used')
})

/* ------------------------------------------------------------------------- */
/* HOST-15: target/actual weights joined on the date union                    */
/* ------------------------------------------------------------------------- */

test('actual and target weights are joined on the sorted date union with zeros for gaps', async (t) => {
  const run = await writeRun(t, 'weights-join', {
    'run_card.json': cardOf(),
    'artifacts/ohlcv_TEST.SH.csv': dailyOhlcv,
    'artifacts/equity.csv': simpleEquity,
    'artifacts/target_positions.csv': [
      'timestamp,TEST.SH',
      '2024-01-04,0.4',
      '2024-01-02,1.0',
      '2024-01-03,0.7',
    ].join('\n'),
    'artifacts/positions.csv': [
      'timestamp,TEST.SH',
      '2024-01-04,0.35',
      '2024-01-02,0.9',
    ].join('\n'),
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.weights.dates, ['2024-01-02', '2024-01-03', '2024-01-04'])
  assert.deepEqual(payload.weights.target['TEST.SH'], [1, 0.7, 0.4])
  // 2024-01-03 exists only in the target table: the actual side is filled with 0.
  assert.deepEqual(payload.weights.actual['TEST.SH'], [0.9, 0, 0.35])
  assert.ok(payload.quality.notes.some((note) => note.includes('日期不一致') && note.includes('并集')))
})

test('a missing actual symbol column yields zero weights for that symbol', async (t) => {
  const run = await writeRun(t, 'weights-column', {
    'run_card.json': cardOf(),
    'artifacts/ohlcv_TEST.SH.csv': dailyOhlcv,
    'artifacts/equity.csv': simpleEquity,
    'artifacts/target_positions.csv': 'timestamp,TEST.SH\n2024-01-02,1.0\n2024-01-03,0.5\n',
    'artifacts/positions.csv': 'timestamp\n2024-01-02\n2024-01-03\n',
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.weights.target['TEST.SH'], [1, 0.5])
  assert.deepEqual(payload.weights.actual['TEST.SH'], [0, 0])
})

/* ------------------------------------------------------------------------- */
/* Multi-symbol + real drawdown episode                                       */
/* ------------------------------------------------------------------------- */

test('a multi-symbol run keeps code order, aligns weights and feeds real drawdown episodes', async (t) => {
  const dates = [
    '2024-01-01',
    '2024-01-02',
    '2024-01-03',
    '2024-01-04',
    '2024-01-05',
    '2024-01-08',
    '2024-01-09',
    '2024-01-10',
    '2024-01-11',
    '2024-01-12',
  ]
  const equityValues = [100, 110, 120, 108, 90, 96, 105, 121, 130, 125]
  const makeBars = (offset) => dates.map((date, index) => [date, 10 + offset, 11 + offset, 9 + offset, 10 + offset + index * 0.1, 1000])
  const run = await writeRun(t, 'multi-symbol', {
    'run_card.json': cardOf(['AAA.SH', 'BBB.SH']),
    'artifacts/ohlcv_AAA.SH.csv': ohlcvCsv(makeBars(0)),
    'artifacts/ohlcv_BBB.SH.csv': ohlcvCsv(makeBars(100)),
    'artifacts/equity.csv': equityCsv(dates.map((date, index) => [date, '0', equityValues[index], '0', '100', '0'])),
    'artifacts/target_positions.csv': ['timestamp,AAA.SH,BBB.SH', ...dates.map((date) => `${date},0.6,0.4`)].join('\n'),
    'artifacts/positions.csv': ['timestamp,AAA.SH,BBB.SH', ...dates.map((date) => `${date},0.59,0.41`)].join('\n'),
    'artifacts/trades.csv': [
      'timestamp,code,side,price,qty,reason,pnl,holding_bars,return_pct,event',
      '2024-01-02,AAA.SH,buy,10,100,signal,0,0,0,entry',
      '2024-01-05,BBB.SH,sell,110,100,signal,5,3,5,exit',
    ].join('\n'),
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.symbols.map((entry) => entry.code), ['AAA.SH', 'BBB.SH'])
  assert.equal(payload.run.title, 'AAA.SH · BBB.SH')
  assert.equal(payload.symbols[0].bars.length, dates.length)
  assert.equal(payload.symbols[1].bars[0][4], 110)
  assert.deepEqual(payload.weights.dates, dates)
  assert.deepEqual(payload.weights.target['AAA.SH'].slice(0, 3), [0.6, 0.6, 0.6])
  assert.deepEqual(payload.weights.actual['BBB.SH'].slice(0, 3), [0.41, 0.41, 0.41])
  assert.deepEqual(payload.trades.map((trade) => trade.code), ['AAA.SH', 'BBB.SH'])

  // The equity series has a real drawdown episode: peak 2024-01-03 → trough
  // 2024-01-05 → recovery 2024-01-10, matching the direct diagnosis helper.
  const episodes = computeTopDrawdowns(payload.equity.dates, payload.equity.equity, 6)
  const deepest = episodes[0]
  assert.equal(deepest.peakTime, '2024-01-03')
  assert.equal(deepest.troughTime, '2024-01-05')
  assert.equal(deepest.recoveryTime, '2024-01-10')
  assert.equal(deepest.peakToTroughDays, 2)
  assert.equal(deepest.troughToRecoveryDays, 5)
  assert.ok(Math.abs(deepest.depth - (90 / 120 - 1)) < 1e-12)
  const zones = drawdownZones(episodes, payload.equity.dates.at(-1))
  assert.equal(zones[0].startTime, '2024-01-03')
  assert.equal(zones[0].endTime, '2024-01-10')
})
