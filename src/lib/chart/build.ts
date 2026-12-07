/**
 * Build the chart payload for one backtest run directory.
 *
 * This is the plugin's own data API over Vibe-Trading artifacts: it reads the
 * documented files (`config.json`, `run_card.json`, `artifacts/*.csv|json`) and
 * never imports or monkey-patches the upstream package. A run that cannot be
 * parsed returns `ok:false` with a user-facing reason, so the chart tab can show
 * exactly what is wrong instead of a blank canvas.
 */
import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import path from 'node:path'

import { resolveRuntimeHome } from '../worker.js'
import { analyzeStrategySource } from './spec.js'
import { readChartSpec } from './declaration.js'
import { parseAnnotations } from './annotations.js'
import { parseSeries } from './series.js'
import { resolveRunDir } from './run-key.js'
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
  type ChartTrade,
  type ChartWeights,
} from './types.js'

const MAX_BARS_PER_SYMBOL = 20_000
const MAX_TRADES = 5_000
const MAX_REBALANCES = 500
const MAX_METRIC_KEYS = 80
const OPTIONAL_ARTIFACTS = [
  'artifacts/trades.csv',
  'artifacts/positions.csv',
  'artifacts/target_positions.csv',
  'artifacts/rebalance_notes.json',
  'artifacts/risk_xray.json',
  'code/signal_engine.py',
] as const

const CACHE_LIMIT = 8
const CACHE = new Map<string, { signature: string; result: ChartResult }>()

/** Resolve the runs root the same way the worker does (explicit setting or runtime home). */
export function resolveRunsRoot(cfg: any, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = cfg?.worker?.allowedRunRoots
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    const first = explicit
      .split(/[,;]/)
      .map((entry) => entry.trim())
      .find((entry) => entry !== '')
    if (first !== undefined) return path.resolve(first)
  }
  return path.join(resolveRuntimeHome(cfg, env), 'runs')
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fsp.readFile(file, 'utf8')
  } catch {
    return null
  }
}

