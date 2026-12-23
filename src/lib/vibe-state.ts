/**
 * Client-visible state for the Web GUI: the composer chip and the per-turn gate
 * footer.
 *
 * Values are derived from the durable session log, not from plugin memory:
 * - activation comes from dedicated mode records (legacy `/vibe-trading on|off`
 *   command events only for sessions that predate those records);
 * - the gate footer prefers the answer gate's ignorable plugin record
 *   (`plugin:dsh-vibe-trading/gate`), which carries the figure details without
 *   entering the model-visible surface;
 * - older sessions and hosts without the experimental plugin-record bridge fall
 *   back to parsing the disclosure `user/message` the gate steers.
 *
 * Deriving from the log keeps both views correct across Session switching and
 * page reloads. It also means the footer never rewrites the assistant message:
 * the text stays exactly as recorded, so prefix caching is untouched.
 *
 * The projection service only calls `parse()` on `stateSchema`/`viewSchema`, so
 * the plugin passes a dependency-free identity schema instead of pulling `zod`
 * into a package that ships no runtime dependencies.
 */
import path from 'node:path'
import { gateRecordOf } from './gate-record.js'
import { modeRecordOf } from './session-mode.js'
import { runKeyOf } from './chart/run-key.js'
// Re-exported so callers/tests that looked for the projection helper here keep
// working; the implementation lives beside the other run-key rules.
export { runKeyOf }
export const VIBE_PROJECTION_KEY = 'vibeTrading'

/** One failed/undeclared figure as the footer panel shows it. */
export interface VibeGateDetail {
  value: string
  context: string
  reason: string
}

/** Gate outcome for one turn. */
export interface VibeGateState {
  unverified: number
  details?: VibeGateDetail[]
  passed?: number
  passedValues?: string[]
  suppressed?: number
  suppressedRules?: { rule: string; count: number }[]
}

/** The headline metrics shown next to a turn's backtest link. */
export interface VibeBacktestMetrics {
  totalReturn?: number
  annualReturn?: number
  maxDrawdown?: number
  sharpe?: number
}

/** One backtest run observed in a turn (the chart link's data source). */
export interface VibeBacktestRef {
  /** Run directory relative to the runs root (`/`-separated); the chart route's key. */
  run: string
  /** Display name: the run id or the strategy's symbol list. */
  title?: string
  /** `called` until its tool/result settles the outcome. */
  status: 'called' | 'ok' | 'error'
  codes?: string[]
  metrics?: VibeBacktestMetrics
}

/** Highest command intent seen in the log for this plugin, or null before any. */
export interface VibeTradingState {
  requested: 'on' | 'off' | null
  /**
   * Last dedicated mode record ('on' | 'off'), or null before any exists.
   * Once present it overrides the legacy command-derived `requested`; commands
   * only stay readable as a fallback for sessions written before the switch.
   */
  mode: 'on' | 'off' | null
  /** Turn whose events are currently being folded. */
  currentTurn: number | null
  /** Per-turn gate outcome keyed by turn number (string); culled to recent turns. */
  gate: Record<string, VibeGateState>
  /** Per-turn backtest runs keyed by turn number (string); culled to recent turns. */
  backtests: Record<string, VibeBacktestRef[]>
  /** In-flight `backtest` calls: callId → turn/run, cleared when the result arrives. */
  calls: Record<string, { turn: number; run: string }>
}

const identitySchema = { parse: (value: any) => value }

const COMMAND_NAME = 'vibe-trading'
const MAX_TRACKED_TURNS = 20

/** First word of the recorded command input (`args` on `command/run`). */
function firstWord(args: any): string {
  return String(args ?? '').trim().toLowerCase().split(/\s+/)[0] ?? ''
}

/** Concatenated text blocks of a message payload, if any. */
function messageText(data: any): string {
  const content = data?.content ?? data?.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block: any) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block: any) => block.text)
    .join('\n')
    .trim()
}

