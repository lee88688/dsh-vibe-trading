import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseAnnotations } from '../dist/lib/chart/annotations.js'

const bars = [
  ['2024-01-01', 10, 10.5, 9.8, 10.2, 1000],
  ['2024-01-02', 10.2, 10.6, 10.0, 10.4, 1100],
  ['2024-01-03', 10.4, 10.9, 10.1, 10.8, 1200],
  ['2024-01-04', 10.8, 11.0, 10.5, 10.6, 900],
]
const symbols = new Map([['TEST.SH', bars]])
const multi = new Map([
  ['TEST.SH', bars],
  ['OTHER.SH', bars],
])

test('accepts the three drawing families and fills the single-symbol default', () => {
  const result = parseAnnotations(
    [
      { type: 'line', mode: 'horizontal', price: 10.4, label: '压力位', tone: 'warn', lineStyle: 'dashed' },
      { type: 'line', mode: 'vertical', time: '2024-01-02' },
      {
        type: 'line',
        mode: 'segment',
        from: { time: '2024-01-01', price: 10.2 },
        to: { time: '2024-01-03', price: 10.8 },
        extend: 'right',
      },
      { type: 'box', from: { time: '2024-01-01', price: 9.9 }, to: { time: '2024-01-03', price: 10.6 } },
      { type: 'point', time: '2024-01-02', price: 10.4, icon: 'arrowUp', label: '突破' },
    ],
    symbols,
    'TEST.SH',
  )
  assert.equal(result.notes.length, 0)
  assert.equal(result.annotations.length, 5)
  assert.deepEqual(result.annotations.map((entry) => entry.type), ['line', 'line', 'line', 'box', 'point'])
  assert.equal(result.annotations[0].symbol, 'TEST.SH')
  assert.equal(result.annotations[0].tone, 'warn')
  assert.equal(result.annotations[1].mode, 'vertical')
  assert.equal(result.annotations[2].extend, 'right')
  assert.equal(result.annotations[4].icon, 'arrowUp')
})

test('infers line mode from the supplied fields', () => {
  const result = parseAnnotations(
    [
      { type: 'line', price: 10.2 },
      { type: 'line', time: '2024-01-03' },
      {
        type: 'line',
        from: { time: '2024-01-01', price: 10.2 },
        to: { time: '2024-01-04', price: 10.6 },
      },
    ],
    symbols,
    'TEST.SH',
  )
  assert.deepEqual(result.annotations.map((entry) => entry.mode), ['horizontal', 'vertical', 'segment'])
})

test('skips geometry outside the bars and records one note per family', () => {
  const result = parseAnnotations(
    [
      { type: 'line', price: 99 },
      { type: 'line', time: '2024-02-01' },
      { type: 'box', from: { time: '2024-01-01', price: 9.9 }, to: { time: '2024-01-02', price: 99 } },
      { type: 'point', time: '2024-01-02', price: 10.4 },
      { type: 'point', time: '2024-01-02', price: 10.4, icon: 'nope' },
      { type: 'unknown' },
    ],
    symbols,
    'TEST.SH',
  )
  assert.equal(result.annotations.length, 2)
  assert.equal(result.annotations[1].icon, 'circle')
  assert.ok(result.notes.length >= 4)
})

test('requires an explicit symbol on multi-symbol runs', () => {
  const result = parseAnnotations(
    [
      { type: 'line', price: 10.4 },
      { type: 'line', symbol: 'OTHER.SH', price: 10.4 },
      { type: 'line', symbol: 'MISSING.SH', price: 10.4 },
    ],
    multi,
  )
  assert.equal(result.annotations.length, 1)
  assert.equal(result.annotations[0].symbol, 'OTHER.SH')
  assert.ok(result.notes.some((note) => note.includes('symbol')))
})

test('clips labels and normalizes style defaults', () => {
  const result = parseAnnotations(
    [
      {
        type: 'line',
        symbol: 'TEST.SH',
        price: 10.4,
        label: 'x'.repeat(100),
        tone: 'bogus',
        lineStyle: 'bogus',
        width: 9,
      },
    ],
    symbols,
    'TEST.SH',
  )
  assert.equal(result.annotations[0].label.length, 60)
  assert.equal(result.annotations[0].tone, 'accent')
  assert.equal(result.annotations[0].lineStyle, 'solid')
  assert.equal(result.annotations[0].width, 1)
})
