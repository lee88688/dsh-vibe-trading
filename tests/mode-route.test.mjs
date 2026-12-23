import { test } from 'node:test'
import assert from 'node:assert/strict'

import { MODE_ROUTE_PATH, createModeHandler, registerModeRoute } from '../dist/lib/mode-route.js'

const post = (body) =>
  new Request(`http://localhost${MODE_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

test('the handler enables and disables the addressed live session', async () => {
  const agent = { id: 'session-1' }
  const calls = []
  const handler = createModeHandler({
    getAgent: (id) => (id === 'session-1' ? agent : undefined),
    setMode: async (target, enabled) => {
      calls.push([target, enabled])
      return { ok: true, enabled }
    },
  })
  const enabled = await handler(post({ sessionId: 'session-1', enabled: true }))
  assert.equal(enabled.status, 200)
  assert.match(enabled.headers.get('content-type') ?? '', /application\/json/)
  assert.equal(enabled.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await enabled.json(), { ok: true, enabled: true })
  const disabled = await handler(post({ sessionId: ' session-1 ', enabled: false }))
  assert.equal(disabled.status, 200)
  assert.deepEqual(await disabled.json(), { ok: true, enabled: false })
  assert.deepEqual(calls, [[agent, true], [agent, false]])
})

test('the handler rejects wrong methods, malformed bodies and unknown sessions', async () => {
  let calls = 0
  const handler = createModeHandler({
    getAgent: () => undefined,
    setMode: async () => {
      calls += 1
      return { ok: true, enabled: true }
    },
  })
  const get = await handler(new Request(`http://localhost${MODE_ROUTE_PATH}`))
  assert.equal(get.status, 405)
  assert.equal((await get.json()).error.code, 'method-not-allowed')

  for (const body of ['{oops', 'null', '[]', {}, { sessionId: 's1' }, { sessionId: 's1', enabled: 'true' }, { sessionId: 3, enabled: true }]) {
    const response = await handler(post(body))
    assert.equal(response.status, 400, `body ${JSON.stringify(body)}`)
    assert.equal((await response.json()).error.code, 'invalid-request')
  }

  const missing = await handler(post({ sessionId: 'missing', enabled: true }))
  assert.equal(missing.status, 404)
  assert.deepEqual(await missing.json(), {
    ok: false,
    error: { code: 'session-not-found', message: '会话未加载或不存在' },
  })
  assert.equal(calls, 0, 'no mode operation for a session that is not loaded')
})

test('a refused or failed switch returns its reason without flipping the switch', async () => {
  const handler = createModeHandler({
    getAgent: () => ({ id: 's1' }),
    setMode: async () => ({
      ok: false,
      enabled: true,
      code: 'session-started',
      message: '本会话已经开始对话，不能关闭 Vibe Trading',
    }),
  })
  const response = await handler(post({ sessionId: 's1', enabled: false }))
  assert.equal(response.status, 409)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'session-started')
  assert.match(body.error.message, /不能关闭/)
})

test('unexpected lookup or switch failures answer 500 without leaking details', async () => {
  const logged = []
  const lookup = createModeHandler({
    getAgent: () => {
      throw new Error('lookup boom at C:/secret/path')
    },
    setMode: async () => ({ ok: true, enabled: true }),
    log: (line) => logged.push(line),
  })
  const failedLookup = await lookup(post({ sessionId: 's1', enabled: true }))
  assert.equal(failedLookup.status, 500)
  const lookupBody = await failedLookup.json()
  assert.equal(lookupBody.error.code, 'internal')
  assert.ok(!lookupBody.error.message.includes('secret'))
  assert.match(logged.join('\n'), /lookup boom/)

  const switched = createModeHandler({
    getAgent: () => ({ id: 's1' }),
    setMode: async () => {
      throw new Error('switch boom at C:/secret/path')
    },
    log: (line) => logged.push(line),
  })
  const failedSwitch = await switched(post({ sessionId: 's1', enabled: true }))
  assert.equal(failedSwitch.status, 500)
  const switchBody = await failedSwitch.json()
  assert.equal(switchBody.error.code, 'internal')
  assert.ok(!switchBody.error.message.includes('secret'))
  assert.match(logged.join('\n'), /switch boom/)
})

test('registerModeRoute registers the exact POST route in the connection fetch registry', () => {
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
  const options = {
    getAgent: () => ({ id: 's1' }),
    setMode: async () => ({ ok: true, enabled: true }),
  }
  assert.equal(registerModeRoute(ctx, options), true)
  assert.deepEqual(seenDeps, [['connection']])
  assert.equal(routes.length, 1)
  assert.equal(routes[0].path, MODE_ROUTE_PATH)
  assert.equal(routes[0].path, '/api/vibe-trading.mode')
  assert.deepEqual(routes[0].methods, ['POST'])
  assert.equal(routes[0].requestBody, 'buffered')
  assert.equal(typeof routes[0].fetch, 'function')
  assert.equal(cleanups.length, 1)
  assert.equal(typeof cleanups[0], 'function')
})

test('registerModeRoute does nothing when the connection fetch registry is absent', () => {
  let called = false
  const ctx = {
    inject(deps, callback) {
      called = true
      callback({ effect() {} })
    },
  }
  assert.equal(registerModeRoute(ctx, { getAgent: () => undefined, setMode: async () => ({ ok: true }) }), false)
  assert.equal(called, true)
})

test('registerModeRoute reports a deferred inject callback as pending, then logs the real outcome', () => {
  const routes = []
  const logged = []
  let callback = null
  const ctx = {
    inject(deps, cb) {
      callback = cb
      return { disposed: false }
    },
  }
  assert.equal(
    registerModeRoute(ctx, {
      getAgent: () => undefined,
      setMode: async () => ({ ok: true }),
      log: (line) => logged.push(line),
    }),
    true,
  )
  assert.equal(typeof callback, 'function')
  assert.equal(routes.length, 0)
  assert.ok(!logged.some((line) => line.includes('unavailable')))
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
})
