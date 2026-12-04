/**
 * Small, dependency-free CSV reader for the backtest artifacts.
 *
 * The artifacts are engine-written: plain comma-separated text with a header and
 * no embedded newlines inside fields. Quoted fields are still handled so a
 * hand-edited file cannot corrupt the chart; parse errors are reported instead of
 * throwing a raw exception into the route.
 */

export interface CsvTable {
  header: string[]
  /** Each row is aligned with `header`; missing cells are `undefined`. */
  rows: string[][]
}

const MAX_CSV_CHARS = 32 * 1024 * 1024

/** Parse one CSV document. Throws `Error` with a stable message on malformed input. */
export function parseCsv(text: string): CsvTable {
  if (typeof text !== 'string') throw new Error('csv: expected text')
  if (text.length > MAX_CSV_CHARS) throw new Error(`csv: input larger than ${MAX_CSV_CHARS} characters`)
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let sawQuote = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        field += char
      }
      continue
    }
    if (char === '"' && field === '' && !sawQuote) {
      quoted = true
      sawQuote = true
      continue
    }
    if (char === ',') {
      row.push(field)
      field = ''
      sawQuote = false
      continue
    }
    if (char === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      sawQuote = false
      continue
    }
    if (char === '\r') continue
    field += char
  }
  if (quoted) throw new Error('csv: unterminated quoted field')
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  if (rows.length === 0) return { header: [], rows: [] }
  const header = rows[0]!.map((cell) => cell.trim())
  return { header, rows: rows.slice(1).filter((cells) => cells.some((cell) => cell !== '')) }
}

/** Parse a numeric cell; empty/NaN cells become `null` so charts can skip them. */
export function toNumber(value: string | undefined): number | null {
  if (value === undefined) return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

/** Zero-based column index by header name; `-1` when absent. */
export function columnIndex(table: CsvTable, name: string): number {
  return table.header.findIndex((column) => column === name)
}

/** Read one column as numbers; unknown columns yield `null`. */
export function numberColumn(table: CsvTable, name: string): Array<number | null> {
  const index = columnIndex(table, name)
  if (index < 0) return []
  return table.rows.map((cells) => toNumber(cells[index]))
}

/** Read a column as trimmed strings. */
export function stringColumn(table: CsvTable, name: string): string[] {
  const index = columnIndex(table, name)
  if (index < 0) return []
  return table.rows.map((cells) => (cells[index] ?? '').trim())
}

/** Find the first timestamp-like column in a table. */
export function timeColumn(table: CsvTable): string[] {
  for (const candidate of ['timestamp', 'trade_date', 'date', 'time']) {
    if (columnIndex(table, candidate) >= 0) return stringColumn(table, candidate)
  }
  return table.rows.map((cells) => (cells[0] ?? '').trim())
}
