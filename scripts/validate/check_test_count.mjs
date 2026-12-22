#!/usr/bin/env node
/**
 * Keep the test count quoted in the docs in sync with the suite.
 *
 * The number shows up in AGENTS.md, the READMEs, CONTRIBUTING and
 * docs/development.md; tests are collected dynamically from `tests/*.test.mjs`,
 * so adding one silently invalidates a dozen sentences. This check runs the
 * in-process suite (same runner as CI), reads the reported total, and requires
 * every documented count to match it. Run from the repository root:
 *
 *   node scripts/validate/check_test_count.mjs
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/** Docs that are expected to quote a count; wording drift fails loudly. */
export const REQUIRED_DOC_FILES = [
  'AGENTS.md',
  'README.md',
  'README.en.md',
  'CONTRIBUTING.md',
  'docs/development.md',
]

/**
 * Text shapes that carry a test count. Deliberately narrow: a broad "any number
 * near the word test" scan would also catch unrelated counts such as the worker
 * check's 24/24 or "0 FAIL".
 */
export const COUNT_PATTERNS = [
  { name: 'zh test count', regex: /(\d+)\s*(?:个\s*)?(?:node:test|测试)/g },
  { name: 'en tests + manifest', regex: /(\d+)\s+tests?\s*\+\s*manifest/g },
  { name: 'unit tests table', regex: /\|\s*(\d+)\s+Node unit tests\s*\|/g },
  { name: 'baseline N/N', regex: /\*\*(\d+)\/(\d+)\*\*\s*Node (?:测试|tests)/g },
  { name: 'run-all N/N comment', regex: /run-all\.mjs\s+#\s*(\d+)\/(\d+)/g },
]

/** All test-count mentions in one document. */
export function findTestCountMentions(text, patterns = COUNT_PATTERNS) {
  const mentions = []
  for (const pattern of patterns) {
    for (const match of String(text).matchAll(pattern.regex)) {
      mentions.push({
        pattern: pattern.name,
        snippet: match[0].replace(/\s+/g, ' ').trim(),
        numbers: match
          .slice(1)
          .filter((value) => value !== undefined)
          .map((value) => Number(value)),
      })
    }
  }
  return mentions
}

/**
 * Check every documented count against the suite total.
 *
 * @param {Array<{file: string, text: string}>} docs
 * @param {number} actual
 * @returns {{ok: boolean, errors: string[], mentions: Array}}
 */
export function checkTestCounts(
  docs,
  actual,
  { requiredFiles = REQUIRED_DOC_FILES, patterns = COUNT_PATTERNS } = {},
) {
  const errors = []
  const mentions = []
  for (const doc of docs) {
    for (const mention of findTestCountMentions(doc.text, patterns)) {
      mentions.push({ file: doc.file, ...mention })
      for (const value of new Set(mention.numbers)) {
        if (value !== actual) {
          errors.push(`${doc.file}: "${mention.snippet}" says ${value}, but the suite has ${actual} tests`)
        }
      }
    }
  }
  for (const file of requiredFiles) {
    if (!mentions.some((mention) => mention.file === file)) {
      errors.push(
        `${file}: no test-count mention matched (restore the count or update COUNT_PATTERNS in check_test_count.mjs)`,
      )
    }
  }
  return { ok: errors.length === 0, errors, mentions }
}

/** Markdown this repo tracks: root-level files plus docs/*.md. */
export function listDocFiles(root = ROOT) {
  const rootDocs = readdirSync(root)
    .filter((name) => name.endsWith('.md'))
    .map((name) => ({ file: name, abs: path.join(root, name) }))
  const docsDir = path.join(root, 'docs')
  const docsDocs = readdirSync(docsDir)
    .filter((name) => name.endsWith('.md'))
    .map((name) => ({ file: `docs/${name}`, abs: path.join(docsDir, name) }))
  return [...rootDocs, ...docsDocs].sort((a, b) => a.file.localeCompare(b.file))
}

/** Summary fields Node's test reporter prints at the end of a run. */
export const SUITE_SUMMARY_FIELDS = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']

/**
 * Parse the summary block node:test prints (spec reporter `ℹ <field> N`, TAP
 * `# <field> N`). Pure so tests can exercise skipped/todo/cancelled handling
 * without spawning a suite.
 *
 * @param {string} output
 * @returns {{tests: number|null, pass: number|null, fail: number|null, cancelled: number|null, skipped: number|null, todo: number|null}}
 */
export function parseSuiteSummary(output) {
  const text = String(output ?? '').replace(/\u001b\[[0-9;]*m/g, '')
  const summary = {}
  for (const field of SUITE_SUMMARY_FIELDS) {
    const match = new RegExp(`^\\s*(?:ℹ|#)\\s*${field}\\s+(\\d+)\\s*$`, 'm').exec(text)
    summary[field] = match ? Number(match[1]) : null
  }
  return summary
}

/**
 * Decide whether a parsed summary is a clean pass.
 *
 * A skipped/todo/cancelled test is not a pass: it hides coverage that the
 * documented count still claims, so the count gate must reject it just like a
 * failure. All three summary lines are required so a reporter change cannot
 * silently disable the guard.
 *
 * @param {ReturnType<typeof parseSuiteSummary>} summary
 * @returns {{ok: boolean, errors: string[], total: number|null}}
 */
export function evaluateSuiteSummary(summary) {
  const errors = []
  for (const field of ['tests', 'fail']) {
    if (!Number.isFinite(summary?.[field])) {
      errors.push(`missing test summary field "ℹ ${field} N"`)
    }
  }
  for (const field of ['skipped', 'todo', 'cancelled']) {
    const value = summary?.[field]
    if (!Number.isFinite(value)) {
      errors.push(`missing test summary field "ℹ ${field} N" (cannot verify no ${field} tests)`)
    } else if (value > 0) {
      errors.push(`${value} ${field} test(s); the suite must pass without skipped, todo or cancelled tests`)
    }
  }
  if (Number.isFinite(summary?.fail) && summary.fail > 0) {
    errors.push(`${summary.fail} test(s) failed`)
  }
  const total = Number.isFinite(summary?.tests) ? summary.tests : null
  return { ok: errors.length === 0, errors, total }
}

function runSuite() {
  const result = spawnSync(process.execPath, ['tests/run-all.mjs'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    timeout: 600_000,
  })
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.replace(/\u001b\[[0-9;]*m/g, '')
  const verdict = evaluateSuiteSummary(parseSuiteSummary(output))
  if (result.status !== 0 || !verdict.ok || verdict.total === null) {
    const reason = verdict.ok ? `exit status ${result.status}` : verdict.errors.join('; ')
    const tail = output.trim().split(/\r?\n/).slice(-25).join('\n')
    throw new Error(`test run failed (${reason}); last output:\n${tail}`)
  }
  return verdict.total
}

function main() {
  let actual
  try {
    actual = runSuite()
  } catch (error) {
    console.error(`test-count check: ${error.message}`)
    process.exit(1)
  }
  const docs = listDocFiles(ROOT).map(({ file, abs }) => ({ file, text: readFileSync(abs, 'utf8') }))
  const result = checkTestCounts(docs, actual)
  if (!result.ok) {
    for (const error of result.errors) console.error(`FAIL  ${error}`)
    console.error(`\n${result.errors.length} test-count mismatch(es); suite reports ${actual} tests`)
    process.exit(1)
  }
  const files = new Set(result.mentions.map((mention) => mention.file)).size
  console.log(`test count OK (${actual}; ${result.mentions.length} references in ${files} files)`)
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) main()
