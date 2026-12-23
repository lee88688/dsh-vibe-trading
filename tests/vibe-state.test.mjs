import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

import {
  registerVibeProjection,
  vibeProjectionDefinition,
  disclosureTurnCount,
  VIBE_PROJECTION_KEY,
} from '../dist/lib/vibe-state.js'

const definition = () => vibeProjectionDefinition()
const command = (word) => ({ type: 'command/run', data: { name: 'vibe-trading', args: word } })
const modeRecord = (enabled) => ({
  type: 'plugin:dsh-vibe-trading/mode',
  ignorable: true,
  data: { v: 1, enabled },
})
const turnStart = (turn) => ({ type: 'turn/start', data: { turn } })
const userText = (text) => ({
  type: 'user/message',
  data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
})

test('the projection key is stable', () => {
  assert.equal(VIBE_PROJECTION_KEY, 'vibeTrading')
})

test('activation folds on and off command intents', () => {
  const unit = definition()
  let state = unit.init()
  assert.deepEqual(unit.wire.view(state), { requested: null, started: false, gate: {}, backtests: {} })
  state = unit.apply(state, command('on'))
  assert.equal(state.requested, 'on')
  state = unit.apply(state, command('off'))
  assert.equal(state.requested, 'off')
})

test('the dedicated mode record is the state source and the last one wins', () => {
  const unit = definition()
  let state = unit.apply(unit.init(), modeRecord(true))
  assert.equal(unit.wire.view(state).requested, 'on')
  state = unit.apply(state, modeRecord(false))
  assert.equal(unit.wire.view(state).requested, 'off')
  state = unit.apply(state, modeRecord(true))
  assert.equal(unit.wire.view(state).requested, 'on')
})

test('once a mode record exists legacy command records cannot change the state', () => {
  const unit = definition()
  let state = unit.apply(unit.init(), command('on'))
  state = unit.apply(state, modeRecord(false))
  state = unit.apply(state, command('on'))
  state = unit.apply(state, turnStart(1))
  state = unit.apply(state, command('off'))
  assert.equal(unit.wire.view(state).requested, 'off')

  let other = unit.apply(unit.init(), command('off'))
  other = unit.apply(other, modeRecord(true))
  other = unit.apply(other, turnStart(1))
  other = unit.apply(other, command('off'))
  assert.equal(unit.wire.view(other).requested, 'on')
})

test('malformed or foreign mode records never flip the state', () => {
  const unit = definition()
  let state = unit.apply(unit.init(), command('on'))
  for (const bad of [
    { type: 'plugin:dsh-vibe-trading/mode', ignorable: true, data: { v: 2, enabled: false } },
    { type: 'plugin:dsh-vibe-trading/mode', ignorable: true, data: { v: 1, enabled: 'false' } },
    { type: 'plugin:dsh-vibe-trading/mode', data: { v: 1, enabled: false } },
    { type: 'plugin:another-plugin/mode', ignorable: true, data: { v: 1, enabled: false } },
  ]) {
    state = unit.apply(state, bad)
    assert.equal(unit.wire.view(state).requested, 'on')
  }
})

test('the view marks a session as started from its first turn and keeps it started', () => {
  const unit = definition()
  let state = unit.apply(unit.init(), modeRecord(true))
  assert.equal(unit.wire.view(state).started, false)
  state = unit.apply(state, turnStart(1))
  assert.equal(unit.wire.view(state).started, true)
  state = unit.apply(state, turnEnd(1))
  assert.equal(unit.wire.view(state).started, true)
})

test('a post-turn off is the refused one, so the chip keeps the on intent', () => {
  const unit = definition()
  let state = unit.apply(unit.init(), command('on'))
  state = unit.apply(state, turnStart(1))
  state = unit.apply(state, command('off'))
  assert.equal(unit.wire.view(state).requested, 'on')
})

test('a disclosure message records the unverified count for its turn', () => {
  const unit = definition()
  let state = unit.init()
  state = unit.apply(state, turnStart(3))
  state = unit.apply(state, userText('本次回答有 2 处数字没有通过核实。请修正后重新提交。'))
  assert.deepEqual(unit.wire.view(state).gate, { '3': { unverified: 2 } })
})

