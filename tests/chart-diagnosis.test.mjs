import { test } from 'node:test'
import assert from 'node:assert/strict'

import { computeTopDrawdowns, drawdownZones } from '../dist/lib/chart/diagnosis.js'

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

test('detects an episode from the running peak through trough and recovery', () => {
  const equity = [100, 110, 120, 108, 90, 96, 105, 121, 130, 125]
  const episodes = computeTopDrawdowns(dates, equity, 5)
  assert.equal(episodes.length, 2)
  const deepest = episodes[0]
  assert.deepEqual(
    { peak: deepest.peakTime, trough: deepest.troughTime, recovery: deepest.recoveryTime },
    { peak: '2024-01-03', trough: '2024-01-05', recovery: '2024-01-10' },
  )
  assert.ok(Math.abs(deepest.depth - (90 / 120 - 1)) < 1e-12)
  assert.equal(deepest.peakToTroughDays, 2)
  assert.equal(deepest.troughToRecoveryDays, 5)
})

test('an episode still underwater at the end keeps a null recovery', () => {
  const episodes = computeTopDrawdowns(dates.slice(0, 5), [100, 105, 103, 99, 101], 3)
  assert.equal(episodes.length, 1)
  assert.equal(episodes[0].peakTime, '2024-01-02')
  assert.equal(episodes[0].troughTime, '2024-01-04')
  assert.equal(episodes[0].recoveryTime, null)
  assert.equal(episodes[0].troughToRecoveryDays, null)
})

test('episodes are sorted by depth and capped', () => {
  const equity = [100, 90, 100, 80, 100, 95, 100]
  const episodes = computeTopDrawdowns(dates.slice(0, equity.length), equity, 1)
  assert.equal(episodes.length, 1)
  assert.ok(Math.abs(episodes[0].depth - (80 / 100 - 1)) < 1e-12)
})

test('flat or short series produce no episodes', () => {
  assert.deepEqual(computeTopDrawdowns([], [], 5), [])
  assert.deepEqual(computeTopDrawdowns(dates.slice(0, 2), [100, 100], 5), [])
})

test('zones extend unrecovered episodes to the last bar and keep ranks', () => {
  const episodes = computeTopDrawdowns(dates.slice(0, 5), [100, 105, 103, 99, 101], 3)
  const zones = drawdownZones(episodes, '2024-01-05')
  assert.deepEqual(zones[0], {
    startTime: '2024-01-02',
    endTime: '2024-01-05',
    rank: 1,
    depth: episodes[0].depth,
  })
})

test('null/NaN equity points are skipped without corrupting the peak', () => {
  const episodes = computeTopDrawdowns(dates.slice(0, 4), [100, null, 90, 100], 2)
  assert.equal(episodes.length, 1)
  assert.equal(episodes[0].peakTime, '2024-01-01')
  assert.equal(episodes[0].troughTime, '2024-01-03')
  assert.equal(episodes[0].recoveryTime, '2024-01-04')
})