/**
 * Whether a `user/message` event is the answer gate's own steer.
 *
 * Steered messages are recorded with `source.kind === 'user'`; compaction
 * checkpoints (`compact-checkpoint`) and other injected context also arrive as
 * user messages and may quote the disclosure text wholesale. Treating those as
 * gate outcomes would paint a panel into a turn that never ran the gate, so the
 * source is checked first and the body must start with the disclosure header
 * (a real steer is exactly that message, never a quotation of it).
 */
function isGateSteer(data: any): boolean {
  if (data?.source?.kind !== 'user') return false
  const text = messageText(data)
  return text.startsWith('本次回答有') || /^注意：上一版回答/.test(text)
}

/**
 * The answer gate's disclosure steer. Keeping these markers in one place means
 * the projection follows the text the model is actually shown.
 */
export function disclosureTurnCount(text: string): number | null {
  const parsed = disclosureTurnState(text)
  return parsed ? parsed.unverified : null
}

/**
 * Parse the disclosure message into the footer panel's data.
 *
 * Recognized shape (see verify.ts buildDisclosure):
 *   `本次回答有 2 处数字没有通过核实…`
 *   `- 未核实 0.62 ｜ 上下文：… ｜ 原因：no_evidence`
 *   `- 已核实 7 项：0.666、0.646`
 *   `- 自动豁免 3 项（versions 2、urls 1）`
 */
export function disclosureTurnState(text: string): VibeGateState | null {
  const body = String(text ?? '')
  const header = body.match(/本次回答有\s*(\d+)\s*处/)
  if (!header) {
    if (/上一版回答中的部分数字没有通过核实|部分数字未能核实/.test(body)) {
      return { unverified: 1 }
    }
    return null
  }
  const state: VibeGateState = { unverified: Number(header[1]) }
  const details: VibeGateDetail[] = []
  for (const line of body.split('\n')) {
    const detail = line.match(/^-\s*未核实\s+(.+?)\s*｜\s*上下文：(.+?)\s*｜\s*原因：(.+?)\s*$/)
    if (detail) {
      details.push({ value: detail[1].trim(), context: detail[2].trim(), reason: detail[3].trim() })
      continue
    }
    const passed = line.match(/^-\s*已核实\s+(\d+)\s*项(?:\s*：(.+))?$/)
    if (passed) {
      state.passed = Number(passed[1])
      if (passed[2]) {
        state.passedValues = passed[2]
          .split(/[、,，]/)
          .map((value) => value.trim())
          .filter(Boolean)
      }
      continue
    }
    const exempted = line.match(/^-\s*自动豁免\s+(\d+)\s*项(?:\s*（(.+)）)?$/)
    if (exempted) {
      state.suppressed = Number(exempted[1])
      if (exempted[2]) {
        state.suppressedRules = exempted[2]
          .split(/[、,，]/)
          .map((entry) => entry.trim())
          .filter(Boolean)
          .map((entry) => {
            const parts = entry.split(/\s+/)
            return { rule: parts[0], count: Number(parts[1] ?? 0) || 0 }
          })
      }
    }
  }
  if (details.length) state.details = details
  return state
}

/** Keep only the most recent turns so the projection stays bounded. */
function pruneGate(gate: Record<string, VibeGateState>): Record<string, VibeGateState> {
  const turns = Object.keys(gate)
    .map((key) => Number(key))
    .filter((turn) => Number.isFinite(turn))
    .sort((a, b) => a - b)
  if (turns.length <= MAX_TRACKED_TURNS) return gate
  const keep = new Set(turns.slice(-MAX_TRACKED_TURNS).map((turn) => String(turn)))
  const next: Record<string, VibeGateState> = {}
  for (const key of Object.keys(gate)) if (keep.has(key)) next[key] = gate[key]
  return next
}

