import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseCsv, toNumber, timeColumn, numberColumn, columnIndex } from '../dist/lib/chart/csv.js'

test('parses a header and rows, trimming cells and dropping blank lines', () => {
  const table = parseCsv('a,b\r\n1,2\r\n\r\n3,4\r\n')
  assert.deepEqual(table.header, ['a', 'b'])
  assert.deepEqual(table.rows, [
    ['1', '2'],
    ['3', '4'],
  ])
})

test('handles quoted fields, doubled quotes and embedded commas', () => {
  const table = parseCsv('name,note\n"a,b","say ""hi"""\n')
  assert.deepEqual(table.rows, [['a,b', 'say "hi"']])
})

test('rejects an unterminated quoted field instead of returning partial data', () => {
  assert.throws(() => parseCsv('a\n"oops\n'), /unterminated/)
})

test('toNumber maps blanks and invalid cells to null', () => {
  assert.equal(toNumber(' 1.5 '), 1.5)
  assert.equal(toNumber('-2'), -2)
  assert.equal(toNumber(''), null)
  assert.equal(toNumber(undefined), null)
  assert.equal(toNumber('n/a'), null)
})

test('column helpers find timestamp and numeric columns', () => {
  const table = parseCsv('trade_date,open,close\n2024-01-02,10,11\n2024-01-03,,12\n')
  assert.equal(columnIndex(table, 'close'), 2)
  assert.deepEqual(timeColumn(table), ['2024-01-02', '2024-01-03'])
  assert.deepEqual(numberColumn(table, 'close'), [11, 12])
  assert.deepEqual(numberColumn(table, 'open'), [10, null])
  assert.deepEqual(numberColumn(table, 'missing'), [])
})
