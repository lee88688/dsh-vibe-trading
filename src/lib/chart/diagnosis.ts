/**
 * Drawdown diagnosis shared by the chart pane and its tables.
 *
 * Mirrors the host's own tearsheet semantics (running peak over the equity
 * series): an episode starts on the first bar below the running peak, troughs at
 * the lowest equity, and recovers when equity regains the episode's peak.
 * Duration columns are calendar-day spans, like upstream's `daySpan`.
 */
import type { ChartTime } from './types.js'

export interface DrawdownEpisode {
  /** Bar time of the high the episode fell from. */
  peakTime: ChartTime
  /** Bar time of the lowest equity. */
  troughTime: ChartTime
  /** Bar time when equity regained the peak, or null while still underwater. */
  recoveryTime: ChartTime | null
  /** Negative fraction, e.g. -0.15 = -15%. */
  depth: number
  peakToTroughDays: number | null
  troughToRecoveryDays: number | null
}

export interface DrawdownZone {
  startTime: ChartTime
  endTime: ChartTime
  rank: number
  depth: number
}

/**
 * Calendar day (UTC midnight) for a chart time.
 *
 * Strings are read as `YYYY-MM-DD` (a trailing clock/timezone part is ignored
 * for the day span); numbers are UTC epoch seconds. Both map to UTC midnight so
 * a span is a pure calendar-day difference, independent of the host timezone.
 */
function parseTime(value: ChartTime): Date | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    const date = new Date(value * 1000)
    if (Number.isNaN(date.getTime())) return null
    return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  }
  if (typeof value !== 'string' || value.length < 10) return null
  const dateOnly = value.slice(0, 10)
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOnly)
  if (match === null) return null
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
}

function daySpan(from: ChartTime, to: ChartTime): number | null {
  const start = parseTime(from)
  const end = parseTime(to)
  if (start === null || end === null) return null
  return Math.round((end.getTime() - start.getTime()) / 86_400_000)
}

/**
 * Top drawdown episodes of an equity series.
 * @param dates - bar times, aligned with `equity`.
 * @param equity - portfolio value; null/NaN points are skipped.
 * @param limit - maximum episodes returned, deepest first.
 */
export function computeTopDrawdowns(
  dates: ChartTime[],
  equity: Array<number | null>,
  limit = 6,
): DrawdownEpisode[] {
  if (dates.length < 2 || equity.length < 2 || limit <= 0) return []
  const episodes: DrawdownEpisode[] = []
  let peakEquity = Number.NEGATIVE_INFINITY
  let peakTime: ChartTime = ''
  let inEpisode = false
  let episodePeak = 0
  let episodePeakTime: ChartTime = ''
  let trough = 0
  let troughTime: ChartTime = ''

  const close = (recoveryTime: ChartTime | null): void => {
    const depth = episodePeak > 0 ? trough / episodePeak - 1 : 0
    episodes.push({
      peakTime: episodePeakTime,
      troughTime,
      recoveryTime,
      depth,
      peakToTroughDays: daySpan(episodePeakTime, troughTime),
      troughToRecoveryDays: recoveryTime === null ? null : daySpan(troughTime, recoveryTime),
    })
    inEpisode = false
  }

  for (let index = 0; index < dates.length && index < equity.length; index += 1) {
    const value = equity[index]
    const time = dates[index]
    if (value === null || value === undefined || !Number.isFinite(value) || time === undefined || time === null) continue
    if (time === '') continue
    if (value > peakEquity) {
      peakEquity = value
      peakTime = time
    }
    if (value < peakEquity) {
      if (!inEpisode) {
        inEpisode = true
        episodePeak = peakEquity
        episodePeakTime = peakTime
        trough = value
        troughTime = time
      } else if (value < trough) {
        trough = value
        troughTime = time
      }
    } else if (inEpisode && value >= episodePeak) {
      close(time)
    }
  }
  if (inEpisode) close(null)

  episodes.sort((left, right) => left.depth - right.depth)
  return episodes.slice(0, limit)
}

/** Map episodes to chart zones; an unrecovered episode extends to the last bar. */
export function drawdownZones(episodes: DrawdownEpisode[], lastTime: ChartTime): DrawdownZone[] {
  return episodes.map((episode, index) => ({
    startTime: episode.peakTime,
    endTime: episode.recoveryTime ?? lastTime,
    rank: index + 1,
    depth: episode.depth,
  }))
}