test('a structured disclosure carries details, passed values and exempted rules', () => {
  const unit = definition()
  const disclosure = [
    '本次回答有 2 处数字没有通过核实。请用一句话向用户说明"部分数字未能核实、需要复核"。',
    '- 未核实 0.62 ｜ 上下文：建议买入价 0.62 元 ｜ 原因：no_evidence',
    '- 未核实 37% ｜ 上下文：(1.053 - 0.666) / 1.053 ｜ 原因：value_mismatch',
    '- 已核实 2 项：0.666、0.646',
    '- 自动豁免 3 项（versions 2、urls 1）',
  ].join('\n')
  let state = unit.apply(unit.init(), turnStart(7))
  state = unit.apply(state, userText(disclosure))
  const gate = unit.wire.view(state).gate['7']
  assert.equal(gate.unverified, 2)
  assert.deepEqual(gate.details, [
    { value: '0.62', context: '建议买入价 0.62 元', reason: 'no_evidence' },
    { value: '37%', context: '(1.053 - 0.666) / 1.053', reason: 'value_mismatch' },
  ])
  assert.equal(gate.passed, 2)
  assert.deepEqual(gate.passedValues, ['0.666', '0.646'])
  assert.equal(gate.suppressed, 3)
  assert.deepEqual(gate.suppressedRules, [
    { rule: 'versions', count: 2 },
    { rule: 'urls', count: 1 },
  ])
})

test('an ignorable gate record supplies panel data without any disclosure text', () => {
  const unit = definition()
  const record = {
    type: 'plugin:dsh-vibe-trading/gate',
    ignorable: true,
    data: {
      v: 1,
      unverified: 2,
      details: [
        { value: '42.42%', context: '测试组合的收益率为 42.42%', reason: 'numeric_claim_unavailable' },
        { value: '7.77%', context: '最大回撤为 7.77%。', reason: 'numeric_claim_unavailable' },
      ],
      passed: 2,
      passedValues: ['182.40', '28.5'],
      suppressed: 2,
      suppressedRules: [{ rule: 'versions', count: 1 }, { rule: 'dates', count: 1 }],
    },
  }
  let state = unit.apply(unit.init(), turnStart(1))
  state = unit.apply(state, record)
  // A short disclosure that follows the record must not erase the details.
  state = unit.apply(state, userText('本次回答有 2 处数字没有通过核实。请修正后重新提交。'))
  const gate = unit.wire.view(state).gate['1']
  assert.equal(gate.unverified, 2)
  assert.deepEqual(gate.details, record.data.details)
  assert.equal(gate.passed, 2)
  assert.deepEqual(gate.passedValues, ['182.40', '28.5'])
  assert.equal(gate.suppressed, 2)
  assert.deepEqual(gate.suppressedRules, record.data.suppressedRules)
})

test('a gate record without details still records the count', () => {
  const unit = definition()
  const record = { type: 'plugin:dsh-vibe-trading/gate', ignorable: true, data: { v: 1, unverified: 3 } }
  let state = unit.apply(unit.init(), turnStart(4))
  state = unit.apply(state, record)
  assert.deepEqual(unit.wire.view(state).gate['4'], { unverified: 3 })
})

test('foreign or malformed records are ignored', () => {
  const unit = definition()
  let state = unit.apply(unit.init(), turnStart(5))
  const before = state
  state = unit.apply(state, { type: 'plugin:other/gate', ignorable: true, data: { unverified: 9 } })
  state = unit.apply(state, { type: 'plugin:dsh-vibe-trading/gate', ignorable: false, data: { unverified: 9 } })
  state = unit.apply(state, { type: 'plugin:dsh-vibe-trading/gate', ignorable: true, data: { unverified: -1 } })
  assert.equal(state, before)
})

test('a correction steer without a disclosure does not flag the turn', () => {
  const unit = definition()
  let state = unit.init()
  state = unit.apply(state, turnStart(1))
  state = unit.apply(state, userText('[GROUNDING GATE] The previous draft was rejected. Fix figure 999.99.'))
  assert.deepEqual(unit.wire.view(state).gate, {})
})