async function readJson(file: string): Promise<any | null> {
  const text = await readText(file)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function readCsv(file: string): Promise<CsvTable | null> {
  const text = await readText(file)
  if (text === null) return null
  try {
    return parseCsv(text)
  } catch {
    return null
  }
}

function clampArray<T>(values: T[], length: number, fallback: T): T[] {
  if (values.length === length) return values
  if (values.length > length) return values.slice(0, length)
  return [...values, ...Array.from({ length: length - values.length }, () => fallback)]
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
  if (cardMetrics !== null && typeof cardMetrics === 'object' && !Array.isArray(cardMetrics)) {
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

function readEquity(table: CsvTable | null): ChartEquity | null {
  if (table === null || table.rows.length === 0) return null
  const dates = timeColumn(table).map((value) => value.trim())
  const equity = numberColumn(table, 'equity')
  if (dates.length === 0 || equity.length !== dates.length || equity.every((value) => value === null)) return null
  const drawdown = clampArray(numberColumn(table, 'drawdown'), dates.length, 0)
  const benchmark = clampArray(numberColumn(table, 'benchmark_equity'), dates.length, null)
  const ret = clampArray(numberColumn(table, 'ret'), dates.length, null)
  const activeRet = clampArray(numberColumn(table, 'active_ret'), dates.length, null)
  return {
    dates,
    equity: equity.map((value) => value ?? 0),
    drawdown: drawdown.map((value) => value ?? 0),
    benchmark,
    ret,
    activeRet,
  }
}

function readBars(table: CsvTable | null): ChartBar[] | null {
  if (table === null || table.rows.length === 0) return null
  const times = timeColumn(table)
  const open = numberColumn(table, 'open')
  const high = numberColumn(table, 'high')
  const low = numberColumn(table, 'low')
  const close = numberColumn(table, 'close')
  const volume = numberColumn(table, 'volume')
  if (times.length === 0 || close.length !== times.length) return null
  const bars: ChartBar[] = []
  for (let index = 0; index < times.length && bars.length < MAX_BARS_PER_SYMBOL; index += 1) {
    const time = times[index]!.trim()
    const c = close[index]
    if (time === '' || c === null) continue
    bars.push([
      time,
      open[index] ?? c,
      high[index] ?? c,
      low[index] ?? c,
      c,
      volume[index] ?? 0,
    ])
  }
  return bars.length > 0 ? bars : null
}

function readWeights(table: CsvTable | null, codes: string[]): ChartWeights {
  if (table === null || table.rows.length === 0) return { dates: [], actual: {}, target: {} }
  const dates = timeColumn(table).map((value) => value.trim())
  const actual: Record<string, number[]> = {}
  for (const code of codes) {
    if (columnIndex(table, code) < 0) continue
    actual[code] = clampArray(numberColumn(table, code), dates.length, null).map((value) => value ?? 0)
  }
  return { dates, actual, target: {} }
}

function readTrades(table: CsvTable | null): ChartTrade[] {
  if (table === null) return []
  const times = timeColumn(table)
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
  for (let index = 0; index < times.length && trades.length < MAX_TRADES; index += 1) {
    const time = times[index]!.trim()
    const side = (sides[index] ?? '').trim().toLowerCase()
    if (time === '' || (side !== 'buy' && side !== 'sell')) continue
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
  return trades
}

function readRebalances(value: any): ChartRebalance[] {
  const source = Array.isArray(value) ? value : value?.rebalances
  if (!Array.isArray(source)) return []
  const rebalances: ChartRebalance[] = []
  for (const entry of source.slice(0, MAX_REBALANCES)) {
    if (entry === null || typeof entry !== 'object') continue
    const date = asString((entry as any).date).trim()
    if (date === '') continue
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
    rebalances.push({
      date,
      turnover: asNumber((entry as any).turnover),
      entries: side((entry as any).entries),
      exits: side((entry as any).exits),
      ...(moves.length > 0 ? { topMoves: moves } : {}),
    })
  }
  return rebalances
}

function readJsonCapped(value: any, depth = 0): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value.slice(0, 500)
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

async function signatureOf(dir: string): Promise<string> {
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
  for (const relative of files) {
    try {
      const stat = await fsp.stat(path.join(dir, relative))
      parts.push(`${relative}:${stat.mtimeMs}:${stat.size}`)
    } catch {
      parts.push(`${relative}:missing`)
    }
  }
  return parts.join('|')
}

function errorPayload(code: string, message: string): ChartResult {
  return { schema: CHART_SCHEMA_VERSION, ok: false, error: { code, message } }
}

function indicatorSpec(strategy: string | null): ReturnType<typeof analyzeStrategySource> {
  if (strategy === null) {
    return analyzeStrategySource('', { strategyFile: null, defaults: true })
  }
  return analyzeStrategySource(strategy, { strategyFile: 'code/signal_engine.py', defaults: true })
}

/**
 * Read one run directory and normalize it into the chart payload.
 *
 * @param runsRoot - absolute runs root (validated keys resolve beneath it).
 * @param runKey - `/`-separated path relative to the runs root.
 */
export async function buildChartPayload(runsRoot: string, runKey: string): Promise<ChartResult> {
  const dir = resolveRunDir(runsRoot, runKey)
  if (dir === null) return errorPayload('invalid-run', '回测标识不合法')

  let directory: Awaited<ReturnType<typeof fsp.stat>>
  try {
    directory = await fsp.stat(dir)
  } catch {
    return errorPayload('run-not-found', `找不到回测目录：${runKey}`)
  }
  if (!directory.isDirectory()) return errorPayload('run-not-found', `回测目录不存在：${runKey}`)

  const signature = await signatureOf(dir)
  const cacheKey = `${runsRoot}|${runKey}`
  const cached = CACHE.get(cacheKey)
  if (cached !== undefined && cached.signature === signature) return cached.result
  const result = await readRun(dir, runKey)
  if (CACHE.size >= CACHE_LIMIT) {
    const oldest = CACHE.keys().next().value
    if (oldest !== undefined) CACHE.delete(oldest)
  }
  CACHE.set(cacheKey, { signature, result })
  return result
}

async function readRun(dir: string, runKey: string): Promise<ChartResult> {
  const card = await readJson(path.join(dir, 'run_card.json'))
  if (card === null) {
    return errorPayload('run-card-missing', '回测缺少 run_card.json（可能未完成或产物被移动），无法解析')
  }

  const notes: string[] = []
  const missing: string[] = []
  const runDir = asString(card?.run_dir).trim()
  if (runDir !== '' && path.resolve(runDir) !== path.resolve(dir)) {
    notes.push(`run_card.json 的 run_dir 指向 ${runDir}，与当前目录不一致`)
  }

  const config = (await readJson(path.join(dir, 'config.json'))) ?? {}
  const state = (await readJson(path.join(dir, 'state.json'))) ?? {}
  const backtest = card?.backtest ?? {}
  const codes = stringList(backtest?.codes ?? config?.codes, 32)
  const start = asString(backtest?.start_date ?? config?.start_date)
  const end = asString(backtest?.end_date ?? config?.end_date)
  const evaluationStart = asString(config?.evaluation_start_date ?? backtest?.evaluation_start_date) || null
  const interval = asString(backtest?.interval ?? config?.interval, '1D')
  const source = asString(backtest?.source ?? config?.source, 'unknown')
  const initialCash = asNumber(backtest?.initial_cash ?? config?.initial_cash)
  const status = asString(state?.status, 'unknown')

  const equityTable = await readCsv(path.join(dir, 'artifacts/equity.csv'))
  if (equityTable === null) {
    missing.push('artifacts/equity.csv')
    return errorPayload('equity-missing', '回测缺少 artifacts/equity.csv，无法绘制资金曲线')
  }
  const equity = readEquity(equityTable)
  if (equity === null) {
    return errorPayload('equity-invalid', 'artifacts/equity.csv 无法解析（缺少 timestamp/equity 列）')
  }

  const metricsTable = await readCsv(path.join(dir, 'artifacts/metrics.csv'))
  if (metricsTable === null) notes.push('缺少 artifacts/metrics.csv，指标卡回退到 run_card.json')
  const metrics = readMetrics(metricsTable, card)

  const ohlcvNames = await fsp
    .readdir(path.join(dir, 'artifacts'))
    .then((names) => names.filter((name) => /^ohlcv_.+\.csv$/i.test(name)).sort())
    .catch(() => [] as string[])
  if (ohlcvNames.length === 0) {
    missing.push('artifacts/ohlcv_*.csv')
    return errorPayload('ohlcv-missing', '回测缺少 artifacts/ohlcv_*.csv，无法绘制 K 线')
  }
  const orderedCodes = [...codes, ...ohlcvNames.map((name) => name.replace(/^ohlcv_/i, '').replace(/\.csv$/i, ''))]
    .filter((code, index, all) => code !== '' && all.indexOf(code) === index)
  const symbols: Array<{ code: string; bars: ChartBar[] }> = []
  for (const code of orderedCodes) {
    const table = await readCsv(path.join(dir, `artifacts/ohlcv_${code}.csv`))
    const bars = readBars(table)
    if (bars !== null) symbols.push({ code, bars })
  }
  if (symbols.length === 0) {
    return errorPayload('ohlcv-invalid', 'artifacts/ohlcv_*.csv 无法解析（缺少 trade_date/open/high/low/close 列）')
  }
  const symbolCodes = symbols.map((entry) => entry.code)

  const tradesTable = await readCsv(path.join(dir, 'artifacts/trades.csv'))
  if (tradesTable === null) missing.push('artifacts/trades.csv')
  const trades = readTrades(tradesTable)

  const targetTable = await readCsv(path.join(dir, 'artifacts/target_positions.csv'))
  const actualTable = await readCsv(path.join(dir, 'artifacts/positions.csv'))
  if (targetTable === null) missing.push('artifacts/target_positions.csv')
  if (actualTable === null) missing.push('artifacts/positions.csv')
  const target = readWeights(targetTable, symbolCodes)
  const actual = readWeights(actualTable, symbolCodes)
  const weights: ChartWeights = {
    dates: target.dates.length > 0 ? target.dates : actual.dates,
    actual: actual.actual,
    target: target.actual,
  }

  const rebalanceJson = await readJson(path.join(dir, 'artifacts/rebalance_notes.json'))
  if (rebalanceJson === null) missing.push('artifacts/rebalance_notes.json')
  const rebalances = readRebalances(rebalanceJson)

  const riskJson = await readJson(path.join(dir, 'artifacts/risk_xray.json'))
  if (riskJson === null) missing.push('artifacts/risk_xray.json')

  const strategy = await readText(path.join(dir, 'code/signal_engine.py'))
  if (strategy === null) missing.push('code/signal_engine.py')
  const analyzed = indicatorSpec(strategy)
  if (strategy !== null && typeof card?.reproducibility?.strategy_hash === 'string') {
    const hash = createHash('sha256').update(strategy, 'utf8').digest('hex')
    if (hash !== card.reproducibility.strategy_hash) {
      notes.push('signal_engine.py 的 sha256 与 run_card 记录的 strategy_hash 不一致')
    }
  }

  // The plugin-owned sidecar wins over source inference when it declares
  // indicators. It is validated entry-by-entry: a bad drawing must not hide the
  // indicators or the rest of the chart.
  const barsBySymbol = new Map(symbols.map((entry) => [entry.code, entry.bars]))
  const defaultSymbol = symbolCodes.length === 1 ? symbolCodes[0] : undefined
  const declared = await readChartSpec(dir)
  let spec = analyzed.spec
  const annotations: ChartAnnotation[] = []
  const customSeries: ChartCustomSeries[] = []
  if (declared.present) {
    if (declared.error !== null) notes.push(declared.error)
    notes.push(...declared.warnings)
    if (declared.indicators !== null) {
      spec = {
        mode: 'declared',
        indicators: declared.indicators,
        strategyFile: 'code/signal_engine.py',
        declaredIn: 'chart_spec.json',
      }
    }
    const parsedAnnotations = parseAnnotations(declared.annotations, barsBySymbol, defaultSymbol)
    annotations.push(...parsedAnnotations.annotations)
    notes.push(...parsedAnnotations.notes)
    const parsedSeries = parseSeries(declared.series, barsBySymbol, defaultSymbol)
    customSeries.push(...parsedSeries.series)
    notes.push(...parsedSeries.notes)
  }

  const warnings = runWarningList(card)
  const titleCodes = codes.length > 0 ? codes : symbolCodes
  const run: ChartRunMeta = {
    key: runKey,
    title: titleCodes.join(' · ') || path.basename(dir),
    codes: titleCodes,
    start,
    evaluationStart,
    end,
    interval,
    source,
    initialCash,
    status,
    generatedAt: asString(card?.generated_at) || null,
    warnings,
  }

  if (status !== '' && status !== 'unknown' && status !== 'success') {
    notes.push(`state.json 状态：${status}`)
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
    structured: readJsonCapped(card?.structured_metrics),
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