/**
 * Merge one gate observation for a turn. Later observations refine the same
 * turn: the plugin record supplies details and summaries, while the disclosure
 * text supplies the count for older sessions. Neither may lower the count, and
 * the returned state keeps the projection contract's reference-equality signal.
 */
function mergeGate(state: VibeTradingState, key: string, patch: Partial<VibeGateState>): VibeTradingState {
  const existing = state.gate[key]
  const next: VibeGateState = { ...existing }
  next.unverified = Math.max(existing?.unverified ?? 0, Number(patch.unverified ?? 0) || 0)
  if (patch.details !== undefined) next.details = patch.details
  if (patch.passed !== undefined) next.passed = patch.passed
  if (patch.passedValues !== undefined) next.passedValues = patch.passedValues
  if (patch.suppressed !== undefined) next.suppressed = patch.suppressed
  if (patch.suppressedRules !== undefined) next.suppressedRules = patch.suppressedRules
  if (existing && JSON.stringify(existing) === JSON.stringify(next)) return state
  return { ...state, gate: pruneGate({ ...state.gate, [key]: next }) }
}

/** Keep only the most recent turns so the backtest index stays bounded. */
function pruneBacktests(
  backtests: Record<string, VibeBacktestRef[]>,
  keepTurns: Set<string>,
): Record<string, VibeBacktestRef[]> {
  const next: Record<string, VibeBacktestRef[]> = {}
  for (const key of Object.keys(backtests)) if (keepTurns.has(key)) next[key] = backtests[key]
  return next
}

/** Drop pending-call bookkeeping for turns that were pruned. */
function pruneCalls(
  calls: Record<string, { turn: number; run: string }>,
  keepTurns: Set<string>,
): Record<string, { turn: number; run: string }> {
  const next: Record<string, { turn: number; run: string }> = {}
  let count = 0
  for (const [callId, value] of Object.entries(calls)) {
    if (!keepTurns.has(String(value.turn))) continue
    next[callId] = value
    count += 1
    if (count >= 40) break
  }
  return next
}

function finiteNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * Small JSON guard: tool results can be large; only the backtest summary matters.
 * The result text may carry the gate's trailing `[tool_call_id: …]` footer or a
 * short human-readable prefix, so fall back to the first `{`…last `}` slice.
 */
function safeJson(text: string, limit = 200_000): any {
  if (typeof text !== 'string' || text.length === 0 || text.length > limit) return null
  const direct = (value: string): any => {
    try {
      return JSON.parse(value)
    } catch {
      return null
    }
  }
  const parsed = direct(text)
  if (parsed !== null) return parsed
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  return direct(text.slice(start, end + 1))
}

function pickMetrics(raw: any): VibeBacktestMetrics | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const metrics: VibeBacktestMetrics = {}
  metrics.totalReturn = finiteNumber(raw.total_return)
  metrics.annualReturn = finiteNumber(raw.annual_return)
  metrics.maxDrawdown = finiteNumber(raw.max_drawdown)
  metrics.sharpe = finiteNumber(raw.sharpe)
  return Object.values(metrics).some((value) => value !== undefined) ? metrics : undefined
}

interface ProjectionOptions {
  runsRoot?: string
  cwd?: string
}

/** Parse a tool-call argument payload; accept both JSON text and a ready object. */
function parseCallArguments(raw: any): any {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') return safeJson(raw, 100_000)
  if (typeof raw === 'object') return raw
  return null
}

/**
 * Resolve which Vibe-Trading tool a tool/call event targeted and with which
 * arguments. Supports both the direct `backtest` core tool and the
 * `vt_call("backtest", {...})` gateway shape (the outer `arguments` is a JSON
 * string or object whose own `arguments` field carries the backtest args).
 */
