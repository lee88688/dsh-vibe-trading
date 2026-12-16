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

test('malformed input and edge documents are handled without leaking raw exceptions', () => {
  assert.throws(() => parseCsv(123), /expected text/)
  assert.deepEqual(parseCsv(''), { header: [], rows: [] })
  assert.deepEqual(parseCsv('a,b\n'), { header: ['a', 'b'], rows: [] })
  // A single column without a trailing newline still yields one row.
  assert.deepEqual(parseCsv('x\n1'), { header: ['x'], rows: [['1']] })
  // Quoted newlines stay inside the field.
  const embedded = parseCsv('a,b\n"line1\nline2",2\n')
  assert.deepEqual(embedded.rows, [['line1\nline2', '2']])
  // A quote in the middle of an unquoted field is kept literally.
  assert.deepEqual(parseCsv('a\nhe said "hi"\n').rows, [['he said "hi"']])

  // Non-finite numeric cells become null (never NaN/Infinity in the payload).
  assert.equal(toNumber('Infinity'), null)
  assert.equal(toNumber('-Infinity'), null)
  assert.equal(toNumber('NaN'), null)
  assert.equal(toNumber('1e3'), 1000)

  // Without a known timestamp header the first column is used as time.
  const fallback = parseCsv('when,close\n2024-01-02,11\n')
  assert.deepEqual(timeColumn(fallback), ['2024-01-02'])
})
