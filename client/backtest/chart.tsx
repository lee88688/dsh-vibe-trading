/**
 * The backtest chart itself: candlesticks + overlays, one sub-indicator pane,
 * target/actual weights, equity vs benchmark, and the drawdown underwater curve.
 *
 * All panes are created from the payload every time a control changes. The data
 * is a few thousand points per series, so rebuilding is cheap and keeps the
 * imperative chart API contained in this one effect.
 */
import React from 'react'
import {
  AreaSeries,
  CandlestickSeries,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
} from 'lightweight-charts'

import type { ChartBar, ChartIndicator, ChartPayload, ChartTrade } from '../../src/lib/chart/types'
import type { DrawdownZone } from '../../src/lib/chart/diagnosis'
import { overlaySeries, subSeries, type Point } from '../../src/lib/chart/indicators'
import { createAnnotationPrimitive } from './annotations'
import { createZonePrimitive } from './zones'

export type RangeKey = '1M' | '3M' | '6M' | '1Y' | 'ALL'
export type SubKind = ChartIndicator['kind'] | 'volume'

/** One drawdown episode selected in the table, zoomed to on the chart. */
export interface ChartFocus {
  start: string
  end: string
  nonce: number
}

export interface BacktestChartProps {
  payload: ChartPayload
  symbol: string
  overlayIds: string[]
  subKind: SubKind
  range: RangeKey
  /** Drawdown bands of the top episodes. */
  zones: DrawdownZone[]
  /** Table-driven zoom target; `null` keeps the range selector in charge. */
  focus: ChartFocus | null
  /** Increments when the host theme changes so the palette is re-read. */
  themeTick: number
}

const OVERLAY_COLORS = ['#f59e0b', '#8b5cf6', '#3b82f6', '#ec4899', '#10b981', '#f97316']
const SYMBOL_COLORS = ['#3b82f6', '#f59e0b', '#10b981', '#ec4899', '#8b5cf6', '#ef4444', '#14b8a6', '#f97316']
const RANGE_BARS: Record<RangeKey, number> = { '1M': 22, '3M': 63, '6M': 126, '1Y': 252, ALL: Number.POSITIVE_INFINITY }

interface Palette {
  background: string
  text: string
  border: string
  grid: string
  up: string
  down: string
  muted: string
}

/** Read DSK theme tokens from the live document, with safe fallbacks. */
function readPalette(): Palette {
  const fallback: Palette = {
    background: '#ffffff',
    text: '#3c3c3d',
    border: '#0000001f',
    grid: '#0000000a',
    up: '#26a69a',
    down: '#ef5350',
    muted: '#7f8287',
  }
  if (typeof document === 'undefined') return fallback
  const style = getComputedStyle(document.body)
  const token = (name: string, base: string): string => {
    const value = style.getPropertyValue(name).trim()
    return value === '' ? base : value
  }
  return {
    background: token('--dsw-alias-bg-base', fallback.background),
    text: token('--dsw-alias-label-primary', fallback.text),
    border: token('--dsw-alias-border-l2', fallback.border),
    grid: token('--dsw-alias-border-l1', fallback.grid),
    up: token('--dsw-alias-state-success-primary', fallback.up),
    down: token('--dsw-alias-state-error-primary', fallback.down),
    muted: token('--dsw-alias-label-secondary', fallback.muted),
  }
}

function barTimes(bars: ChartBar[]): Set<string> {
  return new Set(bars.map((bar) => bar[0]))
}

function markersFor(trades: ChartTrade[], times: Set<string>): any[] {
  return trades
    .filter((trade) => times.has(trade.time))
    .map((trade) => ({
      time: trade.time,
      position: trade.side === 'buy' ? 'belowBar' : 'aboveBar',
      color: trade.side === 'buy' ? '#26a69a' : '#ef5350',
      shape: trade.side === 'buy' ? 'arrowUp' : 'arrowDown',
      text: `${trade.side === 'buy' ? 'B' : 'S'}${trade.event === 'exit' && trade.pnl !== null ? ` ${trade.pnl.toFixed(0)}` : ''}`,
    }))
}

function setRange(chart: any, bars: ChartBar[], range: RangeKey): void {
  const count = bars.length
  const visible = RANGE_BARS[range]
  if (visible === Number.POSITIVE_INFINITY || visible >= count) {
    chart.timeScale().fitContent()
    return
  }
  chart.timeScale().setVisibleLogicalRange({ from: count - visible, to: count - 1 })
}

