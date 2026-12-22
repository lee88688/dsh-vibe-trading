import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createChartHandler, registerChartRoute } from '../dist/lib/chart/route.js'
import { CHART_ROUTE_PATH } from '../dist/lib/chart/types.js'

const fixture = fileURLToPath(new URL('./fixtures/chart-run/', import.meta.url))

async function makeRuns(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dvt-route-'))
  const runs = path.join(root, 'runs')
  const dir = path.join(runs, 'fixture-run')
  await fsp.mkdir(runs, { recursive: true })
  await fsp.cp(fixture, dir, { recursive: true })
  const strategy = await fsp.readFile(path.join(dir, 'code/signal_engine.py'), 'utf8')
  const cardPath = path.join(dir, 'run_card.json')
  const card = JSON.parse(await fsp.readFile(cardPath, 'utf8'))
  card.run_dir = dir
  card.reproducibility.strategy_hash = createHash('sha256').update(strategy, 'utf8').digest('hex')
  await fsp.writeFile(cardPath, JSON.stringify(card, null, 2))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  return runs
}

const request = (query) => new Request(`http://localhost${CHART_ROUTE_PATH}?${query}`)

test('the handler serves JSON for a complete run', async (t) => {
  const runs = await makeRuns(t)
  const handler = createChartHandler(runs)
  const response = await handler(request('run=fixture-run'))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const payload = await response.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.run.title, 'TEST.SH')
})

test('the handler maps bad keys, missing runs and missing params to HTTP statuses', async (t) => {
  const runs = await makeRuns(t)
  const handler = createChartHandler(runs)

  const bad = await handler(request('run=..%2Fescape'))
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).error.code, 'invalid-run')

  const absent = await handler(request('run=missing'))
  assert.equal(absent.status, 404)
  assert.equal((await absent.json()).error.code, 'run-not-found')

  const noParam = await handler(request(''))
  assert.equal(noParam.status, 400)
  assert.equal((await noParam.json()).error.code, 'invalid-run')
})

test('registerChartRoute registers the exact /api route in the connection fetch registry', () => {
  const routes = []
  const cleanups = []
  const child = {
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return async () => {}
        },
      },
    },
    effect(factory) {
      const cleanup = factory()
      cleanups.push(cleanup)
    },
  }
  const seenDeps = []
  const ctx = {
    inject(deps, callback) {
      seenDeps.push(deps)
      return callback(child)
    },
  }

  assert.equal(registerChartRoute(ctx, { runsRoot: '/tmp/runs' }), true)
  assert.deepEqual(seenDeps, [['connection']])
  assert.equal(routes.length, 1)
  assert.equal(routes[0].path, CHART_ROUTE_PATH)
  assert.deepEqual(routes[0].methods, ['GET'])
  assert.equal(routes[0].requestBody, 'buffered')
  assert.equal(typeof routes[0].fetch, 'function')
  assert.equal(cleanups.length, 1)
  assert.equal(typeof cleanups[0], 'function')
})

test('registerChartRoute does nothing when the connection fetch registry is absent', () => {
  let called = false
  const ctx = {
    inject(deps, callback) {
      called = true
      callback({ effect() {} })
    },
  }
  assert.equal(registerChartRoute(ctx, { runsRoot: '/tmp/runs' }), false)
  assert.equal(called, true)
})

test('the handler maps corrupt artifacts to JSON errors and keeps bad keys/missing runs distinct', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dvt-route-err-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  const runs = path.join(root, 'runs')
  const dir = path.join(runs, 'bad-card')
  await fsp.mkdir(path.join(dir, 'artifacts'), { recursive: true })
  await fsp.writeFile(path.join(dir, 'run_card.json'), '{oops')
  await fsp.writeFile(path.join(dir, 'artifacts/equity.csv'), 'timestamp,equity\n2024-01-02,1\n')
  await fsp.writeFile(path.join(dir, 'artifacts/ohlcv_TEST.SH.csv'), 'trade_date,open,high,low,close,volume\n2024-01-02,1,2,3,4,5\n')

  const handler = createChartHandler(runs)
  const corrupt = await handler(request('run=bad-card'))
  assert.equal(corrupt.status, 200)
  const corruptBody = await corrupt.json()
  assert.equal(corruptBody.ok, false)
  assert.equal(corruptBody.error.code, 'run-card-invalid')
  assert.ok(!corruptBody.error.message.includes(root))

  // A whitespace-only key is "missing param", not a 404 or a filesystem probe.
  const blank = await handler(request('run=%20%20'))
  assert.equal(blank.status, 400)
  assert.equal((await blank.json()).error.code, 'invalid-run')
})

