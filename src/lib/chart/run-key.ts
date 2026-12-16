/**
 * Run-key addressing for the chart route.
 *
 * A run key is the run directory's path relative to the Vibe-Trading runs root,
 * `/`-separated (`run123`, `session-.../sub`, `中文 run/阶段 1`). The browser
 * never sends a filesystem path: the host validates every segment, resolves it
 * under the configured root, and checks the resolved directory with `realpath`
 * so a symlink/junction cannot point the reader outside the runs root.
 *
 * Safety rules (shared by the route, the payload builder and the projection):
 * Unicode and in-segment spaces are allowed; the key is rejected when it is
 * empty, longer than 240 characters, deeper than 6 segments, absolute/drive/UNC,
 * contains `\` or control characters, contains Windows-illegal characters
 * (`<>:"|?*`), or has a segment that is empty, `.`, `..`, or begins/ends with
 * whitespace. The whole key is trimmed first and the trimmed form is used
 * everywhere (`isSafeRunKey`, `resolveRunDir`, the route query and payload key).
 */
import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const MAX_DEPTH = 6
const MAX_LENGTH = 240
/** Control characters plus the characters Windows forbids in a file name. */
const ILLEGAL_CHARACTERS = /[\u0000-\u001f\u007f<>:"|?*]/
/** Drive prefix or UNC marker (checked before splitting on `/`). */
const DRIVE_PREFIX = /^[A-Za-z]:/

/**
 * Validate and canonicalize a run key.
 * @returns the trimmed key, or `null` when the key is unsafe.
 */
export function normalizeRunKey(key: unknown): string | null {
  if (typeof key !== 'string') return null
  const trimmed = key.trim()
  if (trimmed === '' || trimmed.length > MAX_LENGTH) return null
  if (trimmed.includes('\\')) return null
  if (trimmed.startsWith('/') || DRIVE_PREFIX.test(trimmed) || trimmed.startsWith('//')) return null
  const segments = trimmed.split('/')
  if (segments.length === 0 || segments.length > MAX_DEPTH) return null
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null
    // Leading/trailing whitespace inside a segment is ambiguous (Windows strips
    // it from directory names), and a trailing dot is dropped by Windows too.
    if (segment.trim() !== segment) return null
    if (segment.endsWith('.')) return null
    if (ILLEGAL_CHARACTERS.test(segment)) return null
  }
  return trimmed
}

/** Whether a run key is a bounded, root-relative, `/`-separated path. */
export function isSafeRunKey(key: string): boolean {
  return normalizeRunKey(key) !== null
}

/**
 * Whether `target` is a strict descendant of `root` (both absolute).
 *
 * Uses a path-separator-aware `..` check so a legitimate child named `..foo`
 * is not mistaken for an escape.
 */
export function isPathWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  if (relative === '' || path.isAbsolute(relative)) return false
  return relative !== '..' && !relative.startsWith(`..${path.sep}`)
}

/** `realpath` that answers `null` for missing/unreadable paths. */
export async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await fsp.realpath(target)
  } catch {
    return null
  }
}

/**
 * Resolve a validated run key under the runs root (lexical containment).
 *
 * The key is trimmed/normalized with the same rules as `isSafeRunKey`; the
 * joined path must stay strictly beneath the root. This function performs no
 * filesystem I/O — use `resolveRunDirContained` when a symlink/junction must
 * also be rejected.
 *
 * @returns the absolute directory, or `null` when the key is invalid.
 */
export function resolveRunDir(runsRoot: string, key: string): string | null {
  const normalized = normalizeRunKey(key)
  if (normalized === null) return null
  const root = path.resolve(runsRoot)
  const target = path.resolve(root, ...normalized.split('/'))
  if (!isPathWithin(root, target)) return null
  return target
}

/**
 * Resolve a validated run key and reject symlink/junction escapes.
 *
 * Both the runs root and the resolved directory are checked with `realpath`
 * when they exist: a directory that is a link pointing outside the root is
 * rejected (`null`). A run that simply does not exist yet returns the lexical
 * target so the caller can report `run-not-found`.
 *
 * @returns the real absolute directory, or `null` when the key is invalid or escapes.
 */
export async function resolveRunDirContained(runsRoot: string, key: string): Promise<string | null> {
  const target = resolveRunDir(runsRoot, key)
  if (target === null) return null
  const root = path.resolve(runsRoot)
  const realRoot = await realpathOrNull(root)
  if (realRoot === null) return target
  const realTarget = await realpathOrNull(target)
  if (realTarget === null) return target
  if (!isPathWithin(realRoot, realTarget)) return null
  return realTarget
}

/** Expand a leading `~` / `~/` / `~\` to the user's home directory. */
function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir(), value.slice(2))
  return value
}

/**
 * Turn a `run_dir` reported by a backtest call/result into the route's run key.
 *
 * - `~` is expanded.
 * - Relative paths resolve against the worker's cwd (`cwd`) — or, without one,
 *   the parent of the runs root (`runsRoot`'s directory).
 * - Absolute paths must be inside `runsRoot`; anything outside returns `null`
 *   (no basename fallback: a run outside the chart root has no card).
 * - Without a `runsRoot` (unit-level use), relative run keys are accepted as-is
 *   while absolute paths still return `null`.
 */
export function runKeyOf(raw: unknown, runsRoot?: string, cwd?: string): string | null {
  if (typeof raw !== 'string') return null
  const original = raw.trim()
  if (original === '') return null
  const expanded = expandHome(original)
  const slashNormalized = expanded.replace(/\\/g, '/')
  const absolute = path.isAbsolute(expanded) || DRIVE_PREFIX.test(expanded) || slashNormalized.startsWith('/')

  const rootValue = typeof runsRoot === 'string' ? runsRoot.trim() : ''
  if (rootValue !== '') {
    const root = path.resolve(rootValue)
    const base = typeof cwd === 'string' && cwd.trim() !== '' ? path.resolve(cwd) : path.dirname(root)
    const target = absolute ? path.resolve(expanded) : path.resolve(base, expanded)
    if (!isPathWithin(root, target)) return null
    return normalizeRunKey(path.relative(root, target).split(path.sep).join('/'))
  }

  if (absolute) return null
  return normalizeRunKey(slashNormalized.replace(/^\.\//, ''))
}
