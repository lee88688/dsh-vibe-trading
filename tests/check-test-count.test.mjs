import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  checkTestCounts,
  evaluateSuiteSummary,
  findTestCountMentions,
  parseSuiteSummary,
  REQUIRED_DOC_FILES,
} from '../scripts/validate/check_test_count.mjs'

const BASE_DOCS = [
  { file: 'AGENTS.md', text: '`pnpm verify`（231 测试 + manifest）\nnode tests/run-all.mjs   # 231/231' },
  { file: 'README.md', text: '当前基线：**231/231** Node 测试、manifest 全部通过。' },
  { file: 'README.en.md', text: 'Current baseline: **231/231** Node tests, manifest checks pass.' },
  { file: 'CONTRIBUTING.md', text: '| `node tests/run-all.mjs` | 231 Node unit tests |' },
  { file: 'docs/development.md', text: 'CI 跑 typecheck、build、231 个测试、manifest。' },
]

function docsWith(override) {
  return BASE_DOCS.map((doc) => (doc.file === override.file ? { ...doc, text: override.text } : doc))
}

test('findTestCountMentions reads every documented count shape', () => {
  const text = [
    '231 测试 + manifest',
    'tests/ 231 个 node:test',
    '| 231 Node unit tests |',
    '**231/231** Node 测试',
    '**231/231** Node tests',
    'node tests/run-all.mjs   # 231/231',
    '231 tests + manifest checks',
  ].join('\n')
  const mentions = findTestCountMentions(text)
  assert.equal(mentions.length, 7)
  for (const mention of mentions) {
    for (const value of mention.numbers) assert.equal(value, 231)
  }
})

test('checkTestCounts accepts docs that match the suite total', () => {
  const result = checkTestCounts(BASE_DOCS, 231)
  assert.equal(result.ok, true)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(
    [...new Set(result.mentions.map((mention) => mention.file))].sort(),
    [...REQUIRED_DOC_FILES].sort(),
  )
})

test('checkTestCounts reports the stale file, snippet and real total', () => {
  const docs = docsWith({
    file: 'README.md',
    text: '当前基线：**230/230** Node 测试、manifest 全部通过。',
  })
  const result = checkTestCounts(docs, 231)
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => /README\.md: .*230.*suite has 231 tests/.test(error)), result.errors.join('\n'))
})

test('checkTestCounts catches one stale half of an N/N pair', () => {
  const docs = docsWith({
    file: 'README.en.md',
    text: 'Current baseline: **231/230** Node tests, manifest checks pass.',
  })
  const result = checkTestCounts(docs, 231)
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => /README\.en\.md: .*230.*231/.test(error)), result.errors.join('\n'))
})

test('checkTestCounts fails when a required doc stops quoting the count', () => {
  const docs = docsWith({ file: 'CONTRIBUTING.md', text: 'Run the suite before opening a PR.' })
  const result = checkTestCounts(docs, 231)
  assert.equal(result.ok, false)
  assert.ok(
    result.errors.some((error) => /CONTRIBUTING\.md: no test-count mention matched/.test(error)),
    result.errors.join('\n'),
  )
})

const SUMMARY_OUTPUT = [
  '✔ a passing test (1.2ms)',
  'ℹ tests 303',
  'ℹ suites 0',
  'ℹ pass 303',
  'ℹ fail 0',
  'ℹ cancelled 0',
  'ℹ skipped 0',
  'ℹ todo 0',
  'ℹ duration_ms 1234.5',
].join('\n')

test('parseSuiteSummary reads every node:test summary field', () => {
  assert.deepEqual(parseSuiteSummary(SUMMARY_OUTPUT), {
    tests: 303,
    pass: 303,
    fail: 0,
    cancelled: 0,
    skipped: 0,
    todo: 0,
  })
  // TAP-style counters (`# tests 7`) parse the same way, with ANSI stripped.
  const tap = '\u001b[32m# tests 7\u001b[0m\n# pass 7\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'
  const parsed = parseSuiteSummary(tap)
  assert.equal(parsed.tests, 7)
  assert.equal(parsed.pass, 7)
  assert.equal(parsed.fail, 0)
  assert.equal(parsed.skipped, 0)
})

test('evaluateSuiteSummary accepts a clean run', () => {
  const verdict = evaluateSuiteSummary(parseSuiteSummary(SUMMARY_OUTPUT))
  assert.equal(verdict.ok, true)
  assert.deepEqual(verdict.errors, [])
  assert.equal(verdict.total, 303)
})

test('evaluateSuiteSummary rejects skipped, todo and cancelled tests', () => {
  for (const field of ['skipped', 'todo', 'cancelled']) {
    const output = SUMMARY_OUTPUT.replace(`ℹ ${field} 0`, `ℹ ${field} 2`)
    const verdict = evaluateSuiteSummary(parseSuiteSummary(output))
    assert.equal(verdict.ok, false, `${field} must fail the count gate`)
    assert.ok(
      verdict.errors.some((error) => new RegExp(`2 ${field} test`).test(error)),
      verdict.errors.join('\n'),
    )
  }
})

test('evaluateSuiteSummary rejects failures and missing summary lines', () => {
  const failed = evaluateSuiteSummary(parseSuiteSummary(SUMMARY_OUTPUT.replace('ℹ fail 0', 'ℹ fail 3')))
  assert.equal(failed.ok, false)
  assert.ok(failed.errors.some((error) => /3 test\(s\) failed/.test(error)), failed.errors.join('\n'))
  const truncated = evaluateSuiteSummary(parseSuiteSummary('ℹ tests 303\nℹ fail 0\n'))
  assert.equal(truncated.ok, false)
  for (const field of ['skipped', 'todo', 'cancelled']) {
    assert.ok(
      truncated.errors.some((error) => error.includes(`ℹ ${field} N`)),
      truncated.errors.join('\n'),
    )
  }
})