export function BacktestChart(props: BacktestChartProps): React.ReactElement {
  const hostRef = React.useRef<HTMLDivElement | null>(null)
  const visibleSeries = props.payload.series.filter((entry) => entry.symbol === props.symbol)
  const derivedIndicators = props.payload.spec.indicators.filter(
    (entry) => entry.pane === 'separate' && entry.input !== undefined,
  )
  const annotationSignature = JSON.stringify(props.payload.annotations.filter((entry) => entry.symbol === props.symbol))
  const seriesSignature = visibleSeries
    .map((entry) => `${entry.id}:${entry.points.length}:${entry.points[0]?.value ?? ''}:${entry.points.at(-1)?.value ?? ''}`)
    .join(',')
  const derivedSignature = derivedIndicators.map((entry) => `${entry.id}:${JSON.stringify(entry.input)}`).join(',')
  // 730 is the base pane sum (300+110+90+130+100); a smaller chart makes
  // lightweight-charts reject every setHeight() and collapses the sub-panes.
  const chartHeight = 730 + visibleSeries.length * 100 + derivedIndicators.length * 80
  const dependency = `${props.symbol}|${props.overlayIds.join(',')}|${props.subKind}|${props.range}|${props.focus?.nonce ?? 'none'}|${props.zones.length}|${props.themeTick}|${annotationSignature}|${seriesSignature}|${derivedSignature}`

  React.useEffect(() => {
    const host = hostRef.current
    if (host === null) return
    const palette = readPalette()
    const chart = createChart(host, {
      width: host.clientWidth || 640,
      height: chartHeight,
      layout: {
        background: { color: palette.background },
        textColor: palette.text,
        fontFamily: 'inherit',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: palette.grid },
        horzLines: { color: palette.grid },
      },
      rightPriceScale: { borderColor: palette.border },
      timeScale: { borderColor: palette.border, timeVisible: false, rightOffset: 2 },
      crosshair: { mode: CrosshairMode.Normal },
    })

    // Pane 0 is created with the chart; add the four base panes plus one pane
    // per host-recomputed custom series for the selected symbol.
    for (let index = 0; index < 4 + visibleSeries.length + derivedIndicators.length; index += 1) chart.addPane()
    const symbol = props.payload.symbols.find((entry) => entry.code === props.symbol) ?? props.payload.symbols[0]
    const bars = symbol?.bars ?? []
    const times = bars.map((bar) => bar[0])

    const candle = chart.addSeries(CandlestickSeries, {
      upColor: palette.up,
      downColor: palette.down,
      borderVisible: false,
      wickUpColor: palette.up,
      wickDownColor: palette.down,
    }, 0)
    candle.setData(bars.map((bar) => ({ time: bar[0], open: bar[1], high: bar[2], low: bar[3], close: bar[4] })))
    const markers = markersFor(
      props.payload.trades.filter((trade) => trade.code === symbol?.code),
      barTimes(bars),
    )
    if (markers.length > 0) createSeriesMarkers(candle, markers)
    // Drawdown bands are painted behind the series; a selected episode is stronger.
    candle.attachPrimitive(createZonePrimitive(props.zones, props.focus?.start) as any)
    const symbolAnnotations = props.payload.annotations.filter((entry) => entry.symbol === symbol?.code)
    if (symbolAnnotations.length > 0) {
      candle.attachPrimitive(createAnnotationPrimitive(symbolAnnotations, palette) as any)
    }

    // Overlay lines (MA/EMA/BOLL) on the price pane.
    let overlayColor = 0
    for (const id of props.overlayIds) {
      const indicator = props.payload.spec.indicators.find((entry) => entry.id === id)
      if (indicator === undefined) continue
      const color = OVERLAY_COLORS[overlayColor % OVERLAY_COLORS.length]!
      overlayColor += 1
      for (const series of overlaySeries(bars, indicator)) {
        if (series.points.length === 0) continue
        const line = chart.addSeries(LineSeries, { color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, 0)
        line.setData(series.points)
      }
    }

    // Sub pane: volume histogram or the selected strategy indicator.
    if (props.subKind === 'volume') {
      const volume = chart.addSeries(HistogramSeries, { priceFormat: { type: 'volume' }, priceLineVisible: false, lastValueVisible: false }, 1)
      volume.setData(
        bars.map((bar) => ({
          time: bar[0],
          value: bar[5],
          color: bar[4] >= bar[1] ? palette.up : palette.down,
        })),
      )
    } else {
      const indicator = props.payload.spec.indicators.find(
        (entry) => entry.kind === props.subKind && entry.pane === 'separate',
      )
      const seriesList = subSeries(bars, props.subKind, indicator?.params ?? { window: indicator?.window })
      for (const series of seriesList) {
        if (series.points.length === 0) continue
        const definition = series.type === 'histogram' ? HistogramSeries : LineSeries
        const api = chart.addSeries(definition, { priceLineVisible: false, lastValueVisible: false }, 1)
        api.setData(series.points)
      }
    }

    // Weights pane: target weights per symbol (solid) and the selected symbol's
    // actual weights (dashed) so execution drift is visible.
    const weightDates = props.payload.weights.dates
    if (weightDates.length > 0) {
      props.payload.symbols.forEach((entry, index) => {
        const values = props.payload.weights.target[entry.code]
        if (values === undefined) return
        const line = chart.addSeries(LineSeries, {
          color: SYMBOL_COLORS[index % SYMBOL_COLORS.length],
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
        }, 2)
        line.setData(weightDates.map((time, cursor) => ({ time, value: values[cursor] ?? 0 })))
      })
      const actual = props.payload.weights.actual[symbol?.code ?? '']
      if (actual !== undefined) {
        const line = chart.addSeries(LineSeries, {
          color: palette.muted,
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          priceLineVisible: false,
          lastValueVisible: false,
        }, 2)
        line.setData(weightDates.map((time, cursor) => ({ time, value: actual[cursor] ?? 0 })))
      }
    }

    // Equity vs benchmark, then the underwater curve.
    const equity = props.payload.equity
    const equitySeries = chart.addSeries(LineSeries, { color: '#3b82f6', lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, 3)
    equitySeries.setData(equity.dates.map((time, index) => ({ time, value: equity.equity[index] ?? 0 })))
    equitySeries.attachPrimitive(createZonePrimitive(props.zones, props.focus?.start) as any)
    const hasBenchmark = equity.benchmark.some((value) => value !== null)
    if (hasBenchmark) {
      const benchmark = chart.addSeries(LineSeries, {
        color: palette.muted,
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        priceLineVisible: false,
        lastValueVisible: false,
      }, 3)
      benchmark.setData(
        equity.dates
          .map((time, index) => ({ time, value: equity.benchmark[index] }))
          .filter((point): point is { time: string; value: number } => point.value !== null),
      )
    }
    const drawdown = chart.addSeries(AreaSeries, {
      lineColor: '#ef5350',
      topColor: '#ef535033',
      bottomColor: '#ef53500f',
      priceLineVisible: false,
      lastValueVisible: false,
    }, 4)
    drawdown.setData(equity.dates.map((time, index) => ({ time, value: (equity.drawdown[index] ?? 0) * 100 })))
    drawdown.attachPrimitive(createZonePrimitive(props.zones, props.focus?.start) as any)

    // Host-recomputed custom series, one pane each.
    visibleSeries.forEach((entry, index) => {
      if (entry.points.length === 0) return
      const line = chart.addSeries(LineSeries, {
        color: OVERLAY_COLORS[index % OVERLAY_COLORS.length],
        lineWidth: 1,
        priceLineVisible: false,
        lastValueVisible: false,
        title: entry.label,
      }, 5 + index)
      line.setData(entry.points)
    })

    // Indicators declared on a non-close input (e.g. MA of z-score) cannot share
    // the price scale or the fixed sub pane; give each its own pane.
    derivedIndicators.forEach((indicator, index) => {
      const paneIndex = 5 + visibleSeries.length + index
      const color = OVERLAY_COLORS[(index + 2) % OVERLAY_COLORS.length]!
      const seriesList =
        indicator.kind === 'ma' || indicator.kind === 'ema' || indicator.kind === 'boll'
          ? overlaySeries(bars, indicator).map((entry) => ({ ...entry, type: 'line' as const }))
          : subSeries(
              bars,
              indicator.kind,
              indicator.params ?? { window: indicator.window },
              indicator.input,
            )
      for (const series of seriesList) {
        if (series.points.length === 0) continue
        const api = chart.addSeries(series.type === 'histogram' ? HistogramSeries : LineSeries, {
          color,
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
          title: series.label,
        }, paneIndex)
        api.setData(series.points)
      }
    })

    // Pane proportions are applied after every series exists. setHeight() is
    // rejected when the requested sum differs from the chart layout; stretch
    // factors are relative, so they survive later relayouts.
    const panes = chart.panes()
    const paneHeights = [300, 110, 90, 130, 100]
    for (let index = 0; index < visibleSeries.length; index += 1) paneHeights.push(100)
    for (let index = 0; index < derivedIndicators.length; index += 1) paneHeights.push(80)
    const totalHeight = paneHeights.reduce((sum, height) => sum + height, 0)
    paneHeights.forEach((height, index) => {
      panes[index]?.setStretchFactor(height / totalHeight)
    })

    if (props.focus !== null) {
      // Table row selection wins over the range selector until the range changes.
      chart.timeScale().setVisibleRange({ from: props.focus.start, to: props.focus.end } as any)
    } else {
      setRange(chart, bars, props.range)
    }

    const observer = new ResizeObserver(() => {
      chart.applyOptions({ width: host.clientWidth || 640 })
    })
    observer.observe(host)

    return () => {
      observer.disconnect()
      chart.remove()
    }
    // The dependency string covers every value the effect reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dependency])

  return React.createElement('div', {
    className: 'dvt-bt-chart',
    ref: hostRef,
    style: { height: `${chartHeight}px` },
  })
}
