/**
 * Experimental bridge: persist the answer gate's footer data as an ignorable
 * plugin record instead of the disclosure message.
 *
 * DSH documents `appendPluginRecord` as experimental and reserves it for
 * `packages/experimental/`, but the record is exactly the channel this plugin
 * needs: it is retained in the session log, skipped by every reader that does
 * not know the type, carried through fork/resume, and never enters the
 * model-visible surface. The alternative — encoding the details in the
 * user-visible disclosure message — duplicates the footer data and spends model
 * context on it.
 *
 * The function is only exported from the host's own Session implementation
 * module instance: its `appendPluginRecord` reaches a module-private
 * `#appendRecord` method, so a separately resolved copy of the package would
 * fail the private-field brand check. We therefore resolve the entry module
 * through the running process (`process.argv[1]`) and import the resolved file,
 * which shares Node's ESM module cache with the host.
 *
 * The helper moved out of `@deepseek-ai/dsh-session` in the 0.2.3-alpha series:
 * `@deepseek-ai/dsh-session-store` now owns the concrete Session implementation
 * and re-exports it, while 0.2.2-rc.5-class hosts only export it from
 * `dsh-session`. Both specifiers are tried in order; every failure degrades to
 * the disclosure-message channel, and the gate never depends on this bridge.
 */
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

/** Namespaced record type; the grammar is `plugin:` + lowercase segments. */
export const GATE_RECORD_TYPE = 'plugin:dsh-vibe-trading/gate'

export interface GateDetail {
  value: string
  context: string
  reason: string
}

export interface GatePanel {
  v: 1
  unverified: number
  details?: GateDetail[]
  passed?: number
  passedValues?: string[]
  suppressed?: number
  suppressedRules?: { rule: string; count: number }[]
}

function clean(value: unknown, limit: number): string {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
}

/**
 * Read one committed event as a gate record. Pure and total: unknown shapes
 * answer null so a foreign event can never corrupt projection state.
 */
export function gateRecordOf(event: any): GatePanel | null {
  if (!event || event.ignorable !== true || event.type !== GATE_RECORD_TYPE) return null
  const data = event.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const unverified = Number(data.unverified)
  if (!Number.isFinite(unverified) || unverified < 0) return null
  const panel: GatePanel = { v: 1, unverified: Math.floor(unverified) }
  if (Array.isArray(data.details)) {
    const details = data.details
      .filter((entry: any) => entry && typeof entry === 'object')
      .slice(0, 5)
      .map((entry: any) => ({
        value: clean(entry.value, 40) || '?',
        context: clean(entry.context, 80),
        reason: clean(entry.reason, 40) || 'unverified',
      }))
    if (details.length > 0) panel.details = details
  }
  const passed = Number(data.passed)
  if (Number.isFinite(passed) && passed >= 0) {
    panel.passed = Math.floor(passed)
    if (Array.isArray(data.passedValues)) {
      const values = data.passedValues
        .map((value: unknown) => clean(value, 24))
        .filter(Boolean)
        .slice(0, 8)
      if (values.length > 0) panel.passedValues = values
    }
  }
  const suppressed = Number(data.suppressed)
  if (Number.isFinite(suppressed) && suppressed >= 0) {
    panel.suppressed = Math.floor(suppressed)
    if (Array.isArray(data.suppressedRules)) {
      const rules = data.suppressedRules
        .filter((entry: any) => entry && typeof entry === 'object')
        .slice(0, 4)
        .map((entry: any) => ({
          rule: clean(entry.rule, 20) || 'extra',
          count: Math.max(0, Math.floor(Number(entry.count) || 0)),
        }))
        .filter((entry: { rule: string; count: number }) => entry.rule.length > 0)
      if (rules.length > 0) panel.suppressedRules = rules
    }
  }
  return panel
}

export type AppendPluginRecord = (session: any, type: string, data: unknown) => number | Promise<number>

/** Probe order: the current home first, then the pre-0.2.3 home. */
const APPEND_RECORD_SPECIFIERS = [
  '@deepseek-ai/dsh-session-store',
  '@deepseek-ai/dsh-session',
] as const

interface HostModuleLoader {
  /** `createRequire(hostEntry).resolve` in production. */
  resolve(specifier: string): string
  /** A dynamic `import()` in production; tests substitute a fake module graph. */
  importModule(url: string): Promise<any>
}

/**
 * Resolve the host entry to its real path.
 *
 * On POSIX a globally installed CLI is a symlink under `bin/`; `createRequire`
 * would walk `node_modules` from the symlink's directory instead of the host's
 * own tree, so the nested host packages never resolve (the bridge would then
 * silently fall back to disclosure text). The host's own hmr watcher resolves
 * and realpaths its argv the same way.
 */