test('compaction checkpoints quoting the disclosure do not paint a gate panel', () => {
  const unit = definition()
  const checkpoint = {
    type: 'user/message',
    data: {
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
      content: [{ type: 'text', text: 'Earlier context quoted: 本次回答有 2 处数字没有通过核实。请修正。' }],
    },
  }
  let state = unit.apply(unit.init(), turnStart(13))
  state = unit.apply(state, checkpoint)
  assert.deepEqual(unit.wire.view(state).gate, {})
})

test('a user message that only quotes the disclosure is not a gate steer', () => {
  const unit = definition()
  let state = unit.apply(unit.init(), turnStart(3))
  state = unit.apply(state, userText('我刚才看到一条提示：本次回答有 2 处数字没有通过核实。'))
  assert.deepEqual(unit.wire.view(state).gate, {})
})

test('repeated disclosures for one turn keep the higher count', () => {
  const unit = definition()
  let state = unit.init()
  state = unit.apply(state, turnStart(2))
  state = unit.apply(state, userText('本次回答有 1 处数字没有通过核实。'))
  state = unit.apply(state, userText('本次回答有 4 处数字没有通过核实。'))
  state = unit.apply(state, userText('本次回答有 2 处数字没有通过核实。'))
  assert.deepEqual(unit.wire.view(state).gate, { '2': { unverified: 4 } })
})

test('ignored events keep the same state reference', () => {
  const unit = definition()
  const state = unit.apply(unit.init(), turnStart(1))
  assert.equal(unit.apply(state, { type: 'assistant/message', data: {} }), state)
  assert.equal(unit.apply(state, command('status')), state)
})

test('the gate map is culled to the most recent 20 turns', () => {
  const unit = definition()
  let state = unit.init()
  for (let turn = 1; turn <= 25; turn += 1) {
    state = unit.apply(state, turnStart(turn))
    state = unit.apply(state, userText(`本次回答有 ${turn} 处数字没有通过核实。`))
  }
  const turns = Object.keys(unit.wire.view(state).gate).map(Number).sort((a, b) => a - b)
  assert.equal(turns.length, 20)
  assert.equal(turns[0], 6)
  assert.equal(turns.at(-1), 25)
})

test('disclosureTurnCount tolerates both disclosure wordings', () => {
  assert.equal(disclosureTurnCount('本次回答有 7 处数字没有通过核实。'), 7)
  assert.equal(disclosureTurnCount('注意：上一版回答中的部分数字没有通过核实。请用一句话说明。'), 1)
  assert.equal(disclosureTurnCount('普通消息'), null)
})

test('backtest calls fold into per-turn refs and settle on the tool result', () => {
  const runsRoot = path.join(process.cwd(), 'runs')
  const unit = vibeProjectionDefinition({ runsRoot })
  const call = (callId, runDir) => ({
    type: 'tool/call',
    data: {
      turn: 3,
      step: 1,
      callId,
      name: 'backtest',
      arguments: JSON.stringify({ run_dir: runDir }),
    },
  })
  const result = (callId, text) => ({
    type: 'tool/result',
    data: {
      turn: 3,
      step: 1,
      message: {
        toolCallId: callId,
        isError: false,
        content: [{ type: 'text', text }],
      },
    },
  })

  let state = unit.apply(unit.init(), turnStart(3))
  state = unit.apply(state, call('call-1', path.join(runsRoot, 'alpha')))
  assert.deepEqual(
    unit.wire.view(state).backtests['3'].map((ref) => [ref.run, ref.status]),
    [['alpha', 'called']],
  )
  state = unit.apply(
    state,
    result(
      'call-1',
      JSON.stringify({
        status: 'ok',
        run_dir: path.join(runsRoot, 'alpha'),
        summary: { codes: ['AAA.SH', 'BBB.SH'], metrics: { total_return: 0.2, max_drawdown: -0.1 } },
      }),
    ),
  )
  const ref = unit.wire.view(state).backtests['3'][0]
  assert.equal(ref.status, 'ok')
  assert.deepEqual(ref.codes, ['AAA.SH', 'BBB.SH'])
  assert.equal(ref.title, 'AAA.SH · BBB.SH')
  assert.equal(ref.metrics.totalReturn, 0.2)
  assert.equal(ref.metrics.maxDrawdown, -0.1)
  assert.deepEqual(state.calls, {})
})

