import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  canonicalBarTime,
  canonicalEventTime,
  compareChartTime,
  inferTimeFrame,
  parseChartTime,
  timeFrameFromBars,
} from '../dist/lib/chart/time.js'
import { computeTopDrawdowns, drawdownZones } from '../dist/lib/chart/diagnosis.js'

const epochOf = (year, month, day, hour = 0, minute = 0, second = 0) =>
  Date.UTC(year, month - 1, day, hour, minute, second) / 1000

test('parseChartTime accepts date-only, clock, offset, compact and epoch forms', () => {
  const dateOnly = parseChartTime('2024-01-02')
  assert.deepEqual(dateOnly, {
    epochSeconds: epochOf(2024, 1, 2),
    date: '2024-01-02',
    secondsOfDay: 0,
    hasTime: false,
    hasZone: false,
  })

  const clock = parseChartTime('2024-01-02 09:30')
  assert.equal(clock.epochSeconds, epochOf(2024, 1, 2, 9, 30))
  assert.equal(clock.date, '2024-01-02')
  assert.equal(clock.secondsOfDay, 9 * 3600 + 30 * 60)
  assert.equal(clock.hasTime, true)
  assert.equal(clock.hasZone, false)

  // Fractional seconds are floored; the T separator and seconds are accepted.
  assert.equal(parseChartTime('2024-01-02T09:30:15.999').epochSeconds, epochOf(2024, 1, 2, 9, 30, 15))

  // +08:00 is ahead of UTC: 09:30 local is 01:30 UTC, but the calendar date stays
  // the one written in the value (the trading day).
  const offset = parseChartTime('2024-01-02T09:30:00+08:00')
  assert.equal(offset.epochSeconds, epochOf(2024, 1, 2, 1, 30))
  assert.equal(offset.date, '2024-01-02')
  assert.equal(offset.hasZone, true)
  assert.equal(parseChartTime('2024-01-02T09:30:00-05:00').epochSeconds, epochOf(2024, 1, 2, 14, 30))
  assert.equal(parseChartTime('2024-01-02T09:30:00+0800').epochSeconds, epochOf(2024, 1, 2, 1, 30))
  assert.equal(parseChartTime('2024-01-02T09:30:00Z').epochSeconds, epochOf(2024, 1, 2, 9, 30))

  assert.equal(parseChartTime('20240102').date, '2024-01-02')
  assert.equal(parseChartTime('20240102').hasTime, false)
  assert.equal(parseChartTime(epochOf(2024, 1, 2)).date, '2024-01-02')
  assert.equal(parseChartTime(String(epochOf(2024, 1, 2))).epochSeconds, epochOf(2024, 1, 2))
  assert.equal(parseChartTime(String(epochOf(2024, 1, 2) * 1000)).epochSeconds, epochOf(2024, 1, 2))
})

