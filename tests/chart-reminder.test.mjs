import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { chartSpecHint } from '../dist/lib/chart/reminder.js'
import { appendChartSpecHint } from '../dist/lib/chart/reminder.js'
import { createGatewayTools } from '../dist/lib/gateway.js'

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

test('cap warnings (annotations above 40) also surface in the reminder', async (t) => {
  const annotations = Array.from({ length: 42 }, () => ({
    type: 'line',
    symbol: 'TEST.SH',
    mode: 'horizontal',
    price: 10.4,
  }))
  const dir = await makeRun(t, { schema: 1, indicators: [{ kind: 'ma', window: 20 }], annotations })
  const hint = await chartSpecHint(dir)
  assert.match(hint, /有警告/)
  assert.match(hint, /annotations 超过 40 条/)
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

test('appendChartSpecHint only touches successful backtest results', async (t) => {
  const dir = await makeRun(t)
  const text = await appendChartSpecHint('backtest', { run_dir: dir }, { isError: false }, 'RESULT')
  assert.ok(text.startsWith('RESULT\n\n[chart] '))
  assert.match(text, /chart_spec\.json/)

  assert.equal(await appendChartSpecHint('backtest', { run_dir: dir }, { isError: true }, 'ERR'), 'ERR')
  assert.equal(await appendChartSpecHint('read_file', { run_dir: dir }, { isError: false }, 'T'), 'T')
  assert.equal(await appendChartSpecHint('backtest', {}, { isError: false }, 'T'), 'T')
})

function fakeGatewayWorker(callResult) {
  return {
    async request(method, params = {}) {
      if (method === 'tools/list') {
        return { tools: [{ name: 'backtest', description: 'run', inputSchema: { type: 'object', properties: {} } }] }
      }
      if (method === 'tools/call') return callResult(params)
      return {}
    },
  }
}

test('vt_call("backtest", ...) gets the same chart hint (and footer order) as the direct tool', async (t) => {
  const dir = await makeRun(t)
  const worker = fakeGatewayWorker(() => ({
    text: JSON.stringify({ status: 'ok', run_dir: dir, summary: { codes: ['TEST.SH'] } }),
    isError: false,
  }))
  const tools = createGatewayTools({
    worker,
    toolsets: { staticCore: ['backtest'], groups: {} },
    agentId: 'agent-1',
    session: { loaded: new Set() },
    cfg: {},
    env: { VIBE_TRADING_HOME: path.join(os.tmpdir(), 'dvt-gw-chart') },
    grounding: {
      enabled: true,
      async beforeCall() {
        return { allowed: true }
      },
      async afterResult() {},
    },
  })
  const vtCall = tools.find((tool) => tool.name === 'vt_call')
  const text = await vtCall.execute({ name: 'backtest', arguments: { run_dir: dir } }, {})
  const hintIndex = text.indexOf('[chart]')
  const footerIndex = text.indexOf('[tool_call_id: ')
  assert.ok(hintIndex > 0, 'expected the chart hint in the vt_call result')
  assert.ok(footerIndex > hintIndex, 'chart hint must precede the call-id footer')
  assert.match(text.slice(0, hintIndex), /"run_dir"/)
})

test('vt_call("backtest") does not append the chart hint for an error result', async (t) => {
  const dir = await makeRun(t)
  const worker = fakeGatewayWorker(() => ({ text: 'boom', isError: true }))
  const tools = createGatewayTools({
    worker,
    toolsets: { staticCore: ['backtest'], groups: {} },
    agentId: 'agent-1',
    session: { loaded: new Set() },
    cfg: {},
    env: { VIBE_TRADING_HOME: path.join(os.tmpdir(), 'dvt-gw-chart') },
  })
  const vtCall = tools.find((tool) => tool.name === 'vt_call')
  const text = await vtCall.execute({ name: 'backtest', arguments: { run_dir: dir } }, {})
  assert.equal(text, 'boom')
})
