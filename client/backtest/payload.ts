/**
 * Browser side of the chart data contract: address helpers, the one fetch, and
 * the runtime validator that keeps a malformed host response from turning into
 * a render-time TypeError.
 *
 * The URL is document-relative (`api/...`, no leading slash) so it keeps working
 * under a Web mount prefix and inside the Desktop shell carrier.
 */
import {
  CHART_RESOURCE_TYPE,
  CHART_ROUTE_RELATIVE,
  CHART_RUN_PARAM,
  CHART_SCHEMA_VERSION,
  type ChartAnchor,
  type ChartAnnotation,
  type ChartBar,
  type ChartErrorPayload,
  type ChartPayload,
  type ChartResult,
  type ChartTime,
  type ChartTrade,
} from '../../src/lib/chart/types.ts'
import { isChartTime } from './model.ts'

/** Client-side fetch budget; a hung host request resolves to a retryable error. */
export const CHART_FETCH_TIMEOUT_MS = 20_000

/** `dsh-resource://vibe-trading-backtest/run/<encoded run key>` */
export function resourceAddress(runKey: string): string {
  return `dsh-resource://${CHART_RESOURCE_TYPE}/run/${encodeURIComponent(runKey)}`
}

/** Address prefix the tab type claims. */
export const RESOURCE_PATTERN = `dsh-resource://${CHART_RESOURCE_TYPE}/**`

/** Recover the run key from a resource address, or null when foreign. */
export function runKeyFromAddress(address: string): string | null {
  const prefix = `dsh-resource://${CHART_RESOURCE_TYPE}/run/`
  if (typeof address !== 'string' || !address.startsWith(prefix)) return null
  try {
    const decoded = decodeURIComponent(address.slice(prefix.length)).trim()
    return decoded === '' ? null : decoded
  } catch {
    return null
  }
}

/** Run key from the tab navigation (address first, then the `run` param). */
export function runKeyFromNavigation(navigation: any): string {
  const address = typeof navigation?.address === 'string' ? navigation.address : ''
  const fromAddress = runKeyFromAddress(address)
  if (fromAddress !== null) return fromAddress
  const param = navigation?.params?.run
  return typeof param === 'string' ? param.trim() : ''
}

/**
 * Last two segments of a run key: enough to tell runs apart in a tab strip
 * while staying short (`session/run-1`, or the whole key for a 1–2 segment key).
 */
export function displayRunKey(runKey: string): string {
  const segments = runKey.split('/').filter((segment) => segment !== '')
  return segments.slice(-2).join('/') || runKey
}

/** Tab/title label shared by the resource type and the tab-title component. */
export function titleForRunKey(runKey: string | null | undefined): string {
  if (typeof runKey !== 'string' || runKey === '') return '回测'
  return `回测 · ${displayRunKey(runKey)}`
}

/** Display title for a resource address. */
export function titleFromAddress(address: string): string {
  return titleForRunKey(runKeyFromAddress(address))
}

/** Structured failure the panel can show and retry. */
export function errorResult(code: string, message: string): ChartErrorPayload {
  return { schema: CHART_SCHEMA_VERSION, ok: false, error: { code, message } }
}

function badResponse(message: string): ChartErrorPayload {
  return errorResult('bad-response', message)
}

class PayloadError extends Error {}

function fail(path: string, expected: string): never {
  throw new PayloadError(`响应字段 ${path} 非法（期望 ${expected}）`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail(path, '对象')
  return value
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, '数组')
  return value
}

function requireString(value: unknown, path: string, nonEmpty = false): string {
  if (typeof value !== 'string') fail(path, '字符串')
  if (nonEmpty && value.trim() === '') fail(path, '非空字符串')
  return value
}

function requireFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, '有限数字')
  return value
}

function optionalFiniteNumber(value: unknown, path: string): void {
  if (value === undefined || value === null) return
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, '有限数字或 null')
}

