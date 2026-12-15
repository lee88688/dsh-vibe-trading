import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  checkTestCounts,
  findTestCountMentions,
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
