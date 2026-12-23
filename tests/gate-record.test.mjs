import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  gateRecordOf,
  appendGateRecord,
  resolveAppendPluginRecord,
  realHostEntry,
  GATE_RECORD_TYPE,
} from '../dist/lib/gate-record.js'

const record = (data) => ({ type: GATE_RECORD_TYPE, ignorable: true, data })

test('the record type follows the plugin-record grammar', () => {
  assert.match(GATE_RECORD_TYPE, /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/)
})

test('gateRecordOf reads a bounded panel and drops unknown fields', () => {
  const panel = gateRecordOf(
    record({
      v: 1,
      unverified: 2,
      details: [
        { value: ' 0.62 ', context: '建议买入价 0.62 元', reason: 'no_evidence', extra: 'x' },
        { value: '37%', context: 'a\nb', reason: '' },
        null,
      ],
      passed: 2,
      passedValues: ['0.666', '', '0.646'],
      suppressed: 3,
      suppressedRules: [{ rule: 'versions', count: 2 }, { rule: 'urls' }],
      stray: 'ignored',
    }),
  )
  assert.deepEqual(panel, {
    v: 1,
    unverified: 2,
    details: [
      { value: '0.62', context: '建议买入价 0.62 元', reason: 'no_evidence' },
      { value: '37%', context: 'a b', reason: 'unverified' },
    ],
    passed: 2,
    passedValues: ['0.666', '0.646'],
    suppressed: 3,
    suppressedRules: [{ rule: 'versions', count: 2 }, { rule: 'urls', count: 0 }],
  })
})

test('gateRecordOf is total: foreign events answer null', () => {
  assert.equal(gateRecordOf(undefined), null)
  assert.equal(gateRecordOf({}), null)
  assert.equal(gateRecordOf({ type: 'turn/start', data: {} }), null)
  assert.equal(gateRecordOf({ type: GATE_RECORD_TYPE, data: { unverified: 1 } }), null)
  assert.equal(gateRecordOf(record({ unverified: 'many' })), null)
  assert.equal(gateRecordOf(record(null)), null)
})

test('appendGateRecord degrades without the host bridge', async () => {
  let calls = 0
  const fakeSession = {
    append() {
      calls += 1
    },
  }
  const ok = await appendGateRecord(fakeSession, { v: 1, unverified: 1 })
  // The checkout has neither the host's @deepseek-ai/dsh-session-store nor the
  // older @deepseek-ai/dsh-session module for the test process, so the bridge
  // must report failure instead of throwing or writing a plain event.
  assert.equal(ok, false)
  assert.equal(calls, 0)
})

test('appendGateRecord answers false without a session', async () => {
  assert.equal(await appendGateRecord(null, { v: 1, unverified: 1 }), false)
})

/**
 * The production loader is anchored to `process.argv[1]` (the host entry), so
 * the probe order and degradation are tested through the exported resolver seam.
 */
function fakeHostLoader({ modules = {}, resolveErrors = [], importErrors = [] } = {}) {
  const calls = []
  return {
    calls,
    resolve(specifier) {
      calls.push(`resolve:${specifier}`)
      if (resolveErrors.includes(specifier)) throw new Error('cannot resolve')
      return `/fake/node_modules/${specifier}/lib/index.js`
    },
    async importModule(url) {
      calls.push(`import:${url}`)
      const specifier = Object.keys(modules).find((key) => url.includes(key))
      if (!specifier || importErrors.includes(specifier)) throw new Error('import failed')
      return modules[specifier]
    },
  }
}

const STORE = '@deepseek-ai/dsh-session-store'
const LEGACY = '@deepseek-ai/dsh-session'
const appendA = () => 1
const appendB = () => 2

test('resolveAppendPluginRecord prefers the store package on 0.3.0 hosts', async () => {
  const loader = fakeHostLoader({
    modules: {
      [STORE]: { appendPluginRecord: appendA },
      [LEGACY]: { appendPluginRecord: appendB },
    },
  })
  assert.equal(await resolveAppendPluginRecord(loader), appendA)
  assert.equal(loader.calls.length, 2)
  assert.match(loader.calls[0], /^resolve:@deepseek-ai\/dsh-session-store$/)
})

test('resolveAppendPluginRecord falls back when the store package is unresolvable', async () => {
  const loader = fakeHostLoader({
    modules: { [LEGACY]: { appendPluginRecord: appendB } },
    resolveErrors: [STORE],
  })
  assert.equal(await resolveAppendPluginRecord(loader), appendB)
  assert.equal(loader.calls.filter((call) => call.startsWith('import:')).length, 1)
})

test('resolveAppendPluginRecord falls back when the store package fails to import', async () => {
  const loader = fakeHostLoader({
    modules: { [STORE]: { appendPluginRecord: appendA }, [LEGACY]: { appendPluginRecord: appendB } },
    importErrors: [STORE],
  })
  assert.equal(await resolveAppendPluginRecord(loader), appendB)
})

test('resolveAppendPluginRecord falls back when the store package has no export', async () => {
  const loader = fakeHostLoader({
    modules: { [STORE]: {}, [LEGACY]: { appendPluginRecord: appendB } },
  })
  assert.equal(await resolveAppendPluginRecord(loader), appendB)
})

