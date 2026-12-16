/**
 * Build the chart payload for one backtest run directory.
 *
 * This is the plugin's own data API over Vibe-Trading artifacts: it reads the
 * documented files (`config.json`, `run_card.json`, `artifacts/*.csv|json`) and
 * never imports or monkey-patches the upstream package. A run that cannot be
 * parsed returns `ok:false` with a user-facing reason, so the chart tab can show
 * exactly what is wrong instead of a blank canvas.
 *
 * Hardening:
 * - every artifact read is contained in the run directory (`realpath` checked);
 *   a symlink/junction pointing outside is never read;
 * - `codes` and OHLCV file names are whitelisted, paths are never built from
 *   card-provided strings;
 * - each artifact is size-capped (8 MB), OHLCV files are capped at 64, bars at
 *   20k per symbol and 200k total, and the parse cache is a real LRU;
 * - OHLCV/equity rows are time-sorted, de-duplicated (last row wins) and
 *   validated; unfixable rows are skipped with a quality note;
 * - corrupt artifacts are distinguished from missing ones (`*-invalid` vs
 *   `*-missing`) and messages never echo host absolute paths.
 */
import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import path from 'node:path'

import { resolveRuntimeHome } from '../worker.js'
import { analyzeStrategySource } from './spec.js'
import { parseChartSpecText, type ChartSpecFile } from './declaration.js'
import { parseAnnotations } from './annotations.js'
import { parseSeries } from './series.js'
import { isPathWithin, normalizeRunKey, realpathOrNull, resolveRunDirContained } from './run-key.js'
import {
  canonicalBarTime,
  canonicalEventTime,
  compareChartTime,
  inferTimeFrame,
  type ChartTimeFrame,
} from './time.js'
import {
  columnIndex,
  numberColumn,
  parseCsv,
  stringColumn,
  timeColumn,
  toNumber,
  type CsvTable,
} from './csv.js'
import {
  CHART_SCHEMA_VERSION,
  type ChartAnnotation,
  type ChartBar,
  type ChartCustomSeries,
  type ChartEquity,
  type ChartIndicator,
  type ChartMetrics,
  type ChartPayload,
  type ChartQuality,
  type ChartRebalance,
  type ChartResult,
  type ChartRunMeta,
  type ChartTime,
  type ChartTrade,
  type ChartWeights,
} from './types.js'

const MAX_BARS_PER_SYMBOL = 20_000
const MAX_TOTAL_BARS = 200_000
const MAX_TRADES = 5_000
const MAX_REBALANCES = 500
const MAX_METRIC_KEYS = 80
const MAX_OHLCV_FILES = 64
const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024
const MAX_NOTES = 40
const MAX_RUN_CHARS = 600

/** Resource limits, exported so tests and docs can reference the same numbers. */
export const CHART_LIMITS = {
  maxArtifactBytes: MAX_ARTIFACT_BYTES,
  maxOhlcvFiles: MAX_OHLCV_FILES,
  maxBarsPerSymbol: MAX_BARS_PER_SYMBOL,
  maxTotalBars: MAX_TOTAL_BARS,
  maxTrades: MAX_TRADES,
  maxRebalances: MAX_REBALANCES,
  cacheEntries: 8,
} as const

const CACHE_LIMIT = CHART_LIMITS.cacheEntries
const CACHE = new Map<string, { signature: string; result: ChartResult }>()

/** Drop cached payloads (tests / manual refresh). */
export function clearChartCache(): void {
  CACHE.clear()
}

/** Number of cached payloads; never exceeds `CHART_LIMITS.cacheEntries`. */
export function chartCacheSize(): number {
  return CACHE.size
}

/**
 * Resolve the runs root exactly like the worker does:
 * `resolveRuntimeHome(cfg, env)` → `<runtimeHome>/runs`.
 *
 * `cfg` must be the merged config (`effectiveConfig` + `liveConfig`) so a
 * `workDir` / `worker.runtimeHome` written to `config.json` or the profile row
 * is honoured. `worker.allowedRunRoots` is NOT used as the chart root: it may
 * list additional read roots while the worker still writes runs under the
 * runtime home, and the chart route only serves the run directory tree.
 */
export function resolveRunsRoot(cfg: any, env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(path.join(resolveRuntimeHome(cfg, env), 'runs'))
}

function errorPayload(code: string, message: string): ChartResult {
  return { schema: CHART_SCHEMA_VERSION, ok: false, error: { code, message } }
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return fallback
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function stringList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => asString(entry).trim())
    .filter((entry) => entry !== '')
    .slice(0, limit)
}

/**
 * Symbol / code whitelist: bounded length, no path separators, no `..`, no
 * control or Windows-illegal characters. A leading `^` (Yahoo index symbols
 * such as `^GSPC`) and `=` (Yahoo futures such as `ES=F`) are allowed because
 * the engine writes them verbatim into `ohlcv_<symbol>.csv`.
 */
const SAFE_SYMBOL = /^\^?[A-Za-z0-9][A-Za-z0-9._=-]*$/

function isSafeSymbol(code: string): boolean {
  return code.length > 0 && code.length <= 64 && SAFE_SYMBOL.test(code) && !code.includes('..')
}

/** `ohlcv_<safe symbol>.csv` — the only file names ever read as OHLCV. */
function isOhlcvFileName(name: string): boolean {
  const match = /^ohlcv_(.+)\.csv$/i.exec(name)
  if (match === null) return false
  return isSafeSymbol(match[1]!)
}

/* ------------------------------------------------------------------------- */
/* Contained artifact reads                                                   */
/* ------------------------------------------------------------------------- */

type ArtifactRead =
  | { status: 'ok'; text: string }
  | { status: 'missing' }
  | { status: 'invalid'; reason: string }

