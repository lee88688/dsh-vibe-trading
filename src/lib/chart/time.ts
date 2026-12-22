/**
 * Canonical chart time.
 *
 * Wire contract (see `types.ts` `ChartTime`): every time-bearing field in the
 * chart payload uses ONE representation —
 *
 * - daily runs: `YYYY-MM-DD` strings;
 * - intraday runs: UTC epoch **seconds** (numbers).
 *
 * The mode is decided from the saved OHLCV bars, then every other artifact
 * (equity, weights, trades, rebalances, annotations, custom series) is mapped
 * into that same representation. A row whose time cannot be matched to a bar
 * is skipped (the caller records a quality note) rather than silently drifting
 * onto a different date.
 *
 * Parsing accepts `YYYY-MM-DD`, `YYYY-MM-DD[ T]HH:MM[:SS[.fff]]`, optional
 * `Z`/`±HH:MM` offsets, compact `YYYYMMDD` dates, and 10/13-digit epoch values.
 * Values without a zone are interpreted as UTC.
 */
import type { ChartBar, ChartTime } from './types.js'

/** One parsed timestamp. */
export interface ParsedChartTime {
  /** UTC epoch seconds (floored). */
  epochSeconds: number
  /** Calendar date (`YYYY-MM-DD`) exactly as written in the value. */
  date: string
  /** Wall-clock time-of-day in seconds (`0` for date-only or midnight). */
  secondsOfDay: number
  /** The value carried an explicit clock time (or was an epoch value). */
  hasTime: boolean
  /** The value carried an explicit `Z` / `±HH:MM` offset. */
  hasZone: boolean
}

const ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?(?:\s*(Z|z|[+-]\d{2}:?\d{2}))?$/
const COMPACT_DATE = /^(\d{4})(\d{2})(\d{2})$/
const EPOCH_SECONDS = /^\d{10}$/
const EPOCH_MILLIS = /^\d{13}$/

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0')
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
    return leap ? 29 : 28
  }
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0
}

function validCalendar(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12) return false
  return day >= 1 && day <= daysInMonth(year, month)
}

/** UTC epoch seconds for a wall-clock date/time (year-safe for 0000–0099). */
function utcEpochSeconds(year: number, month: number, day: number, hour: number, minute: number, second: number): number {
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, 0)
  return Math.floor(date.getTime() / 1000)
}

/** Describe an epoch-seconds value in UTC. */
function fromEpochSeconds(value: number): ParsedChartTime | null {
  if (!Number.isFinite(value)) return null
  const seconds = Math.floor(value)
  const date = new Date(seconds * 1000)
  if (Number.isNaN(date.getTime())) return null
  const year = date.getUTCFullYear()
  if (year < 0 || year > 9999) return null
  const y = date.getUTCFullYear()
  const m = date.getUTCMonth() + 1
  const d = date.getUTCDate()
  const secondsOfDay = date.getUTCHours() * 3600 + date.getUTCMinutes() * 60 + date.getUTCSeconds()
  return {
    epochSeconds: seconds,
    date: `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`,
    secondsOfDay,
    hasTime: true,
    hasZone: false,
  }
}

function parseOffset(token: string): number | null {
  if (token === 'Z' || token === 'z') return 0
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(token)
  if (match === null) return null
  const hours = Number(match[2])
  const minutes = Number(match[3])
  if (hours > 23 || minutes > 59) return null
  return (match[1] === '-' ? -1 : 1) * (hours * 3600 + minutes * 60)
}

/**
 * Parse one chart time value.
 * @returns the parsed timestamp, or `null` when the value is not a recognized time.
 */
export function parseChartTime(raw: unknown): ParsedChartTime | null {
  if (typeof raw === 'number') return fromEpochSeconds(raw)
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text === '') return null

  const iso = ISO_PATTERN.exec(text)
  if (iso !== null) {
    const year = Number(iso[1])
    const month = Number(iso[2])
    const day = Number(iso[3])
    if (!validCalendar(year, month, day)) return null
    const hasTime = iso[4] !== undefined
    const hour = hasTime ? Number(iso[4]) : 0
    const minute = hasTime ? Number(iso[5]) : 0
    const second = hasTime && iso[6] !== undefined ? Number(iso[6]) : 0
    if (hour > 23 || minute > 59 || second > 59) return null
    const zone = iso[8]
    let offset = 0
    if (zone !== undefined) {
      const parsed = parseOffset(zone)
      if (parsed === null) return null
      offset = parsed
    }
    const secondsOfDay = hour * 3600 + minute * 60 + second
    const epochSeconds = utcEpochSeconds(year, month, day, hour, minute, second) - offset
    return {
      epochSeconds,
      date: `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`,
      secondsOfDay,
      hasTime,
      hasZone: zone !== undefined,
    }
  }

  const compact = COMPACT_DATE.exec(text)
  if (compact !== null) {
    const year = Number(compact[1])
    const month = Number(compact[2])
    const day = Number(compact[3])
    if (!validCalendar(year, month, day)) return null
    return {
      epochSeconds: utcEpochSeconds(year, month, day, 0, 0, 0),
      date: `${compact[1]}-${compact[2]}-${compact[3]}`,
      secondsOfDay: 0,
      hasTime: false,
      hasZone: false,
    }
  }
  if (EPOCH_SECONDS.test(text)) return fromEpochSeconds(Number(text))
  if (EPOCH_MILLIS.test(text)) return fromEpochSeconds(Math.floor(Number(text) / 1000))
  return null
}

/** Whether a raw value is a recognized chart time. */
export function isChartTime(raw: unknown): boolean {
  return parseChartTime(raw) !== null
}