function callTarget(data: any): { tool: string; args: any } {
  const name = String(data?.name ?? '')
  if (name === 'backtest') return { tool: 'backtest', args: parseCallArguments(data?.arguments) }
  if (name === 'vt_call') {
    const outer = parseCallArguments(data?.arguments)
    const tool = String(outer?.name ?? '')
    if (tool !== 'backtest') return { tool, args: null }
    const inner = typeof outer?.arguments === 'string' ? safeJson(outer.arguments, 100_000) : outer?.arguments
    return { tool: 'backtest', args: inner ?? {} }
  }
  return { tool: name, args: null }
}

/** Tool-result texts that mean the call never produced a backtest result. */
function looksLikeToolFailure(text: string, isError: boolean): boolean {
  if (isError) return true
  const trimmed = text.trim()
  if (trimmed === '') return false
  if (trimmed.startsWith('[GROUNDING GATE]')) return true
  if (/^调用\s+\S+\s+失败[:：]/.test(trimmed)) return true
  if (/^工具\s+\S+\s+尚未加载/.test(trimmed)) return true
  return false
}

/** Fold one `backtest` (or `vt_call("backtest", ...)`) call into the turn's run list. */
function foldBacktestCall(
  state: VibeTradingState,
  data: any,
  args: any,
  options: ProjectionOptions,
): VibeTradingState {
  const turn = Number(data?.turn ?? state.currentTurn ?? 0)
  if (!Number.isFinite(turn) || turn <= 0) return state
  const callId = String(data?.callId ?? '')
  const rawRunDir = args?.run_dir
  const run = runKeyOf(rawRunDir, options.runsRoot, options.cwd)
  if (run === null) {
    // A run_dir that was supplied but resolves outside the root produces no
    // card and leaves the state untouched. A call that supplied no run_dir may
    // still get one from its result, so remember it as pending.
    const supplied = typeof rawRunDir === 'string' ? rawRunDir.trim() !== '' : rawRunDir !== undefined && rawRunDir !== null
    if (supplied || callId === '') return state
    return { ...state, calls: { ...state.calls, [callId]: { turn, run: '' } } }
  }
  const key = String(turn)
  const previous = state.backtests[key] ?? []
  const ref: VibeBacktestRef = {
    run,
    title: path.basename(run),
    status: 'called',
  }
  const next = [...previous.filter((entry) => entry.run !== run), ref].slice(-6)
  const calls = { ...state.calls }
  if (callId !== '') calls[callId] = { turn, run }
  return { ...state, backtests: { ...state.backtests, [key]: next }, calls }
}

/**
 * Fold one settled tool result into the matching run (status + summary metrics).
 *
 * The run key captured when the call was folded is authoritative: re-deriving it
 * from the result text used to truncate nested keys (`session-x/run`) to their
 * basename. Only when the call phase could not resolve a key at all does the
 * result's `run_dir` fill it in (still containment-checked against the root).
 */
function foldBacktestResult(state: VibeTradingState, data: any, options: ProjectionOptions): VibeTradingState {
  const callId = String(data?.message?.toolCallId ?? data?.toolCallId ?? '')
  if (callId === '') return state
  const call = state.calls[callId]
  if (call === undefined) return state
  const key = String(call.turn)

  const text = messageText(data)
  const parsed = safeJson(text)
  const parsedObject =
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : null

  let list = state.backtests[key]
  let run = call.run
  let entry = list?.find((candidate) => candidate.run === run)
  if (run === '' || entry === undefined) {
    if (run === '' && parsedObject !== null) {
      const fromResult = runKeyOf(parsedObject.run_dir, options.runsRoot, options.cwd)
      if (fromResult !== null) {
        run = fromResult
        const existing = list ?? []
        entry = existing.find((candidate) => candidate.run === run)
        if (entry === undefined) {
          entry = { run, title: path.basename(run), status: 'called' }
          list = [...existing.filter((candidate) => candidate.run !== run), entry].slice(-6)
        }
      }
    }
    if (entry === undefined || list === undefined) {
      const calls = { ...state.calls }
      delete calls[callId]
      return { ...state, calls }
    }
  }

  const settled: VibeBacktestRef = { ...entry }
  const isError =
    data?.message?.isError === true ||
    (data?.error !== null && data?.error !== undefined) ||
    looksLikeToolFailure(text, false)
  settled.status = isError ? 'error' : 'ok'
  if (parsedObject !== null) {
    if (parsedObject.status === 'error') settled.status = 'error'
    if (parsedObject.status === 'ok' && !looksLikeToolFailure(text, false)) settled.status = 'ok'
    const summary = parsedObject.summary
    if (summary !== null && typeof summary === 'object') {
      if (Array.isArray(summary.codes)) {
        const codes = summary.codes.filter((code: unknown) => typeof code === 'string').slice(0, 8)
        if (codes.length > 0) {
          settled.codes = codes
          settled.title = codes.join(' · ')
        }
      }
      const metrics = pickMetrics(summary.metrics)
      if (metrics !== undefined) settled.metrics = metrics
    }
  }
  const nextList = list.map((candidate) => (candidate.run === run ? settled : candidate))
  const calls = { ...state.calls }
  delete calls[callId]
  return { ...state, backtests: { ...state.backtests, [key]: nextList }, calls }
}