export function realHostEntry(anchor: string): string {
  try {
    return realpathSync(anchor)
  } catch {
    return anchor
  }
}

/**
 * Resolve the plugin-record helper from the host module graph.
 *
 * Exported for the unit tests: the real loader is anchored to
 * `process.argv[1]`, which a test process cannot reproduce, so the probe order
 * and the per-package degradation are exercised through this seam. Each
 * specifier fails on its own — a resolvable-but-broken package must not stop
 * the next probe (and older hosts only have the second one). A fallback that
 * succeeds after an earlier probe failed is logged, so a degraded bridge is
 * visible in `plugin.log` instead of looking like a normal new-host start.
 */
export async function resolveAppendPluginRecord(
  loader: HostModuleLoader,
  log?: (line: string) => void,
): Promise<AppendPluginRecord | null> {
  const note = (line: string) => {
    try {
      log?.(line)
    } catch {
      /* logging must never break the gate */
    }
  }
  const failures: string[] = []
  for (const specifier of APPEND_RECORD_SPECIFIERS) {
    let resolved: string
    try {
      resolved = loader.resolve(specifier)
    } catch (error: any) {
      failures.push(`${specifier} not resolvable (${error?.message ?? error})`)
      continue
    }
    let append: unknown
    try {
      const hostModule: any = await loader.importModule(pathToFileURL(resolved).href)
      append = hostModule?.appendPluginRecord
    } catch (error: any) {
      failures.push(`${specifier} not importable (${error?.message ?? error})`)
      continue
    }
    if (typeof append === 'function') {
      if (failures.length > 0) note(`plugin record bridge: using ${specifier} after ${failures.join('; ')}`)
      return append as AppendPluginRecord
    }
    failures.push(`${specifier} has no appendPluginRecord export`)
  }
  note(`plugin record bridge unavailable: ${failures.join('; ')}`)
  return null
}

let loader: Promise<AppendPluginRecord | null> | null = null

function loadAppendPluginRecord(log?: (line: string) => void): Promise<AppendPluginRecord | null> {
  if (loader === null) {
    loader = (async () => {
      try {
        const anchor = process.argv[1]
        if (!anchor) {
          log?.('plugin record bridge unavailable: no host entry module (process.argv[1])')
          return null
        }
        const hostRequire = createRequire(realHostEntry(anchor))
        return await resolveAppendPluginRecord(
          {
            resolve: (specifier) => hostRequire.resolve(specifier),
            importModule: (url) => import(url),
          },
          log,
        )
      } catch (error: any) {
        // Never let the bridge reject: `wireAnswerGate` treats a throw from the
        // record step as "skip the gate", which would drop the disclosure too.
        try {
          log?.(`plugin record bridge unavailable: ${error?.message ?? error}`)
        } catch {
          /* logging must never break the gate */
        }
        return null
      }
    })()
  }
  return loader
}

/**
 * Append one ignorable plugin record to the live session. Returns false when
 * the host bridge is unavailable or the append fails; callers decide their
 * own degradation.
 *
 * `loadBridge` is injectable for tests; production uses the cached host probe.
 */
export async function appendPluginRecordSafely(
  session: any,
  type: string,
  data: unknown,
  log?: (line: string) => void,
  loadBridge: () => Promise<AppendPluginRecord | null> = () => loadAppendPluginRecord(log),
  label = 'plugin record',
): Promise<boolean> {
  if (!session) return false
  let append: AppendPluginRecord | null
  try {
    append = await loadBridge()
  } catch (error: any) {
    log?.(`${label} bridge unavailable: ${error?.message ?? error}`)
    return false
  }
  if (!append) return false
  try {
    // The 0.3.0 host returns synchronously; awaiting also covers a future
    // async implementation instead of leaving a rejection unhandled.
    await append(session, type, data)
    return true
  } catch (error: any) {
    log?.(`${label} append failed: ${error?.message ?? error}`)
    return false
  }
}

/**
 * Append the panel record to the live session. Returns false when the host
 * bridge is unavailable or the append fails, in which case the caller must
 * keep the detailed disclosure text as the data source.
 */
export async function appendGateRecord(
  session: any,
  panel: GatePanel,
  log?: (line: string) => void,
  loadBridge: () => Promise<AppendPluginRecord | null> = () => loadAppendPluginRecord(log),
): Promise<boolean> {
  return appendPluginRecordSafely(session, GATE_RECORD_TYPE, panel, log, loadBridge, 'gate record')
}