test('resolveAppendPluginRecord logs why the bridge is unavailable', async () => {
  const lines = []
  const loader = fakeHostLoader({ resolveErrors: [STORE, LEGACY] })
  assert.equal(await resolveAppendPluginRecord(loader, (line) => lines.push(line)), null)
  assert.equal(loader.calls.length, 2, 'both probes stop at resolve')
  assert.equal(lines.length, 1)
  assert.match(lines[0], /not resolvable/)
  assert.match(lines[0], /dsh-session-store/)
  assert.match(lines[0], /dsh-session not resolvable/)
})

test('resolveAppendPluginRecord logs a fallback that succeeded after a failure', async () => {
  const lines = []
  const loader = fakeHostLoader({
    modules: { [LEGACY]: { appendPluginRecord: appendB } },
    resolveErrors: [STORE],
  })
  assert.equal(await resolveAppendPluginRecord(loader, (line) => lines.push(line)), appendB)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /using @deepseek-ai\/dsh-session after/)
  assert.match(lines[0], /dsh-session-store not resolvable/)
})

test('resolveAppendPluginRecord treats a throwing export getter as a failed probe', async () => {
  const hostile = {}
  Object.defineProperty(hostile, 'appendPluginRecord', {
    get() {
      throw new Error('getter boom')
    },
  })
  const loader = fakeHostLoader({ modules: { [STORE]: hostile, [LEGACY]: { appendPluginRecord: appendB } } })
  assert.equal(await resolveAppendPluginRecord(loader), appendB)
})

test('resolveAppendPluginRecord stays silent when the first probe works', async () => {
  const lines = []
  const loader = fakeHostLoader({ modules: { [STORE]: { appendPluginRecord: appendA } } })
  assert.equal(await resolveAppendPluginRecord(loader, (line) => lines.push(line)), appendA)
  assert.equal(lines.length, 0)
})

test('realHostEntry resolves a symlinked host entry to its real path', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'vt-host-entry-'))
  try {
    const realDir = path.join(dir, 'real')
    mkdirSync(realDir)
    writeFileSync(path.join(realDir, 'entry.js'), '')
    const linkDir = path.join(dir, 'link')
    let linked = true
    try {
      symlinkSync(realDir, linkDir, 'junction')
    } catch {
      try {
        symlinkSync(realDir, linkDir, 'dir')
      } catch {
        linked = false
      }
    }
    if (!linked) return
    assert.equal(
      realHostEntry(path.join(linkDir, 'entry.js')),
      realpathSync(path.join(realDir, 'entry.js')),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('realHostEntry keeps an unresolvable anchor unchanged', () => {
  assert.equal(realHostEntry('relative/entry.js'), 'relative/entry.js')
})

test('appendGateRecord writes the panel through an injected bridge', async () => {
  const calls = []
  const session = { id: 's1' }
  const panel = { v: 1, unverified: 1 }
  const ok = await appendGateRecord(session, panel, undefined, async () => (s, type, data) => {
    calls.push([s, type, data])
    return 7
  })
  assert.equal(ok, true)
  assert.deepEqual(calls, [[session, GATE_RECORD_TYPE, panel]])
})

test('appendGateRecord degrades when the bridge lookup rejects', async () => {
  const lines = []
  const ok = await appendGateRecord(
    {},
    { v: 1, unverified: 1 },
    (line) => lines.push(line),
    async () => {
      throw new Error('load failed')
    },
  )
  assert.equal(ok, false)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /bridge unavailable: load failed/)
})

test('appendGateRecord degrades when the append throws', async () => {
  const lines = []
  const ok = await appendGateRecord(
    {},
    { v: 1, unverified: 1 },
    (line) => lines.push(line),
    async () => () => {
      throw new Error('append failed')
    },
  )
  assert.equal(ok, false)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /append failed: append failed/)
})

test('appendGateRecord awaits an async append and surfaces its rejection', async () => {
  let settled = false
  const ok = await appendGateRecord({}, { v: 1, unverified: 1 }, undefined, async () => async () => {
    await Promise.resolve()
    settled = true
    return 1
  })
  assert.equal(ok, true)
  assert.equal(settled, true)

  const lines = []
  const rejected = await appendGateRecord(
    {},
    { v: 1, unverified: 1 },
    (line) => lines.push(line),
    async () => async () => {
      throw new Error('async append failed')
    },
  )
  assert.equal(rejected, false)
  assert.match(lines[0], /append failed: async append failed/)
})

test('appendGateRecord degrades when the host entry is not a usable path', () => {
  const moduleUrl = new URL('../dist/lib/gate-record.js', import.meta.url).href
  const script = `
    process.argv[1] = 'relative/entry.js'
    const { appendGateRecord } = await import(${JSON.stringify(moduleUrl)})
    const lines = []
    const ok = await appendGateRecord({}, { v: 1, unverified: 1 }, (line) => lines.push(line))
    console.log(JSON.stringify({ ok, lines }))
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    cwd: process.cwd(),
  })
  assert.equal(result.status, 0, result.stderr)
  const parsed = JSON.parse(result.stdout.trim().split(/\r?\n/).pop())
  assert.equal(parsed.ok, false)
  assert.match(parsed.lines.join('\n'), /plugin record bridge unavailable/)
})