test('unexpected handler failures answer 500 with a path-free message and log the error', async () => {
  const logged = []
  // A non-string runs root makes path.resolve throw before any artifact read.
  const handler = createChartHandler(undefined, { log: (line) => logged.push(line) })
  const response = await handler(request('run=fixture-run'))
  assert.equal(response.status, 500)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'internal')
  assert.equal(body.error.message, '读取回测数据时发生内部错误')
  assert.ok(logged.length === 1)
  assert.ok(logged[0].includes('fixture-run'))
})

test('registerChartRoute reports a deferred inject callback as pending, then logs the real outcome', () => {
  const routes = []
  const logged = []
  let callback = null
  const ctx = {
    inject(deps, cb) {
      callback = cb
      return { disposed: false }
    },
  }
  // The connection service may mount after apply(): returning true means
  // "requested", not "the callback already ran".
  assert.equal(registerChartRoute(ctx, { runsRoot: '/tmp/runs', log: (line) => logged.push(line) }), true)
  assert.equal(typeof callback, 'function')
  assert.equal(routes.length, 0)
  assert.ok(!logged.some((line) => line.includes('unavailable')), 'must not claim unavailable while pending')

  callback({
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return async () => {}
        },
      },
    },
    effect(factory) {
      factory()
    },
  })
  assert.equal(routes.length, 1)
  assert.ok(logged.some((line) => line.includes('registered')))
  assert.ok(!logged.some((line) => line.includes('unavailable')))
})

test('registerChartRoute catches registration failures and reports a deferred missing registry', () => {
  const logged = []
  const throwingCtx = {
    inject(deps, cb) {
      cb({
        connection: {
          fetch: {
            register() {
              throw new Error('boom')
            },
          },
        },
        effect(factory) {
          factory()
        },
      })
    },
  }
  assert.equal(registerChartRoute(throwingCtx, { runsRoot: '/tmp/runs', log: (line) => logged.push(line) }), false)
  assert.ok(logged.some((line) => line.includes('registration failed') && line.includes('boom')))

  // Deferred inject + no connection.fetch: the callback logs the skip later.
  const deferredLog = []
  let callback = null
  const deferredCtx = {
    inject(deps, cb) {
      callback = cb
    },
  }
  assert.equal(registerChartRoute(deferredCtx, { runsRoot: '/tmp/runs', log: (line) => deferredLog.push(line) }), true)
  assert.doesNotThrow(() => callback({ effect() {} }))
  assert.ok(deferredLog.some((line) => line.includes('registry unavailable')))
})

test('registerChartRoute runs the effect cleanup to dispose the route', () => {
  const cleanups = []
  let disposed = false
  const ctx = {
    inject(deps, cb) {
      cb({
        connection: {
          fetch: {
            register() {
              return async () => {
                disposed = true
              }
            },
          },
        },
        effect(factory) {
          cleanups.push(factory())
        },
      })
    },
  }
  assert.equal(registerChartRoute(ctx, { runsRoot: '/tmp/runs' }), true)
  assert.equal(cleanups.length, 1)
  cleanups[0]()
  assert.equal(disposed, true)
})

test('registerChartRoute without a connection inject entry skips with a log line', () => {
  const logged = []
  assert.equal(registerChartRoute({}, { runsRoot: '/tmp/runs', log: (line) => logged.push(line) }), false)
  assert.ok(logged.some((line) => line.includes('skipped')))
})