function requireTime(value: unknown, path: string): ChartTime {
  if (!isChartTime(value)) fail(path, '时间（日期字符串或 UTC epoch 秒）')
  return value
}

function requireStringArray(value: unknown, path: string): string[] {
  const list = requireArray(value, path)
  for (let index = 0; index < list.length; index += 1) requireString(list[index], `${path}[${index}]`)
  return list as string[]
}

function requireNumberList(value: unknown, path: string, allowNull = false): void {
  const list = requireArray(value, path)
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index]
    if (allowNull && entry === null) continue
    requireFiniteNumber(entry, `${path}[${index}]`)
  }
}

function requireTimeList(value: unknown, path: string): ChartTime[] {
  const list = requireArray(value, path)
  for (let index = 0; index < list.length; index += 1) requireTime(list[index], `${path}[${index}]`)
  return list as ChartTime[]
}

function requireAnchor(value: unknown, path: string): ChartAnchor {
  const anchor = requireRecord(value, path)
  requireTime(anchor.time, `${path}.time`)
  requireFiniteNumber(anchor.price, `${path}.price`)
  return anchor as unknown as ChartAnchor
}

const TONES = new Set(['accent', 'warn', 'success', 'muted'])
const LINE_STYLES = new Set(['solid', 'dashed', 'dotted'])
const ANNOTATION_ICONS = new Set(['arrowUp', 'arrowDown', 'circle', 'square', 'none'])
const INDICATOR_INPUTS = new Set(['close', 'open', 'high', 'low', 'volume', 'returns'])

function validateAnchor(anchor: unknown, path: string): void {
  requireAnchor(anchor, path)
}

function validateAnnotation(value: unknown, path: string): void {
  const annotation = requireRecord(value, path)
  requireString(annotation.symbol, `${path}.symbol`, true)
  if (annotation.label !== undefined) requireString(annotation.label, `${path}.label`)
  if (annotation.tone !== undefined && !TONES.has(String(annotation.tone))) fail(`${path}.tone`, 'accent|warn|success|muted')
  if (annotation.lineStyle !== undefined && !LINE_STYLES.has(String(annotation.lineStyle))) {
    fail(`${path}.lineStyle`, 'solid|dashed|dotted')
  }
  if (annotation.width !== undefined && annotation.width !== 1 && annotation.width !== 2) fail(`${path}.width`, '1 或 2')
  if (annotation.type === 'line') {
    if (annotation.mode === 'horizontal') {
      requireFiniteNumber(annotation.price, `${path}.price`)
    } else if (annotation.mode === 'vertical') {
      requireTime(annotation.time, `${path}.time`)
    } else if (annotation.mode === 'segment') {
      validateAnchor(annotation.from, `${path}.from`)
      validateAnchor(annotation.to, `${path}.to`)
      if (annotation.extend !== undefined && annotation.extend !== 'none' && annotation.extend !== 'right') {
        fail(`${path}.extend`, 'none|right')
      }
    } else {
      fail(`${path}.mode`, 'horizontal|vertical|segment')
    }
  } else if (annotation.type === 'box') {
    validateAnchor(annotation.from, `${path}.from`)
    validateAnchor(annotation.to, `${path}.to`)
  } else if (annotation.type === 'point') {
    requireTime(annotation.time, `${path}.time`)
    requireFiniteNumber(annotation.price, `${path}.price`)
    if (annotation.icon !== undefined && !ANNOTATION_ICONS.has(String(annotation.icon))) {
      fail(`${path}.icon`, 'arrowUp|arrowDown|circle|square|none')
    }
  } else {
    fail(`${path}.type`, 'line|box|point')
  }
}

function validateIndicatorInput(value: unknown, path: string): void {
  if (value === undefined) return
  if (typeof value === 'string') {
    if (!INDICATOR_INPUTS.has(value)) fail(path, 'close|open|high|low|volume|returns|{recipe,window}')
    return
  }
  if (!isRecord(value)) fail(path, 'close|open|high|low|volume|returns|{recipe,window}')
  if (value.recipe !== 'zscore_cumsum') fail(`${path}.recipe`, 'zscore_cumsum')
  requireFiniteNumber(value.window, `${path}.window`)
}

