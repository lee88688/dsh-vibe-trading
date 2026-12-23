/**
 * Durable per-session Vibe Trading mode: the small on/off record behind the
 * model-menu switch and the composer chip.
 *
 * The record is an ignorable plugin record in the session log
 * (`plugin:dsh-vibe-trading/mode`). It is append-only, never enters the
 * model-visible surface, and is carried through resume and fork. The last
 * record wins. Sessions written before this record existed keep working via
 * the legacy `/vibe-trading on|off` command history; once any dedicated record
 * exists it is the only state source and command records are ignored.
 */
import { appendPluginRecordSafely, type AppendPluginRecord } from './gate-record.js'

/** Namespaced plugin-record type; the grammar is `plugin:` + lowercase segments. */
export const MODE_RECORD_TYPE = 'plugin:dsh-vibe-trading/mode'

export type SessionMode = 'on' | 'off'

/** Payload of one mode record. */
export interface SessionModeRecord {
  v: 1
  enabled: boolean
}

/**
 * Read one committed event as a mode record. Pure and total: foreign, legacy
 * or malformed events answer null so they can never flip the mode.
 */
export function modeRecordOf(event: any): SessionMode | null {
  if (!event || event.ignorable !== true || event.type !== MODE_RECORD_TYPE) return null
  const data = event.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  if (data.v !== 1 || typeof data.enabled !== 'boolean') return null
  return data.enabled ? 'on' : 'off'
}

/** Last dedicated mode record in a session log, or null when none exists. */
export function lastModeRecordFromEvents(events: readonly any[] | null | undefined): SessionMode | null {
  let mode: SessionMode | null = null
  for (const event of events ?? []) {
    const record = modeRecordOf(event)
    if (record !== null) mode = record
  }
  return mode
}

/**
 * Legacy intent derived from `/vibe-trading on|off` command records.
 *
 * Last-wins; an `off` after the first `turn/start` is the refused one (the
 * command input was still committed), so it must not clear the intent or a
 * reload would silently drop a session the user never turned off.
 */
export function legacyModeFromEvents(events: readonly any[] | null | undefined): SessionMode | null {
  let requested: SessionMode | null = null
  let started = false
  for (const event of events ?? []) {
    if (!event) continue
    if (event.type === 'turn/start') {
      started = true
      continue
    }
    if (event.type !== 'command/run') continue
    const data = event.data ?? {}
    if (data.name !== 'vibe-trading') continue
    const word = String(data.args ?? '').trim().toLowerCase().split(/\s+/)[0] ?? ''
    if (word === 'on') requested = 'on'
    else if (word === 'off' && !started) requested = 'off'
  }
  return requested
}

/**
 * Effective mode for a session log: the last dedicated mode record is the only
 * state source once one exists; legacy command records are read only for
 * sessions written before mode records existed.
 */
export function effectiveModeFromEvents(events: readonly any[] | null | undefined): SessionMode | null {
  return lastModeRecordFromEvents(events) ?? legacyModeFromEvents(events)
}

/**
 * Append one mode record through the host plugin-record bridge. Returns false
 * when the bridge is unavailable or the append fails; the caller reports that
 * instead of pretending the durable state changed.
 */
export async function appendModeRecord(
  session: any,
  enabled: boolean,
  log?: (line: string) => void,
  loadBridge?: () => Promise<AppendPluginRecord | null>,
): Promise<boolean> {
  const data: SessionModeRecord = { v: 1, enabled: Boolean(enabled) }
  return appendPluginRecordSafely(session, MODE_RECORD_TYPE, data, log, loadBridge, 'mode record')
}
