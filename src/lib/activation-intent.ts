/**
 * Activation intent derived from the durable session log.
 *
 * The dedicated mode record (`plugin:dsh-vibe-trading/mode`) is the state
 * source: the menu switch appends one, last record wins. Sessions written
 * before that record existed fall back to the
 * legacy `command/run` history (`on` before the first turn, `off` only before
 * it). No side-car state file is needed; resume, fork and plugin reload read
 * the same log.
 */
import { effectiveModeFromEvents } from './session-mode.js'

export function activationIntentFromEvents(events: readonly any[]): boolean {
  return effectiveModeFromEvents(events) === 'on'
}

/** Fold the live Session's log; a session without a readable log has no intent. */
export function activationIntent(session: any): boolean {
  try {
    if (typeof session?.snapshotEvents !== 'function') return false
    return activationIntentFromEvents(session.snapshotEvents())
  } catch {
    return false
  }
}

/**
 * Whether an `agent/created` edge may reach auto-restore at all.
 *
 * DSH has no `'fork'` start source: `SessionStartSource` is
 * `'startup' | 'resume' | 'clear' | 'compact'`, and a fork is announced as
 * `startup` carrying `header.isSeeded`. `source` therefore cannot tell a fork
 * from a brand-new session on its own — `isSeeded` is the distinction.
 *
 * Suppressing `startup` never protected a new session: one carries no
 * `command/run` at all, so {@link activationIntentFromEvents} returns false and
 * `maybeAutoActivate` no-ops. The only sessions that guard could ever suppress
 * are seeded children that inherited their parent's `on`, which is exactly the
 * fork case this predicate now restores.
 */
export function shouldRestoreOnCreation(source: string, isSeeded: boolean): boolean {
  if (source !== 'startup') return true
  return isSeeded === true
}