/**
 * Read one file inside the run directory.
 *
 * The lexical path must be inside the run directory, the `realpath` must still
 * be inside it (symlink/junction escape is rejected), and the file is capped at
 * `MAX_ARTIFACT_BYTES` before being read.
 */
async function readArtifact(runDir: string, relative: string): Promise<ArtifactRead> {
  const lexical = path.resolve(runDir, ...relative.split('/'))
  if (!isPathWithin(runDir, lexical)) return { status: 'invalid', reason: '路径越界' }
  const real = await realpathOrNull(lexical)
  if (real === null) return { status: 'missing' }
  if (!isPathWithin(runDir, real)) return { status: 'invalid', reason: '指向回测目录之外' }
  let stat
  try {
    stat = await fsp.stat(real)
  } catch {
    return { status: 'missing' }
  }
  if (!stat.isFile()) return { status: 'invalid', reason: '不是普通文件' }
  if (stat.size > MAX_ARTIFACT_BYTES) {
    return { status: 'invalid', reason: `超过 ${MAX_ARTIFACT_BYTES / (1024 * 1024)}MB 上限` }
  }
  try {
    return { status: 'ok', text: await fsp.readFile(real, 'utf8') }
  } catch {
    return { status: 'missing' }
  }
}

/* ------------------------------------------------------------------------- */
/* OHLCV discovery + cache signature                                          */
/* ------------------------------------------------------------------------- */

interface OhlcvListing {
  /** Safe OHLCV files (capped at `MAX_OHLCV_FILES`), sorted by file name. */
  files: Array<{ name: string; code: string }>
  /** Total matching `ohlcv_*.csv` files, before the cap. */
  total: number
  /** `artifacts` itself is a link pointing outside the run directory. */
  escaped: boolean
}

async function listOhlcvFiles(runDir: string): Promise<OhlcvListing> {
  const artifactsDir = path.join(runDir, 'artifacts')
  const realArtifacts = await realpathOrNull(artifactsDir)
  if (realArtifacts === null) return { files: [], total: 0, escaped: false }
  if (!isPathWithin(runDir, realArtifacts)) return { files: [], total: 0, escaped: true }
  let names: string[]
  try {
    names = await fsp.readdir(realArtifacts)
  } catch {
    return { files: [], total: 0, escaped: false }
  }
  const matches = names.filter(isOhlcvFileName).sort()
  return {
    files: matches.slice(0, MAX_OHLCV_FILES).map((name) => ({
      name,
      code: name.replace(/^ohlcv_/i, '').replace(/\.csv$/i, ''),
    })),
    total: matches.length,
    escaped: false,
  }
}

async function fileSignature(dir: string, relative: string): Promise<string> {
  try {
    const stat = await fsp.stat(path.join(dir, relative))
    return `${relative}:${stat.mtimeMs}:${stat.size}`
  } catch {
    return `${relative}:missing`
  }
}

/**
 * Change signature for one run: every tracked artifact plus all discovered
 * `artifacts/ohlcv_*.csv` files (name, mtime, size). Editing only an OHLCV file
 * must invalidate the cached payload too.
 */
async function signatureOf(dir: string, listing: OhlcvListing): Promise<string> {
  const files = [
    'config.json',
    'run_card.json',
    'state.json',
    'artifacts/equity.csv',
    'artifacts/metrics.csv',
    'artifacts/trades.csv',
    'artifacts/positions.csv',
    'artifacts/target_positions.csv',
    'artifacts/rebalance_notes.json',
    'artifacts/risk_xray.json',
    'code/signal_engine.py',
    'chart_spec.json',
  ]
  const parts: string[] = []
  for (const relative of files) parts.push(await fileSignature(dir, relative))
  for (const file of listing.files) parts.push(await fileSignature(dir, `artifacts/${file.name}`))
  parts.push(`ohlcv-total:${listing.total}`)
  return parts.join('|')
}

/* ------------------------------------------------------------------------- */
/* Row helpers                                                                */
/* ------------------------------------------------------------------------- */

function optionalNumberColumn(table: CsvTable, name: string): Array<number | null> | null {
  const index = columnIndex(table, name)
  if (index < 0) return null
  return table.rows.map((cells) => toNumber(cells[index]))
}

function readMetrics(table: CsvTable | null, card: any): ChartMetrics {
  const metrics: ChartMetrics = {}
  let keys = 0
  if (table !== null && table.rows.length > 0) {
    const row = table.rows[0]!
    for (let index = 0; index < table.header.length && keys < MAX_METRIC_KEYS; index += 1) {
      const key = table.header[index]!
      if (key === '') continue
      const cell = (row[index] ?? '').trim()
      if (cell === '') continue
      const numeric = toNumber(cell)
      metrics[key] = numeric !== null ? numeric : cell.slice(0, 120)
      keys += 1
    }
  }
  const cardMetrics = card?.metrics
  if (isPlainObject(cardMetrics)) {
    for (const [key, value] of Object.entries(cardMetrics as Record<string, unknown>)) {
      if (keys >= MAX_METRIC_KEYS) break
      if (Object.hasOwn(metrics, key)) continue
      const numeric = asNumber(value)
      if (numeric !== null) {
        metrics[key] = numeric
        keys += 1
      }
    }
  }
  return metrics
}

interface RawEquityRow {
  time: unknown
  equity: number | null
  drawdown: number | null
  benchmark: number | null
  ret: number | null
  activeRet: number | null
}

