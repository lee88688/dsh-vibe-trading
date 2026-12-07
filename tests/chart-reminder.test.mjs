import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { chartSpecHint } from '../dist/lib/chart/reminder.js'

const fixture = fileURLToPath(new URL('./fixtures/chart-run/', import.meta.url))

async function makeRun(t, spec) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dvt-chart-hint-'))
  const dir = path.join(root, 'run')
  await fsp.cp(fixture, dir, { recursive: true })
  if (spec !== undefined) {
    await fsp.writeFile(path.join(dir, 'chart_spec.json'), typeof spec === 'string' ? spec : JSON.stringify(spec))
  }
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  return dir
}

test('reminds after a backtest whose strategy uses indicators but has no sidecar', async (t) => {
  const dir = await makeRun(t)
  const hint = await chartSpecHint(dir)
  assert.match(hint, /chart_spec\.json/)
  assert.match(hint, /vibe-trading-chart/)
})

test('does not remind when the sidecar is present and valid', async (t) => {
  const dir = await makeRun(t, { schema: 1, indicators: [{ kind: 'ma', window: 20 }] })
  assert.equal(await chartSpecHint(dir), null)
})

test('reminds when the sidecar exists but cannot be used', async (t) => {
  const dir = await makeRun(t, '{bad json')
  const hint = await chartSpecHint(dir)
  assert.match(hint, /无法使用/)
  assert.match(hint, /修复/)
})

test('reminds when the sidecar is usable but has skipped entries', async (t) => {
  const dir = await makeRun(t, { schema: 1, indicators: [{ kind: 'bogus' }] })
  const hint = await chartSpecHint(dir)
  assert.match(hint, /有警告/)
})

test('does not remind for a strategy without indicators', async (t) => {
  const dir = await makeRun(t)
  await fsp.writeFile(
    path.join(dir, 'code/signal_engine.py'),
    'class SignalEngine:\n    def generate(self, data_map):\n        return {}\n',
  )
  assert.equal(await chartSpecHint(dir), null)
})

test('is silent for missing inputs and missing strategy files', async (t) => {
  const dir = await makeRun(t)
  await fsp.rm(path.join(dir, 'code/signal_engine.py'))
  assert.equal(await chartSpecHint(dir), null)
  assert.equal(await chartSpecHint(undefined), null)
  assert.equal(await chartSpecHint(''), null)
})