test('a failed backtest result marks the ref as error; foreign tools are ignored', () => {
  const unit = definition()
  let state = unit.apply(unit.init(), turnStart(2))
  state = unit.apply(state, {
    type: 'tool/call',
    data: { turn: 2, step: 1, callId: 'c2', name: 'backtest', arguments: '{"run_dir":"beta"}' },
  })
  const before = state
  state = unit.apply(state, {
    type: 'tool/call',
    data: { turn: 2, step: 1, callId: 'c3', name: 'read_run_artifact', arguments: '{}' },
  })
  assert.equal(state, before)
  state = unit.apply(state, {
    type: 'tool/result',
    data: {
      turn: 2,
      step: 1,
      message: { toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'boom' }] },
    },
  })
  assert.equal(unit.wire.view(state).backtests['2'][0].status, 'error')
})

test('the tool-result text may carry a gate footer around the JSON summary', () => {
  const unit = definition()
  let state = unit.apply(unit.init(), turnStart(4))
  state = unit.apply(state, {
    type: 'tool/call',
    data: { turn: 4, step: 1, callId: 'c4', name: 'backtest', arguments: '{"run_dir":"gamma"}' },
  })
  const text = [
    '回测完成。',
    JSON.stringify({ status: 'ok', summary: { codes: ['CCC.SH'], metrics: { total_return: 0.1 } } }),
    '[tool_call_id: call-c4]',
  ].join('\n')
  state = unit.apply(state, {
    type: 'tool/result',
    data: { turn: 4, step: 1, message: { toolCallId: 'c4', isError: false, content: [{ type: 'text', text }] } },
  })
  const ref = unit.wire.view(state).backtests['4'][0]
  assert.equal(ref.status, 'ok')
  assert.deepEqual(ref.codes, ['CCC.SH'])
  assert.equal(ref.metrics.totalReturn, 0.1)
})

test('pruned turns drop their backtest refs and pending calls', () => {
  const unit = definition()
  let state = unit.init()
  for (let turn = 1; turn <= 25; turn += 1) {
    state = unit.apply(state, turnStart(turn))
    state = unit.apply(state, {
      type: 'tool/call',
      data: { turn, step: 1, callId: `call-${turn}`, name: 'backtest', arguments: JSON.stringify({ run_dir: `run-${turn}` }) },
    })
  }
  // The cull runs at the next turn boundary; this extra turn also exercises a
  // turn that carries no gate data of its own.
  state = unit.apply(state, turnStart(26))
  const turns = Object.keys(unit.wire.view(state).backtests).map(Number).sort((a, b) => a - b)
  assert.equal(turns.length, 20)
  assert.equal(turns[0], 6)
  assert.equal(turns.at(-1), 25)
  assert.equal(Object.keys(state.calls).length, 20)
})

const callEvent = (turn, callId, args, name = 'backtest') => ({
  type: 'tool/call',
  data: {
    turn,
    step: 1,
    callId,
    name,
    arguments: typeof args === 'string' ? args : JSON.stringify(args),
  },
})
const resultEvent = (turn, callId, text, isError = false) => ({
  type: 'tool/result',
  data: {
    turn,
    step: 1,
    message: { toolCallId: callId, isError, content: [{ type: 'text', text }] },
  },
})
const turnEnd = (turn) => ({ type: 'turn/end', data: { turn, reason: { kind: 'success' } } })