test('parseChartTime rejects impossible dates and garbage', () => {
  for (const value of [
    '2024-02-30',
    '2024-13-01',
    '2024-01-02 25:00',
    '2024-01-02T09:60:00Z',
    '2024-01-02T09:30:00+25:00',
    'not-a-date',
    '',
    '   ',
    null,
    undefined,
    {},
    true,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    assert.equal(parseChartTime(value), null, `${JSON.stringify(value)} should not parse`)
  }
  // Leap day is valid.
  assert.equal(parseChartTime('2024-02-29').date, '2024-02-29')
  assert.equal(parseChartTime('2023-02-29'), null)
})

test('inferTimeFrame keeps daily runs as date strings and maps events to bar dates', () => {
  const frame = inferTimeFrame([['2024-01-01', '2024-01-02', '2024-01-03']])
  assert.equal(frame.mode, 'daily')
  assert.deepEqual([...frame.barDates].sort(), ['2024-01-01', '2024-01-02', '2024-01-03'])
  assert.equal(canonicalBarTime(frame, '2024-01-02'), '2024-01-02')
  assert.equal(canonicalBarTime(frame, '2024-01-02 00:00:00'), '2024-01-02')
  // A daily bar with a clock time still normalizes to its date.
  assert.equal(canonicalBarTime(frame, '2024-01-02 16:00:00'), '2024-01-02')
  assert.equal(canonicalEventTime(frame, '2024-01-02'), '2024-01-02')
  assert.equal(canonicalEventTime(frame, '2024-01-02 16:00:00'), '2024-01-02')
  assert.equal(canonicalEventTime(frame, '2024-01-05'), null)
  assert.equal(canonicalEventTime(frame, 'garbage'), null)
  // Duplicate rows for the same date stay daily (they are de-duplicated later).
  assert.equal(inferTimeFrame([['2024-01-02', '2024-01-02']]).mode, 'daily')
})

test('inferTimeFrame switches to UTC epoch seconds for intraday bars', () => {
  const times = ['2024-01-02 09:30:00', '2024-01-02 10:30:00', '2024-01-03 09:30:00']
  const frame = inferTimeFrame([times])
  assert.equal(frame.mode, 'intraday')
  const first = epochOf(2024, 1, 2, 9, 30)
  const second = epochOf(2024, 1, 2, 10, 30)
  const third = epochOf(2024, 1, 3, 9, 30)
  assert.equal(canonicalBarTime(frame, times[0]), first)
  assert.equal(canonicalBarTime(frame, times[1]), second)
  assert.equal(canonicalBarTime(frame, times[2]), third)
  // Pure-date events land on the first bar of that trading day.
  assert.equal(canonicalEventTime(frame, '2024-01-02'), first)
  assert.equal(canonicalEventTime(frame, '2024-01-03'), third)
  // An exact bar time matches itself.
  assert.equal(canonicalEventTime(frame, '2024-01-02 10:30:00'), second)
  // A non-midnight time that matches no bar is skipped (not snapped to the open).
  assert.equal(canonicalEventTime(frame, '2024-01-02 11:00:00'), null)
  // Midnight is treated like a date-only value.
  assert.equal(canonicalEventTime(frame, '2024-01-02 00:00:00'), first)
  // Date without a bar is skipped.
  assert.equal(canonicalEventTime(frame, '2024-01-04'), null)
  // A second bar on the same date is enough to make the run intraday.
  assert.equal(inferTimeFrame([['2024-01-02', '2024-01-02 09:30:00']]).mode, 'intraday')
})

test('timezone-offset bars make a run intraday and match events by wall clock or epoch', () => {
  const frame = inferTimeFrame([['2024-01-02T09:30:00+08:00', '2024-01-02T10:30:00+08:00']])
  assert.equal(frame.mode, 'intraday')
  const first = epochOf(2024, 1, 2, 1, 30)
  assert.equal(canonicalBarTime(frame, '2024-01-02T09:30:00+08:00'), first)
  // The same wall clock without an offset still finds the 09:30 bar.
  assert.equal(canonicalEventTime(frame, '2024-01-02T09:30:00'), first)
  // The same instant in UTC matches by epoch.
  assert.equal(canonicalEventTime(frame, '2024-01-02T01:30:00Z'), first)
  // Pure date -> first bar of the day.
  assert.equal(canonicalEventTime(frame, '2024-01-02'), first)
})

test('timeFrameFromBars rebuilds the grid from canonical bars', () => {
  const daily = timeFrameFromBars([
    [['2024-01-01', 1, 1, 1, 1, 1]],
    [['2024-01-02', 1, 1, 1, 1, 1]],
  ])
  assert.equal(daily.mode, 'daily')
  assert.equal(canonicalEventTime(daily, '2024-01-02'), '2024-01-02')

  const t1 = epochOf(2024, 1, 2, 9, 30)
  const t2 = epochOf(2024, 1, 2, 10, 30)
  const intraday = timeFrameFromBars([[[t1, 1, 1, 1, 1, 1], [t2, 1, 1, 1, 1, 1]]])
  assert.equal(intraday.mode, 'intraday')
  assert.equal(canonicalEventTime(intraday, t2), t2)
  assert.equal(canonicalEventTime(intraday, t1 + 600), null)
})

test('compareChartTime orders numbers numerically and strings lexicographically', () => {
  assert.deepEqual([3, 1, 2].sort(compareChartTime), [1, 2, 3])
  assert.deepEqual(['2024-01-03', '2024-01-01', '2024-01-02'].sort(compareChartTime), [
    '2024-01-01',
    '2024-01-02',
    '2024-01-03',
  ])
})

test('diagnosis accepts numeric chart times and computes UTC calendar-day spans', () => {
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
  const equity = [100, 110, 120, 108, 90, 96, 105, 121, 130, 125]
  const stringEpisodes = computeTopDrawdowns(dates, equity, 5)
  const numericDates = dates.map((value) => parseChartTime(value).epochSeconds)
  const numericEpisodes = computeTopDrawdowns(numericDates, equity, 5)
  assert.equal(numericEpisodes.length, stringEpisodes.length)
  const [deepest] = numericEpisodes
  assert.equal(deepest.peakTime, parseChartTime('2024-01-03').epochSeconds)
  assert.equal(deepest.troughTime, parseChartTime('2024-01-05').epochSeconds)
  assert.equal(deepest.recoveryTime, parseChartTime('2024-01-10').epochSeconds)
  assert.equal(deepest.peakToTroughDays, 2)
  assert.equal(deepest.troughToRecoveryDays, 5)

  const zones = drawdownZones(numericEpisodes, parseChartTime('2024-01-12').epochSeconds)
  assert.equal(zones[0].startTime, parseChartTime('2024-01-03').epochSeconds)
  assert.equal(typeof zones[0].endTime, 'number')

  // Intraday epochs: day spans are UTC calendar days, not trading-bar counts.
  const intradayPeak = epochOf(2024, 1, 3, 9, 30)
  const intradayTrough = epochOf(2024, 1, 5, 15, 0)
  const intradayRecovery = epochOf(2024, 1, 10, 9, 30)
  const intraday = computeTopDrawdowns(
    [intradayPeak, intradayTrough, intradayRecovery],
    [100, 90, 101],
    2,
  )
  assert.equal(intraday.length, 1)
  assert.equal(intraday[0].peakToTroughDays, 2)
  assert.equal(intraday[0].troughToRecoveryDays, 5)
})