function validateIndicator(value: unknown, path: string, seenIds: Set<string>): void {
  const indicator = requireRecord(value, path)
  const id = requireString(indicator.id, `${path}.id`, true)
  if (seenIds.has(id)) fail(`${path}.id`, `唯一 id（重复 ${id}）`)
  seenIds.add(id)
  requireString(indicator.kind, `${path}.kind`, true)
  requireString(indicator.label, `${path}.label`)
  if (indicator.pane !== 'overlay' && indicator.pane !== 'separate') fail(`${path}.pane`, 'overlay|separate')
  if (indicator.window !== undefined) requireFiniteNumber(indicator.window, `${path}.window`)
  if (indicator.params !== undefined) {
    const params = requireRecord(indicator.params, `${path}.params`)
    for (const [key, raw] of Object.entries(params)) requireFiniteNumber(raw, `${path}.params.${key}`)
  }
  validateIndicatorInput(indicator.input, `${path}.input`)
  if (indicator.source !== undefined) requireString(indicator.source, `${path}.source`)
  if (indicator.approx !== undefined && typeof indicator.approx !== 'boolean') fail(`${path}.approx`, '布尔值')
  if (indicator.evidence !== undefined) {
    const evidence = requireRecord(indicator.evidence, `${path}.evidence`)
    requireFiniteNumber(evidence.line, `${path}.evidence.line`)
    requireString(evidence.text, `${path}.evidence.text`)
  }
}

function validateRun(value: unknown): void {
  const run = requireRecord(value, 'run')
  requireString(run.key, 'run.key')
  requireString(run.title, 'run.title')
  requireStringArray(run.codes, 'run.codes')
  requireString(run.start, 'run.start')
  requireString(run.end, 'run.end')
  requireString(run.interval, 'run.interval')
  requireString(run.source, 'run.source')
  requireString(run.status, 'run.status')
  requireStringArray(run.warnings, 'run.warnings')
}

function validateSymbols(value: unknown): void {
  const symbols = requireArray(value, 'symbols')
  const seenCodes = new Set<string>()
  for (let index = 0; index < symbols.length; index += 1) {
    const entry = requireRecord(symbols[index], `symbols[${index}]`)
    const code = requireString(entry.code, `symbols[${index}].code`, true)
    if (seenCodes.has(code)) fail(`symbols[${index}].code`, `唯一 symbol code（重复 ${code}）`)
    seenCodes.add(code)
    const bars = requireArray(entry.bars, `symbols[${index}].bars`)
    for (let cursor = 0; cursor < bars.length; cursor += 1) {
      const bar = bars[cursor]
      const path = `symbols[${index}].bars[${cursor}]`
      if (!Array.isArray(bar) || bar.length < 6) fail(path, 'OHLCV 数组（至少 6 项）')
      requireTime(bar[0], `${path}[0]`)
      for (let column = 1; column <= 5; column += 1) requireFiniteNumber(bar[column], `${path}[${column}]`)
    }
  }
}

function validateTrades(value: unknown): void {
  const trades = requireArray(value, 'trades')
  for (let index = 0; index < trades.length; index += 1) {
    const path = `trades[${index}]`
    const trade = requireRecord(trades[index], path)
    requireTime(trade.time, `${path}.time`)
    requireString(trade.code, `${path}.code`, true)
    if (trade.side !== 'buy' && trade.side !== 'sell') fail(`${path}.side`, 'buy|sell')
    optionalFiniteNumber(trade.price, `${path}.price`)
    optionalFiniteNumber(trade.qty, `${path}.qty`)
    optionalFiniteNumber(trade.pnl, `${path}.pnl`)
    // `returnPct` may be absent (e.g. an entry row or an older host); the table
    // renders it as `—` instead of inventing 0%.
    optionalFiniteNumber(trade.returnPct, `${path}.returnPct`)
    optionalFiniteNumber(trade.holdingBars, `${path}.holdingBars`)
    if (trade.event !== undefined) requireString(trade.event, `${path}.event`)
    if (trade.reason !== undefined) requireString(trade.reason, `${path}.reason`)
  }
}