/** Extract raw equity rows; `null` when the timestamp/equity shape is unusable. */
function extractEquityRows(table: CsvTable): RawEquityRow[] | null {
  if (table.rows.length === 0) return null
  const times = timeColumn(table)
  if (times.length === 0 || times.length !== table.rows.length) return null
  const equity = optionalNumberColumn(table, 'equity')
  if (equity === null || equity.length !== times.length) return null
  const drawdown = optionalNumberColumn(table, 'drawdown')
  const benchmark = optionalNumberColumn(table, 'benchmark_equity')
  const ret = optionalNumberColumn(table, 'ret')
  const activeRet = optionalNumberColumn(table, 'active_ret')
  return table.rows.map((_, index) => ({
    time: times[index]!,
    equity: equity[index] ?? null,
    drawdown: drawdown?.[index] ?? null,
    benchmark: benchmark?.[index] ?? null,
    ret: ret?.[index] ?? null,
    activeRet: activeRet?.[index] ?? null,
  }))
}

/**
 * Canonicalize the equity rows: match each timestamp to the bars, skip rows
 * with an empty/NaN equity cell (they used to be silently filled with 0 and
 * distorted the curve and drawdown), then sort by time and keep the last row
 * for duplicate timestamps.
 */
function canonicalizeEquity(
  rows: RawEquityRow[],
  frame: ChartTimeFrame,
  addNote: (note: string) => void,
): ChartEquity | null {
  const byTime = new Map<
    ChartTime,
    { equity: number; drawdown: number; benchmark: number | null; ret: number | null; activeRet: number | null }
  >()
  let unmatched = 0
  let badEquity = 0
  let duplicates = 0
  for (const row of rows) {
    const time = canonicalEventTime(frame, row.time)
    if (time === null) {
      unmatched += 1
      continue
    }
    const value = row.equity
    if (value === null || value === undefined || !Number.isFinite(value)) {
      badEquity += 1
      continue
    }
    if (byTime.has(time)) duplicates += 1
    byTime.set(time, {
      equity: value,
      drawdown: row.drawdown !== null && Number.isFinite(row.drawdown) ? row.drawdown : 0,
      benchmark: row.benchmark !== null && Number.isFinite(row.benchmark) ? row.benchmark : null,
      ret: row.ret !== null && Number.isFinite(row.ret) ? row.ret : null,
      activeRet: row.activeRet !== null && Number.isFinite(row.activeRet) ? row.activeRet : null,
    })
  }
  if (unmatched > 0) addNote(`资金曲线有 ${unmatched} 行时间无法匹配 K 线，已跳过`)
  if (badEquity > 0) addNote(`资金曲线有 ${badEquity} 行 equity 为空/NaN，已跳过`)
  if (duplicates > 0) addNote(`资金曲线有 ${duplicates} 行重复时间，保留最后一条`)
  if (byTime.size === 0) return null
  const entries = [...byTime.entries()].sort((left, right) => compareChartTime(left[0], right[0]))
  return {
    dates: entries.map(([time]) => time),
    equity: entries.map(([, row]) => row.equity),
    drawdown: entries.map(([, row]) => row.drawdown),
    benchmark: entries.map(([, row]) => row.benchmark),
    ret: entries.map(([, row]) => row.ret),
    activeRet: entries.map(([, row]) => row.activeRet),
  }
}

interface RawSymbol {
  code: string
  fileName: string
  table: CsvTable
  rawTimes: string[]
}

/** Build one symbol's bars: canonicalize times, validate prices, sort, dedupe. */
function buildBars(
  raw: RawSymbol,
  frame: ChartTimeFrame,
): { bars: ChartBar[]; skipped: number; fallbacks: number; duplicates: number; truncated: boolean } {
  const { table, rawTimes } = raw
  const close = optionalNumberColumn(table, 'close') ?? []
  const open = optionalNumberColumn(table, 'open')
  const high = optionalNumberColumn(table, 'high')
  const low = optionalNumberColumn(table, 'low')
  const volume = optionalNumberColumn(table, 'volume')
  const byTime = new Map<ChartTime, ChartBar>()
  let skipped = 0
  let fallbacks = 0
  let duplicates = 0
  const totalRows = Math.min(rawTimes.length, table.rows.length)
  for (let index = 0; index < totalRows; index += 1) {
    const time = canonicalBarTime(frame, rawTimes[index])
    if (time === null) {
      skipped += 1
      continue
    }
    const c = close[index]
    if (c === null || c === undefined || !Number.isFinite(c)) {
      skipped += 1
      continue
    }
    let o = c
    let h = c
    let l = c
    let v = 0
    const openValue = open?.[index]
    if (openValue !== null && openValue !== undefined && Number.isFinite(openValue)) o = openValue
    else if (open !== null) fallbacks += 1
    const highValue = high?.[index]
    if (highValue !== null && highValue !== undefined && Number.isFinite(highValue)) h = highValue
    else if (high !== null) fallbacks += 1
    const lowValue = low?.[index]
    if (lowValue !== null && lowValue !== undefined && Number.isFinite(lowValue)) l = lowValue
    else if (low !== null) fallbacks += 1
    const volumeValue = volume?.[index]
    if (volumeValue !== null && volumeValue !== undefined && Number.isFinite(volumeValue)) v = volumeValue
    else if (volume !== null) fallbacks += 1
    if (byTime.has(time)) duplicates += 1
    byTime.set(time, [time, o, h, l, c, v])
  }
  const sorted = [...byTime.entries()]
    .sort((left, right) => compareChartTime(left[0], right[0]))
    .map(([, bar]) => bar)
  const truncated = sorted.length > MAX_BARS_PER_SYMBOL
  return {
    bars: truncated ? sorted.slice(0, MAX_BARS_PER_SYMBOL) : sorted,
    skipped,
    fallbacks,
    duplicates,
    truncated,
  }
}

interface WeightTable {
  columns: string[]
  byTime: Map<ChartTime, Record<string, number>>
  unmatched: number
  badCells: number
  duplicates: number
}

