import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  isPathWithin,
  isSafeRunKey,
  normalizeRunKey,
  resolveRunDir,
  resolveRunDirContained,
  runKeyOf,
} from '../dist/lib/chart/run-key.js'

const VALID_KEYS = [
  'alpha',
  'session-1/run-2',
  '中文 run/阶段 1',
  'a b/c d',
  'a..b',
  'run.v1',
  'a/b/c/d/e/f',
  'UPPER_case-1.2',
]

const INVALID_KEYS = [
  '',
  '   ',
  '../escape',
  'a/../b',
  'a/./b',
  'a//b',
  '.',
  '..',
  'a/.',
  'a/..',
  '/absolute',
  '//unc/share',
  'C:/windows',
  'C:\\windows',
  'a\\b',
  'a\u0000b',
  'a\nb',
  'a\tb',
  'a\u007fb',
  'a<b',
  'a>b',
  'a:b',
  'a"b',
  'a|b',
  'a?b',
  'a*b',
  'a/ b',
  'a /b',
  'a/  b',
  'run.',
  'a/b/c/d/e/f/g',
  'x'.repeat(241),
]

test('run-key validation accepts Unicode/inner spaces and rejects traversal/illegal characters', () => {
  for (const key of VALID_KEYS) assert.equal(isSafeRunKey(key), true, `${JSON.stringify(key)} should be valid`)
  for (const key of INVALID_KEYS) assert.equal(isSafeRunKey(key), false, `${JSON.stringify(key)} should be rejected`)

  // The whole key is trimmed first, and the trimmed form is what gets used.
  assert.equal(isSafeRunKey('  alpha  '), true)
  assert.equal(normalizeRunKey('  alpha/beta  '), 'alpha/beta')
  assert.equal(normalizeRunKey('  a b  '), 'a b')
  assert.equal(normalizeRunKey('   '), null)
  assert.equal(normalizeRunKey(42), null)
  assert.equal(normalizeRunKey(null), null)
})

test('isPathWithin is separator-aware and rejects siblings/escapes', () => {
  const root = path.resolve('/tmp/runs')
  assert.equal(isPathWithin(root, path.join(root, 'alpha')), true)
  assert.equal(isPathWithin(root, path.join(root, '..foo')), true)
  assert.equal(isPathWithin(root, root), false)
  assert.equal(isPathWithin(root, path.resolve('/tmp/runs2')), false)
  assert.equal(isPathWithin(root, path.resolve('/tmp')), false)
})

test('resolveRunDir uses the trimmed key and resolves nested directories', async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'dvt-key-'))
  t.after(() => fsp.rm(base, { recursive: true, force: true }))
  const runs = path.join(base, 'runs')
  const nested = path.join(runs, '中文 run', '阶段 1')
  await fsp.mkdir(nested, { recursive: true })

  // Lexical resolution (synchronous) trims the key first, so surrounding
  // whitespace cannot produce a different directory than the trimmed key.
  const resolved = resolveRunDir(runs, '  中文 run/阶段 1  ')
  assert.equal(resolved, path.resolve(nested))
  assert.equal(resolveRunDir(runs, ' 中文 run/阶段 1 '), resolved)
  assert.equal(resolveRunDir(runs, '中文 run'), path.resolve(runs, '中文 run'))
  // The realpath-checked variant returns the canonical directory.
  assert.equal(await resolveRunDirContained(runs, '  中文 run/阶段 1  '), await fsp.realpath(nested))

  // Validation failures are rejected before touching the filesystem.
  assert.equal(resolveRunDir(runs, '../escape'), null)
  assert.equal(resolveRunDir(runs, 'a/../b'), null)
  assert.equal(await resolveRunDirContained(runs, '../escape'), null)

  // A missing run returns the lexical target so the caller can report
  // run-not-found (and the message never contains the absolute path).
  const missing = await resolveRunDirContained(runs, 'no-such-run')
  assert.ok(missing !== null)
  assert.equal(path.basename(missing), 'no-such-run')
})