function validateWeights(value: unknown): void {
  const weights = requireRecord(value, 'weights')
  requireTimeList(weights.dates, 'weights.dates')
  for (const side of ['actual', 'target'] as const) {
    const map = requireRecord(weights[side], `weights.${side}`)
    for (const [code, series] of Object.entries(map)) requireNumberList(series, `weights.${side}.${code}`)
  }
}

function validateRebalances(value: unknown): void {
  const rebalances = requireArray(value, 'rebalances')
  for (let index = 0; index < rebalances.length; index += 1) {
    const path = `rebalances[${index}]`
    const rebalance = requireRecord(rebalances[index], path)
    requireTime(rebalance.date, `${path}.date`)
    optionalFiniteNumber(rebalance.turnover, `${path}.turnover`)
    for (const side of ['entries', 'exits'] as const) {
      const list = requireArray(rebalance[side], `${path}.${side}`)
      for (let cursor = 0; cursor < list.length; cursor += 1) {
        const item = requireRecord(list[cursor], `${path}.${side}[${cursor}]`)
        requireString(item.code, `${path}.${side}[${cursor}].code`, true)
        requireFiniteNumber(item.weight, `${path}.${side}[${cursor}].weight`)
      }
    }
    if (rebalance.topMoves !== undefined) {
      const moves = requireArray(rebalance.topMoves, `${path}.topMoves`)
      for (let cursor = 0; cursor < moves.length; cursor += 1) {
        const move = requireRecord(moves[cursor], `${path}.topMoves[${cursor}]`)
        requireString(move.code, `${path}.topMoves[${cursor}].code`, true)
        optionalFiniteNumber(move.from, `${path}.topMoves[${cursor}].from`)
        optionalFiniteNumber(move.to, `${path}.topMoves[${cursor}].to`)
        optionalFiniteNumber(move.delta, `${path}.topMoves[${cursor}].delta`)
      }
    }
  }
}

function validateEquity(value: unknown): void {
  const equity = requireRecord(value, 'equity')
  const dates = requireTimeList(equity.dates, 'equity.dates')
  requireNumberList(equity.equity, 'equity.equity', true)
  requireNumberList(equity.drawdown, 'equity.drawdown', true)
  const values = equity.equity as unknown[]
  const drawdown = equity.drawdown as unknown[]
  if (values.length !== dates.length) fail('equity.equity', `与 equity.dates 等长（${dates.length}）`)
  if (drawdown.length !== dates.length) fail('equity.drawdown', `与 equity.dates 等长（${dates.length}）`)
  requireNumberList(equity.benchmark, 'equity.benchmark', true)
  if ((equity.benchmark as unknown[]).length !== dates.length) {
    fail('equity.benchmark', `与 equity.dates 等长（${dates.length}）`)
  }
  if (equity.ret !== undefined) requireNumberList(equity.ret, 'equity.ret', true)
  if (equity.activeRet !== undefined) requireNumberList(equity.activeRet, 'equity.activeRet', true)
}

function validateSpec(value: unknown): void {
  const spec = requireRecord(value, 'spec')
  requireString(spec.mode, 'spec.mode', true)
  const indicators = requireArray(spec.indicators, 'spec.indicators')
  const seenIds = new Set<string>()
  for (let index = 0; index < indicators.length; index += 1) {
    validateIndicator(indicators[index], `spec.indicators[${index}]`, seenIds)
  }
}

function validateAnnotations(value: unknown): void {
  const annotations = requireArray(value, 'annotations')
  for (let index = 0; index < annotations.length; index += 1) validateAnnotation(annotations[index], `annotations[${index}]`)
}

