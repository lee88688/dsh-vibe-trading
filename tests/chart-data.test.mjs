import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildChartPayload, resolveRunsRoot } from '../dist/lib/chart/build.js'

const fixture = fileURLToPath(new URL('./fixtures/chart-run/', import.meta.url))

/**
 * Copy the fixture into a temporary runs root and patch the two fields that
 * depend on the absolute location (run_dir and the strategy hash).
 */
async function makeRun(t, { omit = [], patch = () => {} } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dvt-chart-'))
  const runs = path.join(root, 'runs')
  const dir = path.join(runs, 'fixture-run')
  await fsp.mkdir(runs, { recursive: true })
  await fsp.cp(fixture, dir, { recursive: true })
  for (const relative of omit) {
    await fsp.rm(path.join(dir, relative), { recursive: true, force: true })
  }
  const strategyPath = path.join(dir, 'code/signal_engine.py')
  let strategy = null
  try {
    strategy = await fsp.readFile(strategyPath, 'utf8')
  } catch {
    strategy = null
  }
  const cardPath = path.join(dir, 'run_card.json')
  let card = null
  try {
    card = JSON.parse(await fsp.readFile(cardPath, 'utf8'))
  } catch {
    card = null
  }
  if (card !== null) {
    card.run_dir = dir
    if (strategy !== null) {
      card.reproducibility.strategy_hash = createHash('sha256').update(strategy, 'utf8').digest('hex')
    }
    patch(card)
    await fsp.writeFile(cardPath, JSON.stringify(card, null, 2))
  }
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  return { root: runs, key: 'fixture-run', dir }
}

test('normalizes a complete run into the chart payload', async (t) => {
  const run = await makeRun(t)
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.equal(payload.schema, 1)
  assert.equal(payload.run.title, 'TEST.SH')
  assert.equal(payload.run.status, 'success')
  assert.equal(payload.run.initialCash, 1_000_000)
  assert.equal(payload.run.generatedAt, '2024-01-05T00:00:00Z')
  assert.deepEqual(payload.run.warnings, ['fixture warning'])

  assert.equal(payload.equity.dates.length, 3)
  assert.deepEqual(payload.equity.equity, [1_000_000, 1_010_000, 1_030_200])
  assert.deepEqual(payload.equity.drawdown, [0, -0.02, 0])

  // Bars keep the warm-up row (4) while the portfolio series starts on the
  // evaluation date (3): the client aligns by date, never by row index.
  assert.equal(payload.symbols.length, 1)
  assert.equal(payload.symbols[0].code, 'TEST.SH')
  assert.equal(payload.symbols[0].bars.length, 4)
  assert.deepEqual(payload.symbols[0].bars[0], ['2024-01-01', 10, 10.5, 9.8, 10.2, 1000])

  assert.equal(payload.trades.length, 2)
  assert.equal(payload.trades[0].side, 'buy')
  assert.equal(payload.trades[1].pnl, 30)
  assert.deepEqual(payload.weights.target['TEST.SH'], [1, 1, 1])
  assert.deepEqual(payload.weights.actual['TEST.SH'], [0.999, 0.999, 0.999])
  assert.equal(payload.rebalances.length, 1)
  assert.equal(payload.rebalances[0].turnover, 0.5)
  assert.deepEqual(payload.rebalances[0].entries, [{ code: 'TEST.SH', weight: 1 }])
  assert.deepEqual(payload.rebalances[0].topMoves, [{ code: 'TEST.SH', from: 0, to: 1, delta: 1 }])

  assert.equal(payload.metrics.total_return, 0.0302)
  assert.equal(payload.metrics.trade_count, 1)
  assert.equal(payload.metrics.max_drawdown, -0.02)
  assert.equal(payload.structured.by_symbol['TEST.SH'].count, 1)
  assert.equal(payload.risk.drawdown.max_drawdown, -0.02)

  assert.equal(payload.spec.mode, 'inferred')
  assert.deepEqual(
    payload.spec.indicators.map((indicator) => indicator.id),
    ['momentum:2'],
  )
  assert.equal(payload.quality.status, 'ok')
  assert.deepEqual(payload.quality.missing, [])
})

test('invalid keys and unknown runs answer structured errors', async (t) => {
  const run = await makeRun(t)
  const invalid = await buildChartPayload(run.root, '../escape')
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'invalid-run')

  const missing = await buildChartPayload(run.root, 'nope')
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'run-not-found')
})

test('a run without equity.csv reports the missing artifact', async (t) => {
  const run = await makeRun(t, { omit: ['artifacts/equity.csv'] })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'equity-missing')
  assert.match(payload.error.message, /equity\.csv/)
})

test('a run without run_card.json is rejected with a visible reason', async (t) => {
  const run = await makeRun(t, { omit: ['run_card.json'] })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'run-card-missing')
})

test('artifact absence and a stale run_dir mark the payload partial', async (t) => {
  const run = await makeRun(t, {
    omit: ['artifacts/risk_xray.json'],
    patch: (card) => {
      card.run_dir = path.join('C:', 'elsewhere', 'another-run')
    },
  })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.equal(payload.quality.status, 'partial')
  assert.ok(payload.quality.missing.includes('risk_xray.json'))
  assert.ok(payload.quality.notes.some((note) => note.includes('run_dir')))
})

test('a missing strategy file keeps the default spec and reports the gap', async (t) => {
  const run = await makeRun(t, { omit: ['code/signal_engine.py'] })
  const payload = await buildChartPayload(run.root, run.key)
  assert.equal(payload.ok, true)
  assert.equal(payload.spec.mode, 'default')
  assert.ok(payload.quality.missing.includes('code/signal_engine.py'))
})

test('resolveRunsRoot derives the chart root from the worker runtime home (never allowedRunRoots)', () => {
  const env = { VIBE_TRADING_HOME: path.join(os.tmpdir(), 'dvt-runs-root-env') }
  // Default: <vibeHome>/dsh/work/runs — exactly where the worker writes.
  assert.equal(
    resolveRunsRoot({}, env),
    path.resolve(path.join(env.VIBE_TRADING_HOME, 'dsh', 'work', 'runs')),
  )
  // Install fact `workDir` from config.json wins over the derived default.
  assert.equal(
    resolveRunsRoot({ workDir: 'C:/tmp/vt-work' }, env),
    path.resolve(path.join('C:/tmp/vt-work', 'runs')),
  )
  // Explicit `worker.runtimeHome` wins over `workDir`.
  assert.equal(
    resolveRunsRoot({ workDir: 'C:/tmp/vt-work', worker: { runtimeHome: 'C:/tmp/vt-runtime' } }, env),
    path.resolve(path.join('C:/tmp/vt-runtime', 'runs')),
  )
  // `worker.allowedRunRoots` is a read allow-list, not the chart root: the
  // chart route serves the worker's run tree so both agree on run keys.
  assert.equal(
    resolveRunsRoot({ worker: { allowedRunRoots: 'C:/tmp/runs-a,C:/tmp/runs-b' } }, env),
    path.resolve(path.join(env.VIBE_TRADING_HOME, 'dsh', 'work', 'runs')),
  )
})