test('nested run keys are preserved from the call phase (no basename truncation from the result)', () => {
  const base = path.join(os.tmpdir(), 'dvt-vibe-nested')
  const runsRoot = path.join(base, 'runs')
  const nested = path.join(runsRoot, 'session-1', 'alpha')
  const unit = vibeProjectionDefinition({ runsRoot, cwd: base })
  let state = unit.apply(unit.init(), turnStart(3))
  state = unit.apply(state, callEvent(3, 'call-nested', { run_dir: nested }))
  assert.deepEqual(
    unit.wire.view(state).backtests['3'].map((ref) => [ref.run, ref.status]),
    [['session-1/alpha', 'called']],
  )
  // The result repeats the absolute path; it must not re-derive/overwrite the key.
  state = unit.apply(
    state,
    resultEvent(
      3,
      'call-nested',
      JSON.stringify({ status: 'ok', run_dir: nested, summary: { codes: ['AAA.SH'] } }),
    ),
  )
  const ref = unit.wire.view(state).backtests['3'][0]
  assert.equal(ref.run, 'session-1/alpha')
  assert.equal(ref.status, 'ok')
  assert.equal(ref.title, 'AAA.SH')
  assert.deepEqual(state.calls, {})
})

test('a result run_dir never overrides a call-phase key that already resolved', () => {
  const base = path.join(os.tmpdir(), 'dvt-vibe-authoritative')
  const runsRoot = path.join(base, 'runs')
  const unit = vibeProjectionDefinition({ runsRoot, cwd: base })
  let state = unit.apply(unit.init(), turnStart(4))
  state = unit.apply(state, callEvent(4, 'c4', { run_dir: path.join(runsRoot, 'session-1', 'alpha') }))
  state = unit.apply(
    state,
    resultEvent(4, 'c4', JSON.stringify({ status: 'ok', run_dir: path.join(runsRoot, 'other', 'beta') })),
  )
  assert.equal(unit.wire.view(state).backtests['4'][0].run, 'session-1/alpha')
})

test('run_key resolution follows cwd, ~ expansion and containment rules', () => {
  const base = path.join(os.tmpdir(), 'dvt-vibe-keys')
  const runsRoot = path.join(base, 'runs')

  // Relative run_dir resolves against the worker cwd; outside the root is dropped.
  const viaCwd = vibeProjectionDefinition({ runsRoot, cwd: base })
  let state = viaCwd.apply(viaCwd.init(), turnStart(1))
  state = viaCwd.apply(state, callEvent(1, 'c1', { run_dir: 'runs/session-1/alpha' }))
  assert.equal(viaCwd.wire.view(state).backtests['1'][0].run, 'session-1/alpha')
  state = viaCwd.apply(state, resultEvent(1, 'c1', JSON.stringify({ status: 'ok' })))
  assert.deepEqual(state.calls, {})

  state = viaCwd.apply(state, callEvent(1, 'c2', { run_dir: 'elsewhere/alpha' }))
  state = viaCwd.apply(state, resultEvent(1, 'c2', JSON.stringify({ status: 'ok', run_dir: 'elsewhere/alpha' })))
  assert.deepEqual(
    viaCwd.wire.view(state).backtests['1'].map((ref) => ref.run),
    ['session-1/alpha'],
    'a run outside the runs root produces no card (no basename fallback)',
  )
  assert.deepEqual(state.calls, {})

  // Absolute path outside the runs root also produces no card.
  state = viaCwd.apply(state, callEvent(1, 'c3', { run_dir: path.join(os.tmpdir(), 'outside', 'alpha') }))
  state = viaCwd.apply(
    state,
    resultEvent(1, 'c3', JSON.stringify({ status: 'ok', run_dir: path.join(os.tmpdir(), 'outside', 'alpha') })),
  )
  assert.equal(viaCwd.wire.view(state).backtests['1'].length, 1)
  assert.deepEqual(state.calls, {})

  // A call whose run_dir is supplied but outside the root leaves state untouched.
  const beforeOutside = state
  assert.equal(viaCwd.apply(state, callEvent(1, 'c5', { run_dir: 'elsewhere/alpha' })), beforeOutside)

  // `~` is expanded before resolution.
  const homeRuns = path.join(os.homedir(), 'dvt-vibe-home', 'runs')
  const tilde = vibeProjectionDefinition({ runsRoot: homeRuns })
  let tildeState = tilde.apply(tilde.init(), turnStart(2))
  tildeState = tilde.apply(tildeState, callEvent(2, 'c4', { run_dir: '~/dvt-vibe-home/runs/alpha' }))
  assert.equal(tilde.wire.view(tildeState).backtests['2'][0].run, 'alpha')
})