function validateSeries(value: unknown): void {
  const series = requireArray(value, 'series')
  for (let index = 0; index < series.length; index += 1) {
    const path = `series[${index}]`
    const entry = requireRecord(series[index], path)
    requireString(entry.id, `${path}.id`, true)
    requireString(entry.label, `${path}.label`)
    requireString(entry.symbol, `${path}.symbol`, true)
    const points = requireArray(entry.points, `${path}.points`)
    for (let cursor = 0; cursor < points.length; cursor += 1) {
      const point = requireRecord(points[cursor], `${path}.points[${cursor}]`)
      requireTime(point.time, `${path}.points[${cursor}].time`)
      requireFiniteNumber(point.value, `${path}.points[${cursor}].value`)
    }
  }
}

function validateQuality(value: unknown): void {
  const quality = requireRecord(value, 'quality')
  requireString(quality.status, 'quality.status', true)
  requireStringArray(quality.missing, 'quality.missing')
  requireStringArray(quality.notes, 'quality.notes')
}

function validateSuccessPayload(payload: Record<string, unknown>): void {
  validateRun(payload.run)
  requireRecord(payload.metrics, 'metrics')
  validateSymbols(payload.symbols)
  validateTrades(payload.trades)
  validateWeights(payload.weights)
  validateRebalances(payload.rebalances)
  validateEquity(payload.equity)
  validateSpec(payload.spec)
  validateAnnotations(payload.annotations)
  validateSeries(payload.series)
  validateQuality(payload.quality)
  validateTimeAxis(payload)
}

/**
 * The canonical contract uses one representation for every chart time in a
 * payload (daily `YYYY-MM-DD` strings or intraday UTC epoch seconds). Mixing
 * them would make lightweight-charts' shared time axis reject data at draw
 * time, so reject it as a host contract violation up front.
 */
function validateTimeAxis(payload: Record<string, unknown>): void {
  let numeric = false
  let text = false
  const visit = (value: unknown): void => {
    if (typeof value === 'number') numeric = true
    else if (typeof value === 'string') text = true
  }
  for (const entry of payload.symbols as Array<{ bars: ChartBar[] }>) {
    for (const bar of entry.bars) visit(bar[0])
  }
  for (const value of (payload.equity as { dates: ChartTime[] }).dates) visit(value)
  for (const trade of payload.trades as ChartTrade[]) visit(trade.time)
  for (const rebalance of payload.rebalances as Array<{ date: ChartTime }>) visit(rebalance.date)
  for (const value of (payload.weights as { dates: ChartTime[] }).dates) visit(value)
  for (const annotation of payload.annotations as ChartAnnotation[]) {
    visit((annotation as any).time)
    visit((annotation as any).from?.time)
    visit((annotation as any).to?.time)
  }
  for (const entry of payload.series as Array<{ points: Array<{ time: ChartTime }> }>) {
    for (const point of entry.points) visit(point.time)
  }
  if (numeric && text) {
    fail('时间轴', '统一使用日期字符串（日线）或 UTC epoch 秒（日内），不能混用')
  }
}

/**
 * Validate a decoded JSON response. Host error payloads keep their code and
 * message; anything with a wrong schema, a missing critical array/object or an
 * invalid field collapses to one retryable `bad-response`.
 */
export function validateChartResult(value: unknown, httpOk = true): ChartResult {
  try {
    if (!isRecord(value)) return badResponse('宿主响应不是 JSON 对象')
    if (value.schema !== CHART_SCHEMA_VERSION) {
      return badResponse(`响应 schema 不受支持（期望 ${CHART_SCHEMA_VERSION}，收到 ${String(value.schema)}）`)
    }
    if (typeof value.ok !== 'boolean') return badResponse('响应缺少布尔字段 ok')
    if (!value.ok) {
      if (!isRecord(value.error)) return badResponse('失败响应缺少 error 对象')
      const code = typeof value.error.code === 'string' && value.error.code !== '' ? value.error.code : null
      const message = typeof value.error.message === 'string' ? value.error.message : null
      if (code === null || message === null) return badResponse('失败响应的 error 形状不合法')
      return { schema: CHART_SCHEMA_VERSION, ok: false, error: { code, message } }
    }
    if (!httpOk) return badResponse('宿主返回了失败 HTTP 状态但响应体标记成功')
    validateSuccessPayload(value)
    return value as unknown as ChartPayload
  } catch (error) {
    if (error instanceof PayloadError) return badResponse(error.message)
    const message = error instanceof Error ? error.message : String(error)
    return badResponse(`响应校验失败：${message}`)
  }
}

