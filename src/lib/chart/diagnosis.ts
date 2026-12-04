/**
 * Drawdown diagnosis shared by the chart pane and its tables.
 *
 * Mirrors the host's own tearsheet semantics (running peak over the equity
 * series): an episode starts on the first bar below the running peak, troughs at
 * the lowest equity, and recovers when equity regains the episode's peak.
 * Duration columns are calendar-day spans, like upstream's `daySpan`.
 */

export interface DrawdownEpisode {
  /** Bar time of the high the episode fell from. */
  peakTime: string
  /** Bar time of the lowest equity. */
  troughTime: string
  /** Bar time when equity regained the peak, or null while still underwater. */
  recoveryTime: string | null
  /** Negative fraction, e.g. -0.15 = -15%. */
  depth: number
  peakToTroughDays: number | null
  troughToRecoveryDays: number | null
}

export interface DrawdownZone {
  startTime: string
  endTime: string
  rank: number
  depth: number
}

/** Parse `YYYY-MM-DD` (date-only) as local midnight; tolerate `YYYY-MM-DD HH:mm:ss`. */
function parseTime(value: string): Date | null {
  if (typeof value !== 'string' || value.length < 10) return null
  const dateOnly = value.slice(0, 10)
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOnly)
  if (match === null) return null
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
}

function daySpan(from: string, to: string): number | null {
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
  dates: string[],
  equity: Array<number | null>,
  limit = 6,
): DrawdownEpisode[] {
  if (dates.length < 2 || equity.length < 2 || limit <= 0) return []
  const episodes: DrawdownEpisode[] = []
  let peakEquity = Number.NEGATIVE_INFINITY
  let peakTime = ''
  let inEpisode = false
  let episodePeak = 0
  let episodePeakTime = ''
  let trough = 0
  let troughTime = ''

  const close = (recoveryTime: string | null): void => {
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
    if (value === null || value === undefined || !Number.isFinite(value) || !time) continue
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
export function drawdownZones(episodes: DrawdownEpisode[], lastTime: string): DrawdownZone[] {
  return episodes.map((episode, index) => ({
    startTime: episode.peakTime,
    endTime: episode.recoveryTime ?? lastTime,
    rank: index + 1,
    depth: episode.depth,
  }))
}