test('vt_call("backtest", ...) folds into a card and settles from the result', () => {
  const base = path.join(os.tmpdir(), 'dvt-vibe-vtcall')
  const runsRoot = path.join(base, 'runs')
  const runDir = path.join(runsRoot, 'session-2', 'alpha')
  const unit = vibeProjectionDefinition({ runsRoot, cwd: base })
  let state = unit.apply(unit.init(), turnStart(6))

  // Outer arguments are a JSON string; the inner args object holds run_dir.
  state = unit.apply(
    state,
    callEvent(6, 'call-v1', JSON.stringify({ name: 'backtest', arguments: { run_dir: runDir } }), 'vt_call'),
  )
  assert.deepEqual(
    unit.wire.view(state).backtests['6'].map((ref) => [ref.run, ref.status]),
    [['session-2/alpha', 'called']],
  )
  assert.deepEqual(state.calls, { 'call-v1': { turn: 6, run: 'session-2/alpha' } })

  state = unit.apply(
    state,
    resultEvent(
      6,
      'call-v1',
      JSON.stringify({
        status: 'ok',
        run_dir: runDir,
        summary: { codes: ['AAA.SH'], metrics: { total_return: 0.3, sharpe: 1.2 } },
      }) + '\n\n[tool_call_id: call-v1]',
    ),
  )
  const ref = unit.wire.view(state).backtests['6'][0]
  assert.equal(ref.status, 'ok')
  assert.equal(ref.title, 'AAA.SH')
  assert.equal(ref.metrics.totalReturn, 0.3)
  assert.equal(ref.metrics.sharpe, 1.2)
  assert.deepEqual(state.calls, {})

  // vt_call for a different tool is ignored.
  const before = state
  state = unit.apply(state, callEvent(6, 'call-v2', { name: 'read_file', arguments: { path: 'x' } }, 'vt_call'))
  assert.equal(state, before)
})

test('vt_call accepts object arguments and treats gateway error texts as errors', () => {
  const base = path.join(os.tmpdir(), 'dvt-vibe-vtcall2')
  const runsRoot = path.join(base, 'runs')
  const unit = vibeProjectionDefinition({ runsRoot, cwd: base })
  let state = unit.apply(unit.init(), turnStart(7))
  // Outer arguments as a ready object; inner arguments as a JSON string.
  state = unit.apply(
    state,
    {
      type: 'tool/call',
      data: {
        turn: 7,
        step: 1,
        callId: 'call-v3',
        name: 'vt_call',
        arguments: { name: 'backtest', arguments: JSON.stringify({ run_dir: 'runs/beta' }) },
      },
    },
  )
  assert.equal(unit.wire.view(state).backtests['7'][0].run, 'beta')
  // Gateway failures come back as plain text with isError=false.
  state = unit.apply(state, resultEvent(7, 'call-v3', '调用 backtest 失败：boom', false))
  assert.equal(unit.wire.view(state).backtests['7'][0].status, 'error')

  state = unit.apply(state, callEvent(7, 'call-v4', { name: 'backtest', arguments: { run_dir: 'runs/gamma' } }, 'vt_call'))
  state = unit.apply(state, resultEvent(7, 'call-v4', '工具 backtest 尚未加载；先调用 vt_load_tools', false))
  assert.equal(unit.wire.view(state).backtests['7'][1].status, 'error')
})

test('a call without run_dir can still get its card from the result (contained)', () => {
  const base = path.join(os.tmpdir(), 'dvt-vibe-fallback')
  const runsRoot = path.join(base, 'runs')
  const unit = vibeProjectionDefinition({ runsRoot, cwd: base })
  let state = unit.apply(unit.init(), turnStart(8))
  state = unit.apply(state, callEvent(8, 'c8', {}))
  assert.deepEqual(unit.wire.view(state).backtests, {})
  assert.deepEqual(state.calls, { c8: { turn: 8, run: '' } })
  state = unit.apply(
    state,
    resultEvent(8, 'c8', JSON.stringify({ status: 'ok', run_dir: path.join(runsRoot, 'session-3', 'alpha') })),
  )
  const refs = unit.wire.view(state).backtests['8']
  assert.equal(refs.length, 1)
  assert.equal(refs[0].run, 'session-3/alpha')
  assert.equal(refs[0].status, 'ok')
  assert.deepEqual(state.calls, {})
})