/** Parse response text into a validated result (non-JSON becomes `bad-response`). */
export function parseChartResult(
  text: string,
  init: number | { status?: number; ok?: boolean } = 200,
): ChartResult {
  const status = typeof init === 'number' ? init : (init.status ?? 200)
  const httpOk = typeof init === 'number' ? status >= 200 && status < 300 : (init.ok ?? (status >= 200 && status < 300))
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return badResponse(`宿主返回了非 JSON 响应（HTTP ${status}）`)
  }
  return validateChartResult(parsed, httpOk)
}

function responseStatus(response: any): number {
  return typeof response?.status === 'number' ? response.status : 200
}

function responseOk(response: any): boolean {
  if (typeof response?.ok === 'boolean') return response.ok
  const status = responseStatus(response)
  return status >= 200 && status < 300
}

function describeError(error: unknown): string {
  if (error !== null && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    const message = (error as { message: string }).message
    if (message !== '') return message
  }
  return String(error)
}

function timeoutText(timeoutMs: number): string {
  if (timeoutMs >= 1000) return `${Math.round(timeoutMs / 1000)} 秒`
  return `${timeoutMs} 毫秒`
}

function timeoutResult(timeoutMs: number): ChartErrorPayload {
  return errorResult('timeout', `读取回测超时（${timeoutText(timeoutMs)}），请重试`)
}

function abortError(): Error {
  if (typeof DOMException === 'function') return new DOMException('回测请求已取消', 'AbortError')
  const error = new Error('回测请求已取消')
  error.name = 'AbortError'
  return error
}

/**
 * Fetch and validate the host payload for one run.
 *
 * A caller abort (unmount / superseded request) propagates as an `AbortError`
 * so the panel ignores it; a timeout or transport failure resolves to a
 * structured retryable error instead of throwing a TypeError at render time.
 */
export async function fetchChartPayload(
  runKey: string,
  signal?: AbortSignal,
  timeoutMs = CHART_FETCH_TIMEOUT_MS,
): Promise<ChartResult> {
  const controller = new AbortController()
  let timedOut = false
  const abortFromCaller = (): void => controller.abort()
  if (signal !== undefined) {
    if (signal.aborted) throw abortError()
    signal.addEventListener('abort', abortFromCaller, { once: true })
  }
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, Math.max(1, timeoutMs))
  try {
    const response = await fetch(`${CHART_ROUTE_RELATIVE}?${CHART_RUN_PARAM}=${encodeURIComponent(runKey)}`, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
    })
    if (signal?.aborted) throw abortError()
    if (typeof response?.text !== 'function') return badResponse('宿主响应缺少文本内容')
    if (timedOut) return timeoutResult(timeoutMs)
    let text: string
    try {
      text = await response.text()
    } catch (error) {
      if (signal?.aborted) throw error
      if (timedOut) return timeoutResult(timeoutMs)
      return badResponse(`读取宿主响应失败：${describeError(error)}`)
    }
    if (signal?.aborted) throw abortError()
    if (timedOut) return timeoutResult(timeoutMs)
    return parseChartResult(text, { status: responseStatus(response), ok: responseOk(response) })
  } catch (error) {
    if (signal?.aborted) throw error
    if (timedOut) return timeoutResult(timeoutMs)
    return errorResult('network', `无法读取回测：${describeError(error)}`)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}