/** Sort comparator for canonical chart times (numbers numerically, strings lexicographically). */
export function compareChartTime(left: ChartTime, right: ChartTime): number {
  if (typeof left === 'number' && typeof right === 'number') return left - right
  if (typeof left === 'string' && typeof right === 'string') return left < right ? -1 : left > right ? 1 : 0
  // Mixed representations cannot happen within one payload; keep the order stable.
  return typeof left === 'number' ? -1 : 1
}

/**
 * The time grid shared by every artifact of one run.
 *
 * `mode` is chosen from the OHLCV bars: any clock time other than midnight, any
 * explicit timezone offset, or more than one distinct bar time on the same date
 * makes the run intraday. Otherwise it is daily.
 */
export interface ChartTimeFrame {
  mode: 'daily' | 'intraday'
  /** Bar dates (`YYYY-MM-DD` as written on the bar). */
  barDates: Set<string>
  /** Bar UTC epoch seconds. */
  barEpochs: Set<number>
  /** Earliest bar epoch per bar date. */
  firstBarByDate: Map<string, number>
  /** Bar epoch keyed by `${date}T${secondsOfDay}` (same wall clock, any zone). */
  barEpochByDateTime: Map<string, number>
}

/** Infer the run's time frame from the raw OHLCV time cells, per symbol. */
export function inferTimeFrame(symbolTimes: unknown[][]): ChartTimeFrame {
  const parsedBySymbol = symbolTimes.map((times) =>
    times.map((raw) => parseChartTime(raw)).filter((entry): entry is ParsedChartTime => entry !== null),
  )

  let intraday = false
  for (const parsed of parsedBySymbol) {
    const epochsByDate = new Map<string, Set<number>>()
    for (const entry of parsed) {
      if (entry.hasZone || entry.secondsOfDay !== 0) {
        intraday = true
        break
      }
      let epochs = epochsByDate.get(entry.date)
      if (epochs === undefined) {
        epochs = new Set<number>()
        epochsByDate.set(entry.date, epochs)
      }
      epochs.add(entry.epochSeconds)
      if (epochs.size > 1) {
        intraday = true
        break
      }
    }
    if (intraday) break
  }

  const frame: ChartTimeFrame = {
    mode: intraday ? 'intraday' : 'daily',
    barDates: new Set<string>(),
    barEpochs: new Set<number>(),
    firstBarByDate: new Map<string, number>(),
    barEpochByDateTime: new Map<string, number>(),
  }
  for (const parsed of parsedBySymbol) {
    for (const entry of parsed) {
      frame.barDates.add(entry.date)
      frame.barEpochs.add(entry.epochSeconds)
      const first = frame.firstBarByDate.get(entry.date)
      if (first === undefined || entry.epochSeconds < first) frame.firstBarByDate.set(entry.date, entry.epochSeconds)
      const key = `${entry.date}T${entry.secondsOfDay}`
      if (!frame.barEpochByDateTime.has(key)) frame.barEpochByDateTime.set(key, entry.epochSeconds)
    }
  }
  return frame
}

/**
 * Build a frame from already-canonical bars; numeric bar times mean intraday.
 * Used by the annotation/series validators when no explicit frame is passed.
 */
export function timeFrameFromBars(symbolBars: Iterable<ChartBar[]>): ChartTimeFrame {
  const all: ChartBar[][] = [...symbolBars]
  const intraday = all.some((bars) => bars.length > 0 && typeof bars[0]![0] === 'number')
  const frame: ChartTimeFrame = {
    mode: intraday ? 'intraday' : 'daily',
    barDates: new Set<string>(),
    barEpochs: new Set<number>(),
    firstBarByDate: new Map<string, number>(),
    barEpochByDateTime: new Map<string, number>(),
  }
  for (const bars of all) {
    for (const bar of bars) {
      const parsed = parseChartTime(bar[0])
      if (parsed === null) continue
      frame.barDates.add(parsed.date)
      frame.barEpochs.add(parsed.epochSeconds)
      const first = frame.firstBarByDate.get(parsed.date)
      if (first === undefined || parsed.epochSeconds < first) frame.firstBarByDate.set(parsed.date, parsed.epochSeconds)
      const key = `${parsed.date}T${parsed.secondsOfDay}`
      if (!frame.barEpochByDateTime.has(key)) frame.barEpochByDateTime.set(key, parsed.epochSeconds)
    }
  }
  return frame
}

/**
 * Canonical time for one OHLCV bar in the frame's representation.
 * @returns `null` when the cell is not a recognized time (the bar is skipped).
 */
export function canonicalBarTime(frame: ChartTimeFrame, raw: unknown): ChartTime | null {
  const parsed = parseChartTime(raw)
  if (parsed === null) return null
  return frame.mode === 'daily' ? parsed.date : parsed.epochSeconds
}

/**
 * Canonical time for an event/point row, matched to the run's bars.
 *
 * - daily: the date must exist on some bar; otherwise `null`.
 * - intraday: an exact bar epoch wins; else the same wall-clock time on that
 *   date; else a date-only (or midnight) value maps to that day's first bar.
 *   A non-midnight time that matches no bar returns `null`.
 */
export function canonicalEventTime(frame: ChartTimeFrame, raw: unknown): ChartTime | null {
  const parsed = parseChartTime(raw)
  if (parsed === null) return null
  if (frame.mode === 'daily') return frame.barDates.has(parsed.date) ? parsed.date : null
  if (frame.barEpochs.has(parsed.epochSeconds)) return parsed.epochSeconds
  const sameClock = frame.barEpochByDateTime.get(`${parsed.date}T${parsed.secondsOfDay}`)
  if (sameClock !== undefined) return sameClock
  if (!parsed.hasTime || parsed.secondsOfDay === 0) {
    const first = frame.firstBarByDate.get(parsed.date)
    if (first !== undefined) return first
  }
  return null
}
