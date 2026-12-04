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