/** Parse one weights CSV into `time → { code: weight }`, matching dates to bars. */
function extractWeightTable(table: CsvTable, codes: string[], frame: ChartTimeFrame): WeightTable {
  const columns = codes.filter((code) => columnIndex(table, code) >= 0)
  const indexes = new Map(columns.map((code) => [code, columnIndex(table, code)]))
  const times = timeColumn(table)
  const byTime = new Map<ChartTime, Record<string, number>>()
  let unmatched = 0
  let badCells = 0
  let duplicates = 0
  for (let row = 0; row < table.rows.length; row += 1) {
    const time = canonicalEventTime(frame, times[row])
    if (time === null) {
      unmatched += 1
      continue
    }
    const values: Record<string, number> = {}
    for (const code of columns) {
      const cell = table.rows[row]![indexes.get(code)!] ?? ''
      const numeric = toNumber(cell)
      if (numeric === null) {
        if (cell.trim() !== '') badCells += 1
        values[code] = 0
      } else {
        values[code] = numeric
      }
    }
    if (byTime.has(time)) duplicates += 1
    byTime.set(time, values)
  }
  return { columns, byTime, unmatched, badCells, duplicates }
}

function readTrades(
  table: CsvTable | null,
  frame: ChartTimeFrame,
  addNote: (note: string) => void,
): ChartTrade[] {
  if (table === null) return []
  const rawTimes = timeColumn(table)
  const codes = stringColumn(table, 'code')
  const sides = stringColumn(table, 'side')
  const prices = numberColumn(table, 'price')
  const quantities = numberColumn(table, 'qty')
  const events = stringColumn(table, 'event')
  const pnls = numberColumn(table, 'pnl')
  const returns = numberColumn(table, 'return_pct')
  const reasons = stringColumn(table, 'reason')
  const holdings = numberColumn(table, 'holding_bars')
  const trades: ChartTrade[] = []
  let unmatched = 0
  let invalidSide = 0
  for (let index = 0; index < rawTimes.length; index += 1) {
    const time = canonicalEventTime(frame, rawTimes[index])
    const side = (sides[index] ?? '').trim().toLowerCase()
    if (time === null) {
      unmatched += 1
      continue
    }
    if (side !== 'buy' && side !== 'sell') {
      invalidSide += 1
      continue
    }
    trades.push({
      time,
      code: (codes[index] ?? '').trim(),
      side,
      price: prices[index] ?? null,
      qty: quantities[index] ?? null,
      event: (events[index] ?? '').trim() || 'trade',
      pnl: pnls[index] ?? null,
      returnPct: returns[index] ?? null,
      reason: (reasons[index] ?? '').trim(),
      holdingBars: holdings[index] ?? null,
    })
  }
  if (unmatched > 0) addNote(`trades.csv 有 ${unmatched} 行时间无法匹配 K 线，已跳过`)
  if (invalidSide > 0) addNote(`trades.csv 有 ${invalidSide} 行方向不是 buy/sell，已跳过`)
  const sorted = trades.sort((left, right) => compareChartTime(left.time, right.time))
  if (sorted.length > MAX_TRADES) {
    // Keep the *latest* trades: sorting first and dropping the head preserves
    // the most recent activity instead of the oldest rows in the file.
    addNote(`trades.csv 超过 ${MAX_TRADES} 行，已保留最近 ${MAX_TRADES} 行`)
    return sorted.slice(sorted.length - MAX_TRADES)
  }
  return sorted
}

function readRebalances(
  value: any,
  frame: ChartTimeFrame,
  addNote: (note: string) => void,
): ChartRebalance[] {
  const source = Array.isArray(value) ? value : value?.rebalances
  if (!Array.isArray(source)) return []
  // Validate and canonicalize every entry before applying the cap: the cap
  // keeps the *latest* rebalances, so slicing the raw array first would keep
  // the oldest entries and drop the recent ones.
  const ordered: Array<{ date: ChartTime; entry: Record<string, any>; order: number }> = []
  let unmatched = 0
  for (let index = 0; index < source.length; index += 1) {
    const entry = source[index]
    if (entry === null || typeof entry !== 'object') continue
    const rawDate = (entry as any).date
    const date = canonicalEventTime(frame, rawDate)
    if (date === null) {
      if (asString(rawDate).trim() !== '') unmatched += 1
      continue
    }
    ordered.push({ date, entry: entry as Record<string, any>, order: index })
  }
  if (unmatched > 0) addNote(`rebalance_notes.json 有 ${unmatched} 条日期无法匹配 K 线，已跳过`)
  ordered.sort((left, right) => compareChartTime(left.date, right.date) || left.order - right.order)
  if (ordered.length > MAX_REBALANCES) {
    addNote(`rebalance_notes.json 超过 ${MAX_REBALANCES} 条，已保留最近 ${MAX_REBALANCES} 条`)
  }
  const kept = ordered.length > MAX_REBALANCES ? ordered.slice(ordered.length - MAX_REBALANCES) : ordered
  const rebalances: ChartRebalance[] = kept.map(({ date, entry }) => {
    const side = (list: unknown) =>
      Array.isArray(list)
        ? list
            .filter((item) => item !== null && typeof item === 'object')
            .slice(0, 64)
            .map((item: any) => ({ code: asString(item.code).trim(), weight: asNumber(item.weight) ?? 0 }))
            .filter((item) => item.code !== '')
        : []
    const moves = Array.isArray((entry as any).top_moves)
      ? (entry as any).top_moves
          .filter((item: unknown) => item !== null && typeof item === 'object')
          .slice(0, 12)
          .map((item: any) => ({
            code: asString(item.code).trim(),
            from: asNumber(item.from),
            to: asNumber(item.to),
            delta: asNumber(item.delta),
          }))
          .filter((item: any) => item.code !== '')
      : []
    return {
      date,
      turnover: asNumber((entry as any).turnover),
      entries: side((entry as any).entries),
      exits: side((entry as any).exits),
      ...(moves.length > 0 ? { topMoves: moves } : {}),
    }
  })
  return rebalances
}