test('resolveRunDir rejects a symlink/junction run directory that escapes the runs root', async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'dvt-key-link-'))
  t.after(() => fsp.rm(base, { recursive: true, force: true }))
  const runs = path.join(base, 'runs')
  const outside = path.join(base, 'outside', 'evil')
  await fsp.mkdir(runs, { recursive: true })
  await fsp.mkdir(outside, { recursive: true })
  await fsp.writeFile(path.join(outside, 'run_card.json'), '{"schema_version":"1.0"}')
  const link = path.join(runs, 'evil')
  let linked = false
  try {
    await fsp.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch {
    linked = false
  }
  if (linked) {
    assert.equal(await resolveRunDirContained(runs, 'evil'), null)
    // A real directory inside the root still resolves.
    await fsp.mkdir(path.join(runs, 'real'), { recursive: true })
    assert.ok((await resolveRunDirContained(runs, 'real')) !== null)
  }
})

test('runKeyOf maps absolute run dirs inside the root to root-relative keys', () => {
  const runs = path.join(os.tmpdir(), 'dvt-runkey', 'runs')
  assert.equal(runKeyOf(path.join(runs, 'alpha'), runs), 'alpha')
  assert.equal(runKeyOf(path.join(runs, 'session-1', 'alpha'), runs), 'session-1/alpha')
  assert.equal(runKeyOf(path.join(runs, '中文 run', '阶段 1'), runs), '中文 run/阶段 1')
  // Backslash-separated absolute paths (worker on Windows) normalise to `/`.
  if (process.platform === 'win32') {
    assert.equal(runKeyOf(`${runs}\\session-1\\alpha`, runs), 'session-1/alpha')
  }
  // Trailing separators are ignored by path resolution.
  assert.equal(runKeyOf(`${path.join(runs, 'alpha')}${path.sep}`, runs), 'alpha')
})

test('runKeyOf returns null for paths outside the root (no basename fallback)', () => {
  const runs = path.join(os.tmpdir(), 'dvt-runkey', 'runs')
  assert.equal(runKeyOf(path.join(os.tmpdir(), 'elsewhere', 'alpha'), runs), null)
  assert.equal(runKeyOf(path.join(os.tmpdir(), 'runs-other', 'alpha'), runs), null)
  // Without a root, absolute paths are rejected rather than degraded to basenames.
  assert.equal(runKeyOf(path.join(runs, 'alpha')), null)
})

test('runKeyOf supports ~ expansion and relative paths against the worker cwd', () => {
  const work = path.join(os.tmpdir(), 'dvt-runkey-work')
  const runs = path.join(work, 'runs')
  // ~ expansion: relative to the real home directory.
  const homeRuns = path.join(os.homedir(), 'dvt-runkey-home', 'runs')
  assert.equal(runKeyOf('~/dvt-runkey-home/runs/alpha', homeRuns), 'alpha')
  assert.equal(runKeyOf('~', homeRuns), null)

  // Relative paths resolve against the worker cwd.
  assert.equal(runKeyOf('runs/alpha', runs, work), 'alpha')
  assert.equal(runKeyOf('alpha', runs, runs), 'alpha')
  assert.equal(runKeyOf('./runs/session-1/alpha', runs, work), 'session-1/alpha')
  // A relative path that lands outside the root is rejected.
  assert.equal(runKeyOf('other/alpha', runs, work), null)
  assert.equal(runKeyOf('../outside/alpha', runs, runs), null)
  // Without cwd, relative paths resolve against the parent of the runs root.
  assert.equal(runKeyOf('runs/alpha', runs), 'alpha')
  assert.equal(runKeyOf('alpha', runs), null)
  // Without any root only plain relative run keys survive.
  assert.equal(runKeyOf('alpha'), 'alpha')
  assert.equal(runKeyOf('session-1/alpha'), 'session-1/alpha')
  assert.equal(runKeyOf('./alpha'), 'alpha')
  assert.equal(runKeyOf('../alpha'), null)
  assert.equal(runKeyOf('a:b'), null)
})

test('runKeyOf rejects unsafe keys produced from otherwise-contained paths', () => {
  const runs = path.join(os.tmpdir(), 'dvt-runkey-unsafe', 'runs')
  assert.equal(runKeyOf(path.join(runs, 'bad:name'), runs), null)
  assert.equal(runKeyOf(path.join(runs, 'bad<name'), runs), null)
  assert.equal(runKeyOf('', runs), null)
  assert.equal(runKeyOf('   ', runs), null)
  assert.equal(runKeyOf(undefined, runs), null)
  assert.equal(runKeyOf(123, runs), null)
})