/**
 * Projection definition registered on the plugin context.
 *
 * `apply` returns the same state reference for events it ignores, which is the
 * projection contract's no-change signal.
 *
 * @param options - `runsRoot` + `cwd` turn an absolute/relative `run_dir` into
 *   the chart route's root-relative key; without `runsRoot` only relative run
 *   keys are accepted (an absolute `run_dir` yields no card).
 */
export function vibeProjectionDefinition(options: ProjectionOptions = {}) {
  const config: ProjectionOptions = { runsRoot: options.runsRoot, cwd: options.cwd }
  return {
    key: VIBE_PROJECTION_KEY,
    // v3: the disclosure-text fallback is source-gated so checkpoint messages
    // cannot paint a gate panel; bumping the version drops stale checkpoints
    // that were folded by the looser v2 parser.
    // v4: a refused post-turn `off` no longer folds into `requested` (v3
    // checkpoints could carry "off" for a session whose tools stayed live).
    // v5: per-turn backtest refs (turnTail chart links) join the state.
    // v6: nested run keys are preserved (no basename fallback), `vt_call`
    // backtests fold, and a turn that ends with a still-pending backtest call
    // marks its ref as error; drop stale v5 checkpoints.
    // v7: the dedicated mode record becomes the state source (`requested` now
    // follows the last record; legacy command records only fill in before any
    // record exists), and the view exposes whether the session has started a
    // turn so the menu switch can keep the pre-first-turn `off` rule.
    stateVersion: 7,
    stateSchema: identitySchema,
    init: (): VibeTradingState => ({ requested: null, mode: null, currentTurn: null, gate: {}, backtests: {}, calls: {} }),
    apply(state: VibeTradingState, event: any): VibeTradingState {
      if (!state || !event) return state
      const recorded = modeRecordOf(event)
      if (recorded !== null) return { ...state, mode: recorded, requested: recorded }
      if (event.type === 'command/run') {
        const data = event.data ?? {}
        if (data.name !== COMMAND_NAME) return state
        // A dedicated mode record is authoritative once present; command
        // records remain only as the legacy fallback before the first record.
        if (state.mode !== null) return state
        const word = firstWord(data.args)
        if (word === 'on') return { ...state, requested: 'on' }
        // Once a turn has started, legacy `/vibe-trading off` was refused but its
        // input was still logged; folding it would make the chip
        // (and auto-restore) claim the session is off while its tools are live.
        if (word === 'off' && state.currentTurn === null) return { ...state, requested: 'off' }
        return state
      }
      if (event.type === 'turn/start') {
        const turn = Number(event.data?.turn)
        if (!Number.isFinite(turn)) return state
        const gate = pruneGate(state.gate)
        // Keep the most recent 20 turns across gate data and backtest refs: a
        // turn with a backtest but no gate panel must survive the cull too.
        const turns = [
          ...new Set([...Object.keys(gate), ...Object.keys(state.backtests ?? {})]),
        ]
          .map((key) => Number(key))
          .filter((value) => Number.isFinite(value))
          .sort((a, b) => a - b)
          .slice(-MAX_TRACKED_TURNS)
          .map((value) => String(value))
        const keepTurns = new Set(turns)
        const backtests = pruneBacktests(state.backtests ?? {}, keepTurns)
        return {
          ...state,
          currentTurn: turn,
          gate,
          backtests,
          calls: pruneCalls(state.calls ?? {}, keepTurns),
        }
      }
      // A turn closed with a backtest call still in flight: nothing will settle
      // it anymore, so mark the ref as error and drop its pending-call entry
      // (it used to stay `called` forever after a cancelled/failed turn).
      if (event.type === 'turn/end') {
        const turn = Number(event.data?.turn)
        if (!Number.isFinite(turn) || turn <= 0) return state
        const key = String(turn)
        const list = state.backtests?.[key]
        let changed = false
        let nextBacktests = state.backtests
        if (list !== undefined && list.some((entry) => entry.status === 'called')) {
          nextBacktests = {
            ...state.backtests,
            [key]: list.map((entry) => (entry.status === 'called' ? { ...entry, status: 'error' as const } : entry)),
          }
          changed = true
        }
        const nextCalls: Record<string, { turn: number; run: string }> = {}
        let callsChanged = false
        for (const [callId, value] of Object.entries(state.calls ?? {})) {
          if (value.turn === turn) {
            callsChanged = true
            continue
          }
          nextCalls[callId] = value
        }
        if (!changed && !callsChanged) return state
        return {
          ...state,
          backtests: nextBacktests,
          calls: callsChanged ? nextCalls : state.calls,
        }
      }
      // Backtest detection: a `backtest(run_dir=...)` call is recorded on the
      // spot (the link can appear as soon as the turn ends), and its result
      // settles the status plus the summary metrics shown next to the link.
      if (event.type === 'tool/call') {
        const target = callTarget(event.data)
        if (target.tool !== 'backtest') return state
        return foldBacktestCall(state, event.data, target.args, config)
      }
      if (event.type === 'tool/result') {
        return foldBacktestResult(state, event.data, config)
      }
      if (event.type === 'user/message') {
        if (state.currentTurn === null) return state
        if (!isGateSteer(event.data)) return state
        const parsed = disclosureTurnState(messageText(event.data))
        if (!parsed) return state
        return mergeGate(state, String(state.currentTurn), parsed)
      }
      // The answer gate's ignorable plugin record is the primary source: it
      // never enters the model-visible surface, so the disclosure steer can stay
      // one line. Unknown/foreign records are ignored by gateRecordOf.
      const record = gateRecordOf(event)
      if (record && state.currentTurn !== null) {
        return mergeGate(state, String(state.currentTurn), record)
      }
      return state
    },
    wire: {
      viewSchema: identitySchema,
      view: (state: VibeTradingState) => ({
        requested: state?.requested ?? null,
        started: state?.currentTurn !== null && state?.currentTurn !== undefined,
        gate: state?.gate ?? {},
        backtests: state?.backtests ?? {},
      }),
    },
  }
}

/**
 * Register the projection when the host exposes `sessionProjections`.
 *
 * Returns the settled handle (or null when the service is absent). Failures are
 * swallowed: both views are decorative, so a projection problem must never
 * break `/vibe-trading` or plugin activation.
 */
export async function registerVibeProjection(
  ctx: any,
  options: ProjectionOptions = {},
): Promise<any | null> {
  try {
    const projections = ctx?.get?.('sessionProjections')
    if (!projections?.register) return null
    return await projections.register(vibeProjectionDefinition(options))
  } catch {
    return null
  }
}