function readJsonCapped(value: any, depth = 0): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value.slice(0, MAX_RUN_CHARS)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (depth >= 4) return null
  if (Array.isArray(value)) return value.slice(0, 200).map((entry) => readJsonCapped(entry, depth + 1))
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 100) break
      out[key] = readJsonCapped(entry, depth + 1)
      count += 1
    }
    return out
  }
  return null
}

function runWarningList(card: any): string[] {
  const warnings = card?.warnings
  if (!Array.isArray(warnings)) return []
  return warnings
    .map((entry: unknown) => asString(entry).trim())
    .filter((entry) => entry !== '')
    .slice(0, 12)
}

function indicatorSpec(strategy: string | null): ReturnType<typeof analyzeStrategySource> {
  if (strategy === null) {
    return analyzeStrategySource('', { strategyFile: null, defaults: true })
  }
  return analyzeStrategySource(strategy, { strategyFile: 'code/signal_engine.py', defaults: true })
}

/** Parse a JSON artifact, distinguishing missing from corrupt. */
function parseJsonText(text: string): { ok: true; value: any } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

/* ------------------------------------------------------------------------- */
/* Payload builder                                                            */
/* ------------------------------------------------------------------------- */

/**
 * Read one run directory and normalize it into the chart payload.
 *
 * @param runsRoot - absolute runs root (validated keys resolve beneath it).
 * @param runKey - `/`-separated path relative to the runs root.
 */
export async function buildChartPayload(runsRoot: string, runKey: string): Promise<ChartResult> {
  const key = normalizeRunKey(runKey)
  if (key === null) return errorPayload('invalid-run', '回测标识不合法')
  const dir = await resolveRunDirContained(runsRoot, key)
  if (dir === null) return errorPayload('invalid-run', '回测标识不合法')

  let directory: Awaited<ReturnType<typeof fsp.stat>>
  try {
    directory = await fsp.stat(dir)
  } catch {
    return errorPayload('run-not-found', `找不到回测目录：${key}`)
  }
  if (!directory.isDirectory()) return errorPayload('run-not-found', `回测目录不存在：${key}`)

  const listing = await listOhlcvFiles(dir)
  const signature = await signatureOf(dir, listing)
  const cacheKey = `${path.resolve(runsRoot)}|${key}`
  const cached = CACHE.get(cacheKey)
  if (cached !== undefined && cached.signature === signature) {
    // True LRU: a hit moves the entry to the most-recent position.
    CACHE.delete(cacheKey)
    CACHE.set(cacheKey, cached)
    return cached.result
  }

  const result = await readRun(dir, key, listing)
  CACHE.delete(cacheKey)
  if (CACHE.size >= CACHE_LIMIT) {
    const oldest = CACHE.keys().next().value
    if (oldest !== undefined) CACHE.delete(oldest)
  }
  CACHE.set(cacheKey, { signature, result })
  return result
}