test('turn/end marks still-pending backtest refs as error and clears their pending calls', () => {
  const unit = definition()
  let state = unit.init()
  state = unit.apply(state, turnStart(3))
  state = unit.apply(state, callEvent(3, 'pending-3', { run_dir: 'alpha' }))
  state = unit.apply(state, turnStart(4))
  state = unit.apply(state, callEvent(4, 'pending-4', { run_dir: 'beta' }))
  state = unit.apply(state, resultEvent(4, 'pending-4', JSON.stringify({ status: 'ok' })))
  state = unit.apply(state, callEvent(4, 'settled-4', { run_dir: 'gamma' }))
  state = unit.apply(state, resultEvent(4, 'settled-4', JSON.stringify({ status: 'ok', summary: { codes: ['GGG.SH'] } })))
  assert.equal(unit.wire.view(state).backtests['3'][0].status, 'called')
  assert.equal(unit.wire.view(state).backtests['4'][1].status, 'ok')
  assert.equal(Object.keys(state.calls).length, 1)

  // Ending turn 3 settles only turn 3's pending ref/call.
  state = unit.apply(state, turnEnd(3))
  assert.equal(unit.wire.view(state).backtests['3'][0].status, 'error')
  assert.equal(unit.wire.view(state).backtests['4'][1].status, 'ok')
  assert.deepEqual(state.calls, {})
  assert.equal(state.currentTurn, 4)

  // Ending turn 4 with nothing pending is a no-op.
  const before = state
  state = unit.apply(state, turnEnd(4))
  assert.equal(state, before)

  // Ending an unrelated turn is also a no-op.
  assert.equal(unit.apply(state, turnEnd(99)), state)
})

test('a refused off after a turn ended still keeps the on intent', () => {
  const unit = definition()
  let state = unit.apply(unit.init(), command('on'))
  state = unit.apply(state, turnStart(1))
  state = unit.apply(state, turnEnd(1))
  state = unit.apply(state, command('off'))
  assert.equal(unit.wire.view(state).requested, 'on')
  // Before the first turn, off is the pre-conversation opt-out.
  const fresh = unit.apply(unit.apply(unit.init(), command('on')), command('off'))
  assert.equal(unit.wire.view(fresh).requested, 'off')
})

test('registerVibeProjection passes runsRoot/cwd and tolerates missing or failing services', async () => {
  const base = path.join(os.tmpdir(), 'dvt-vibe-register')
  const runsRoot = path.join(base, 'runs')
  let definitionSeen = null
  const handle = { ok: true }
  const ctx = {
    get(name) {
      if (name !== 'sessionProjections') return undefined
      return {
        async register(definition) {
          definitionSeen = definition
          return handle
        },
      }
    },
  }
  assert.equal(await registerVibeProjection(ctx, { runsRoot, cwd: base }), handle)
  assert.ok(definitionSeen !== null)
  assert.equal(definitionSeen.key, VIBE_PROJECTION_KEY)
  assert.equal(definitionSeen.stateVersion, 7)
  // The registered definition resolves a relative run_dir against the cwd.
  let state = definitionSeen.apply(definitionSeen.init(), turnStart(1))
  state = definitionSeen.apply(state, callEvent(1, 'c1', { run_dir: 'runs/session-1/alpha' }))
  assert.equal(definitionSeen.wire.view(state).backtests['1'][0].run, 'session-1/alpha')

  // No service / failing registration both answer null (never break activation).
  assert.equal(await registerVibeProjection({ get: () => undefined }), null)
  assert.equal(
    await registerVibeProjection({
      get: () => ({
        register() {
          throw new Error('nope')
        },
      }),
    }),
    null,
  )
})
