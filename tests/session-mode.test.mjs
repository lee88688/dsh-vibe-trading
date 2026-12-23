import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  MODE_RECORD_TYPE,
  appendModeRecord,
  effectiveModeFromEvents,
  lastModeRecordFromEvents,
  legacyModeFromEvents,
  modeRecordOf,
} from '../dist/lib/session-mode.js'

const record = (enabled) => ({ type: MODE_RECORD_TYPE, ignorable: true, data: { v: 1, enabled } })
const command = (word) => ({ type: 'command/run', data: { name: 'vibe-trading', args: ` ${word}` } })
const turn = { type: 'turn/start', data: { turn: 1 } }

test('the mode record type follows the plugin-record grammar', () => {
  assert.match(MODE_RECORD_TYPE, /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/)
})

test('modeRecordOf accepts only the dedicated ignorable v1 record', () => {
  assert.equal(modeRecordOf(record(true)), 'on')
  assert.equal(modeRecordOf(record(false)), 'off')
  for (const bad of [
    undefined,
    {},
    { type: MODE_RECORD_TYPE, ignorable: true, data: { v: 2, enabled: true } },
    { type: MODE_RECORD_TYPE, ignorable: true, data: { v: 1, enabled: 'true' } },
    { type: MODE_RECORD_TYPE, ignorable: true, data: null },
    { type: MODE_RECORD_TYPE, ignorable: true, data: [] },
    { type: MODE_RECORD_TYPE, data: { v: 1, enabled: true } },
    { type: 'plugin:another-plugin/mode', ignorable: true, data: { v: 1, enabled: true } },
    { type: 'team/mode', ignorable: true, data: { enabled: true } },
  ]) {
    assert.equal(modeRecordOf(bad), null)
  }
})

test('the last valid mode record wins and invalid records are skipped', () => {
  assert.equal(lastModeRecordFromEvents([]), null)
  assert.equal(lastModeRecordFromEvents(undefined), null)
  assert.equal(lastModeRecordFromEvents([record(true), record(false), record(true)]), 'on')
  assert.equal(
    lastModeRecordFromEvents([
      record(true),
      { type: MODE_RECORD_TYPE, ignorable: true, data: { v: 1, enabled: 'no' } },
      command('off'),
    ]),
    'on',
  )
})

test('legacy command intent keeps on/off before the first turn and ignores a refused off after it', () => {
  assert.equal(legacyModeFromEvents([]), null)
  assert.equal(legacyModeFromEvents([command('status')]), null)
  assert.equal(legacyModeFromEvents([command('on')]), 'on')
  assert.equal(legacyModeFromEvents([command('on'), command('off')]), 'off')
  assert.equal(legacyModeFromEvents([command('off'), turn, command('on')]), 'on')
  assert.equal(legacyModeFromEvents([command('on'), turn, command('off')]), 'on')
})

test('the dedicated record overrides legacy commands once one exists', () => {
  assert.equal(effectiveModeFromEvents([command('on'), record(false), command('on')]), 'off')
  assert.equal(effectiveModeFromEvents([command('off'), record(true), turn, command('off')]), 'on')
  // No record: old sessions still restore from their command history.
  assert.equal(effectiveModeFromEvents([command('on'), turn]), 'on')
  assert.equal(effectiveModeFromEvents([command('on'), command('off')]), 'off')
  assert.equal(effectiveModeFromEvents([command('status')]), null)
})

test('appendModeRecord writes the dedicated record through an injected bridge', async () => {
  const calls = []
  const session = { id: 's1' }
  const ok = await appendModeRecord(session, true, undefined, async () => (s, type, data) => {
    calls.push([s, type, data])
    return 7
  })
  assert.equal(ok, true)
  assert.deepEqual(calls, [[session, MODE_RECORD_TYPE, { v: 1, enabled: true }]])

  const offCalls = []
  assert.equal(
    await appendModeRecord(session, false, undefined, async () => (s, type, data) => {
      offCalls.push([s, type, data])
      return 8
    }),
    true,
  )
  assert.deepEqual(offCalls, [[session, MODE_RECORD_TYPE, { v: 1, enabled: false }]])
})

test('appendModeRecord awaits an async append', async () => {
  let settled = false
  const ok = await appendModeRecord({}, true, undefined, async () => async () => {
    await Promise.resolve()
    settled = true
    return 1
  })
  assert.equal(ok, true)
  assert.equal(settled, true)
})

test('appendModeRecord reports unavailable or failing bridges without throwing', async () => {
  assert.equal(await appendModeRecord(null, true), false)
  assert.equal(await appendModeRecord({}, true, undefined, async () => null), false)

  const unavailable = []
  assert.equal(
    await appendModeRecord({}, true, (line) => unavailable.push(line), async () => {
      throw new Error('load failed')
    }),
    false,
  )
  assert.match(unavailable.join('\n'), /mode record bridge unavailable: load failed/)

  const rejected = []
  assert.equal(
    await appendModeRecord({}, true, (line) => rejected.push(line), async () => () => {
      throw new Error('append failed')
    }),
    false,
  )
  assert.match(rejected.join('\n'), /mode record append failed: append failed/)
})