async function readRun(runDir: string, runKey: string, listing: OhlcvListing): Promise<ChartResult> {
  const notes: string[] = []
  const missing: string[] = []
  const addNote = (note: string): void => {
    if (notes.length < MAX_NOTES) notes.push(note)
  }

  /* ---- run_card.json (required; missing vs corrupt) -------------------- */
  const cardRead = await readArtifact(runDir, 'run_card.json')
  if (cardRead.status === 'missing') {
    return errorPayload('run-card-missing', '回测缺少 run_card.json（可能未完成或产物被移动），无法解析')
  }
  if (cardRead.status === 'invalid') {
    return errorPayload('run-card-invalid', `run_card.json 无法读取：${cardRead.reason}`)
  }
  const cardParsed = parseJsonText(cardRead.text)
  if (!cardParsed.ok) return errorPayload('run-card-invalid', 'run_card.json 不是合法 JSON')
  const card = cardParsed.value
  if (!isPlainObject(card)) return errorPayload('run-card-invalid', 'run_card.json 顶层必须是对象')

  /* ---- optional JSON facts (config/state) ------------------------------ */
  let config: any = {}
  const configRead = await readArtifact(runDir, 'config.json')
  if (configRead.status === 'ok') {
    const parsed = parseJsonText(configRead.text)
    if (!parsed.ok) addNote('config.json 不是合法 JSON，已忽略')
    else if (!isPlainObject(parsed.value)) addNote('config.json 顶层不是对象，已忽略')
    else config = parsed.value
  } else if (configRead.status === 'invalid') {
    addNote(`config.json ${configRead.reason}，已忽略`)
  }

  let state: any = {}
  const stateRead = await readArtifact(runDir, 'state.json')
  if (stateRead.status === 'ok') {
    const parsed = parseJsonText(stateRead.text)
    if (parsed.ok && isPlainObject(parsed.value)) state = parsed.value
    else addNote('state.json 不是合法 JSON 对象，已忽略')
  } else if (stateRead.status === 'invalid') {
    addNote(`state.json ${stateRead.reason}，已忽略`)
  }

  const backtest = isPlainObject(card.backtest) ? card.backtest : {}
  const rawCodes = stringList(backtest.codes ?? config.codes, 64)
  const codes: string[] = []
  let droppedCodes = 0
  let overflowCodes = 0
  for (const code of rawCodes) {
    if (!isSafeSymbol(code)) {
      droppedCodes += 1
      continue
    }
    if (codes.includes(code)) continue
    if (codes.length >= 32) {
      overflowCodes += 1
      continue
    }
    codes.push(code)
  }
  if (droppedCodes > 0) addNote(`codes 含 ${droppedCodes} 个非法标的标识，已忽略`)
  if (overflowCodes > 0) addNote(`codes 超过 32 个，已忽略 ${overflowCodes} 个`)

  /* ---- run_dir consistency (never echo the recorded absolute path) ----- */
  const runDirField = asString(card.run_dir).trim()
  if (runDirField !== '') {
    const resolvedField = path.isAbsolute(runDirField)
      ? path.resolve(runDirField)
      : path.resolve(path.dirname(runDir), runDirField)
    const realField = await realpathOrNull(resolvedField)
    if (realField === null || realField !== runDir) {
      addNote('run_card.json 的 run_dir 与当前目录不一致（已按实际目录解析）')
    }
  }

  const start = asString(backtest.start_date ?? config.start_date)
  const end = asString(backtest.end_date ?? config.end_date)
  const evaluationStart = asString(config.evaluation_start_date ?? backtest.evaluation_start_date) || null
  const interval = asString(backtest.interval ?? config.interval, '1D')
  const source = asString(backtest.source ?? config.source, 'unknown')
  const initialCash = asNumber(backtest.initial_cash ?? config.initial_cash)
  const status = asString(state.status, 'unknown')

  /* ---- equity.csv (required) ------------------------------------------- */
  const equityRead = await readArtifact(runDir, 'artifacts/equity.csv')
  if (equityRead.status === 'missing') {
    return errorPayload('equity-missing', '回测缺少 artifacts/equity.csv，无法绘制资金曲线')
  }
  if (equityRead.status === 'invalid') {
    return errorPayload('equity-invalid', `artifacts/equity.csv 无法读取：${equityRead.reason}`)
  }
  let equityTable: CsvTable
  try {
    equityTable = parseCsv(equityRead.text)
  } catch {
    return errorPayload('equity-invalid', 'artifacts/equity.csv 无法解析（CSV 格式错误）')
  }
  const rawEquity = extractEquityRows(equityTable)
  if (rawEquity === null) {
    return errorPayload('equity-invalid', 'artifacts/equity.csv 无法解析（缺少 timestamp/equity 列）')
  }

  /* ---- OHLCV bars (required) ------------------------------------------- */
  if (listing.escaped) {
    return errorPayload('ohlcv-invalid', 'artifacts 目录指向回测目录之外，已拒绝读取')
  }
  if (listing.total === 0) {
    missing.push('artifacts/ohlcv_*.csv')
    return errorPayload('ohlcv-missing', '回测缺少 artifacts/ohlcv_*.csv，无法绘制 K 线')
  }
  if (listing.total > MAX_OHLCV_FILES) {
    addNote(`ohlcv 文件超过 ${MAX_OHLCV_FILES} 个，仅读取前 ${MAX_OHLCV_FILES} 个`)
  }
  const rawSymbols: RawSymbol[] = []
  for (const file of listing.files) {
    const read = await readArtifact(runDir, `artifacts/${file.name}`)
    if (read.status === 'missing') {
      addNote(`artifacts/${file.name} 无法读取，已跳过`)
      continue
    }
    if (read.status === 'invalid') {
      addNote(`artifacts/${file.name} ${read.reason}，已跳过`)
      continue
    }
    let table: CsvTable
    try {
      table = parseCsv(read.text)
    } catch {
      addNote(`artifacts/${file.name} 不是合法 CSV，已跳过`)
      continue
    }
    const rawTimes = timeColumn(table)
    if (table.rows.length === 0 || rawTimes.length === 0) {
      addNote(`artifacts/${file.name} 没有数据行，已跳过`)
      continue
    }
    if (columnIndex(table, 'close') < 0) {
      addNote(`artifacts/${file.name} 缺少 close 列，已跳过`)
      continue
    }
    rawSymbols.push({ code: file.code, fileName: file.name, table, rawTimes })
  }
  if (rawSymbols.length === 0) {
    return errorPayload('ohlcv-invalid', 'artifacts/ohlcv_*.csv 无法解析（缺少 trade_date/open/high/low/close 列，或文件不合法）')
  }

  // The bar grid decides the canonical time representation for the whole run.
  const frame = inferTimeFrame(rawSymbols.map((raw) => raw.rawTimes))
  const rawByCode = new Map(rawSymbols.map((raw) => [raw.code, raw]))
  const orderedCodes = [
    ...codes.filter((code) => rawByCode.has(code)),
    ...rawSymbols.map((raw) => raw.code).filter((code) => !codes.includes(code)),
  ]
  const symbols: Array<{ code: string; bars: ChartBar[] }> = []
  let totalBars = 0
  let totalTruncated = false
  for (const code of orderedCodes) {
    const raw = rawByCode.get(code)!
    const built = buildBars(raw, frame)
    if (built.skipped > 0) addNote(`artifacts/${raw.fileName} 有 ${built.skipped} 行时间或收盘价无效，已跳过`)
    if (built.fallbacks > 0) addNote(`artifacts/${raw.fileName} 有 ${built.fallbacks} 个 open/high/low/volume 单元格无效，已用收盘价/0 补齐`)
    if (built.duplicates > 0) addNote(`artifacts/${raw.fileName} 有 ${built.duplicates} 行重复时间，保留最后一条`)
    if (built.truncated) addNote(`artifacts/${raw.fileName} 超过 ${MAX_BARS_PER_SYMBOL} 根 K 线，已截断`)
    if (built.bars.length === 0) {
      addNote(`artifacts/${raw.fileName} 没有可用的 K 线，已跳过`)
      continue
    }
    let bars = built.bars
    if (totalBars + bars.length > MAX_TOTAL_BARS) {
      bars = bars.slice(0, Math.max(0, MAX_TOTAL_BARS - totalBars))
      totalTruncated = true
    }
    if (bars.length === 0) {
      addNote(`OHLCV 总 bar 数达到上限 ${MAX_TOTAL_BARS}，${code} 已忽略`)
      continue
    }
    totalBars += bars.length
    symbols.push({ code, bars })
  }
  if (totalTruncated) addNote(`OHLCV 总 bar 数超过 ${MAX_TOTAL_BARS}，已截断到上限`)
  if (symbols.length === 0) {
    return errorPayload('ohlcv-invalid', 'artifacts/ohlcv_*.csv 没有可用的 K 线数据（时间/收盘价无效）')
  }
  const symbolCodes = symbols.map((entry) => entry.code)

  /* ---- equity rows on the bar grid ------------------------------------- */
  const equity = canonicalizeEquity(rawEquity, frame, addNote)
  if (equity === null) {
    return errorPayload('equity-invalid', 'artifacts/equity.csv 没有可用的资金曲线数据（equity 为空/非数值或时间无法匹配 K 线）')
  }

  /* ---- metrics --------------------------------------------------------- */
  const metricsRead = await readArtifact(runDir, 'artifacts/metrics.csv')
  let metricsTable: CsvTable | null = null
  if (metricsRead.status === 'ok') {
    try {
      metricsTable = parseCsv(metricsRead.text)
    } catch {
      addNote('artifacts/metrics.csv 无法解析，指标卡回退到 run_card.json')
    }
  } else if (metricsRead.status === 'missing') {
    addNote('缺少 artifacts/metrics.csv，指标卡回退到 run_card.json')
  } else {
    addNote(`artifacts/metrics.csv ${metricsRead.reason}，指标卡回退到 run_card.json`)
  }
  const metrics = readMetrics(metricsTable, card)

  /* ---- trades ---------------------------------------------------------- */
  const tradesRead = await readArtifact(runDir, 'artifacts/trades.csv')
  let tradesTable: CsvTable | null = null
  if (tradesRead.status === 'missing') {
    missing.push('artifacts/trades.csv')
  } else if (tradesRead.status === 'invalid') {
    addNote(`artifacts/trades.csv ${tradesRead.reason}，已忽略`)
  } else {
    try {
      tradesTable = parseCsv(tradesRead.text)
    } catch {
      addNote('artifacts/trades.csv 不是合法 CSV，已忽略')
    }
  }
  const trades = readTrades(tradesTable, frame, addNote)

  /* ---- target/actual weights joined by date ---------------------------- */
  const targetRead = await readArtifact(runDir, 'artifacts/target_positions.csv')
  const actualRead = await readArtifact(runDir, 'artifacts/positions.csv')
  let targetTable: CsvTable | null = null
  let actualTable: CsvTable | null = null
  if (targetRead.status === 'missing') missing.push('artifacts/target_positions.csv')
  else if (targetRead.status === 'invalid') addNote(`artifacts/target_positions.csv ${targetRead.reason}，已忽略`)
  else {
    try {
      targetTable = parseCsv(targetRead.text)
    } catch {
      addNote('artifacts/target_positions.csv 不是合法 CSV，已忽略')
    }
  }
  if (actualRead.status === 'missing') missing.push('artifacts/positions.csv')
  else if (actualRead.status === 'invalid') addNote(`artifacts/positions.csv ${actualRead.reason}，已忽略`)
  else {
    try {
      actualTable = parseCsv(actualRead.text)
    } catch {
      addNote('artifacts/positions.csv 不是合法 CSV，已忽略')
    }
  }
  const targetExtract = targetTable === null ? null : extractWeightTable(targetTable, symbolCodes, frame)
  const actualExtract = actualTable === null ? null : extractWeightTable(actualTable, symbolCodes, frame)
  for (const [label, extract] of [
    ['target_positions.csv', targetExtract],
    ['positions.csv', actualExtract],
  ] as const) {
    if (extract === null) continue
    if (extract.unmatched > 0) addNote(`${label} 有 ${extract.unmatched} 行时间无法匹配 K 线，已跳过`)
    if (extract.badCells > 0) addNote(`${label} 有 ${extract.badCells} 个权重单元格非数值，已按 0 处理`)
    if (extract.duplicates > 0) addNote(`${label} 有 ${extract.duplicates} 行重复时间，保留最后一条`)
  }
  if (targetExtract !== null && actualExtract !== null) {
    const targetDates = [...targetExtract.byTime.keys()]
    const actualDates = [...actualExtract.byTime.keys()]
    const sameDates =
      targetDates.length === actualDates.length && targetDates.every((date, index) => date === actualDates[index])
    if (!sameDates) {
      addNote(
        `target_positions.csv 与 positions.csv 的日期不一致（target ${targetDates.length} 天 / actual ${actualDates.length} 天），已按日期并集对齐，缺失补 0`,
      )
    }
  }
  const weightDates = [
    ...new Set([...(targetExtract?.byTime.keys() ?? []), ...(actualExtract?.byTime.keys() ?? [])]),
  ].sort(compareChartTime)
  const weightCodes = symbolCodes.filter(
    (code) => targetExtract?.columns.includes(code) || actualExtract?.columns.includes(code),
  )
  const targetRecord: Record<string, number[]> = {}
  const actualRecord: Record<string, number[]> = {}
  for (const code of weightCodes) {
    targetRecord[code] = weightDates.map((time) => targetExtract?.byTime.get(time)?.[code] ?? 0)
    actualRecord[code] = weightDates.map((time) => actualExtract?.byTime.get(time)?.[code] ?? 0)
  }
  const weights: ChartWeights = { dates: weightDates, actual: actualRecord, target: targetRecord }

  /* ---- rebalance + risk JSON ------------------------------------------- */
  let rebalanceJson: any = null
  const rebalanceRead = await readArtifact(runDir, 'artifacts/rebalance_notes.json')
  if (rebalanceRead.status === 'missing') {
    missing.push('artifacts/rebalance_notes.json')
  } else if (rebalanceRead.status === 'invalid') {
    addNote(`artifacts/rebalance_notes.json ${rebalanceRead.reason}，已忽略`)
  } else {
    const parsed = parseJsonText(rebalanceRead.text)
    if (parsed.ok) rebalanceJson = parsed.value
    else addNote('artifacts/rebalance_notes.json 不是合法 JSON，已忽略')
  }
  const rebalances = readRebalances(rebalanceJson, frame, addNote)

  let riskJson: any = null
  const riskRead = await readArtifact(runDir, 'artifacts/risk_xray.json')
  if (riskRead.status === 'missing') {
    missing.push('artifacts/risk_xray.json')
  } else if (riskRead.status === 'invalid') {
    addNote(`artifacts/risk_xray.json ${riskRead.reason}，已忽略`)
  } else {
    const parsed = parseJsonText(riskRead.text)
    if (parsed.ok) riskJson = parsed.value
    else addNote('artifacts/risk_xray.json 不是合法 JSON，已忽略')
  }

  /* ---- strategy source + indicator spec -------------------------------- */
  let strategy: string | null = null
  const strategyRead = await readArtifact(runDir, 'code/signal_engine.py')
  if (strategyRead.status === 'ok') {
    strategy = strategyRead.text
  } else {
    missing.push('code/signal_engine.py')
    if (strategyRead.status === 'invalid') addNote(`code/signal_engine.py ${strategyRead.reason}，已忽略`)
  }
  const analyzed = indicatorSpec(strategy)
  if (strategy !== null && typeof card?.reproducibility?.strategy_hash === 'string') {
    const hash = createHash('sha256').update(strategy, 'utf8').digest('hex')
    if (hash !== card.reproducibility.strategy_hash) {
      addNote('signal_engine.py 的 sha256 与 run_card 记录的 strategy_hash 不一致')
    }
  }

  // The plugin-owned sidecar wins over source inference when it declares
  // indicators. It is validated entry-by-entry: a bad drawing must not hide the
  // indicators or the rest of the chart.
  const barsBySymbol = new Map(symbols.map((entry) => [entry.code, entry.bars]))
  const defaultSymbol = symbolCodes.length === 1 ? symbolCodes[0] : undefined
  let declared: ChartSpecFile
  const specRead = await readArtifact(runDir, 'chart_spec.json')
  if (specRead.status === 'ok') {
    declared = parseChartSpecText(specRead.text)
  } else if (specRead.status === 'missing') {
    declared = { present: false, error: null, warnings: [], indicators: null, annotations: [], series: [] }
  } else {
    declared = { present: true, error: `chart_spec.json ${specRead.reason}`, warnings: [], indicators: null, annotations: [], series: [] }
  }
  let spec = analyzed.spec
  // Whether the chart kept the source-inferred/default spec (no usable
  // `chart_spec.json` indicators); only then do its warnings describe the chart.
  let usedSourceSpec = true
  const annotations: ChartAnnotation[] = []
  const customSeries: ChartCustomSeries[] = []
  if (declared.present) {
    if (declared.error !== null) addNote(declared.error)
    for (const warning of declared.warnings) addNote(warning)
    if (declared.indicators !== null) {
      usedSourceSpec = false
      spec = {
        mode: 'declared',
        indicators: declared.indicators,
        strategyFile: 'code/signal_engine.py',
        declaredIn: 'chart_spec.json',
      }
    }
    const parsedAnnotations = parseAnnotations(declared.annotations, barsBySymbol, defaultSymbol, {
      canonicalizeTime: (raw) => canonicalEventTime(frame, raw),
    })
    annotations.push(...parsedAnnotations.annotations)
    for (const note of parsedAnnotations.notes) addNote(note)
    const parsedSeries = parseSeries(declared.series, barsBySymbol, defaultSymbol)
    customSeries.push(...parsedSeries.series)
    for (const note of parsedSeries.notes) addNote(note)
  }
  // Source-inference warnings (unparsable CHART_INDICATORS, >8 inferred
  // indicators) describe only the fallback spec. When `chart_spec.json`
  // declares usable indicators — including an explicit empty list that means
  // "draw none" — the chart does not use that spec, so adding them would
  // mislabel a complete run as partial.
  if (usedSourceSpec) {
    for (const warning of analyzed.warnings) addNote(warning)
  }

  const warnings = runWarningList(card)
  const titleCodes = codes.length > 0 ? codes : symbolCodes
  const titleFallback = runKey.split('/').filter(Boolean).at(-1) ?? '回测'
  const run: ChartRunMeta = {
    key: runKey,
    title: titleCodes.join(' · ') || titleFallback,
    codes: titleCodes,
    start,
    evaluationStart,
    end,
    interval,
    source,
    initialCash,
    status,
    generatedAt: asString(card.generated_at) || null,
    warnings,
  }

  if (status !== '' && status !== 'unknown' && status !== 'success') {
    addNote(`state.json 状态：${status}`)
  }
  const quality: ChartQuality = {
    status: missing.length === 0 && notes.length === 0 ? 'ok' : 'partial',
    missing: missing.map((entry) => entry.replace(/^artifacts\//, '')),
    notes,
  }

  const payload: ChartPayload = {
    schema: CHART_SCHEMA_VERSION,
    ok: true,
    run,
    metrics,
    structured: readJsonCapped(card.structured_metrics),
    risk: readJsonCapped(riskJson),
    symbols,
    trades,
    weights,
    rebalances,
    equity,
    spec,
    annotations,
    series: customSeries,
    quality,
  }
  return payload
}
