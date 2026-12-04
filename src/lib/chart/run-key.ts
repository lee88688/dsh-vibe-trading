/**
 * Run-key addressing for the chart route.
 *
 * A run key is the run directory's path relative to the Vibe-Trading runs root,
 * `/`-separated (`run123` or `session-.../sub`). The browser never sends a
 * filesystem path: the host validates every segment and resolves it under the
 * configured root, so a crafted key cannot escape the runs directory.
 */
import path from 'node:path'

const SEGMENT = /^[A-Za-z0-9._-]+$/
const MAX_DEPTH = 6
const MAX_LENGTH = 240

/** Whether a run key is a bounded, root-relative, `/`-separated path. */
export function isSafeRunKey(key: string): boolean {
  if (typeof key !== 'string') return false
  const trimmed = key.trim()
  if (trimmed === '' || trimmed.length > MAX_LENGTH) return false
  if (trimmed.includes('\\') || path.isAbsolute(trimmed)) return false
  const segments = trimmed.split('/')
  if (segments.length === 0 || segments.length > MAX_DEPTH) return false
  return segments.every((segment) => segment !== '.' && segment !== '..' && SEGMENT.test(segment))
}

/**
 * Resolve a validated run key under the runs root.
 * @returns the absolute directory, or `null` when the key escapes the root.
 */
export function resolveRunDir(runsRoot: string, key: string): string | null {
  if (!isSafeRunKey(key)) return null
  const root = path.resolve(runsRoot)
  const target = path.resolve(root, ...key.split('/'))
  const relative = path.relative(root, target)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null
  return target
}
