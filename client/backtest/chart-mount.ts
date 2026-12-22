/**
 * Imperative lightweight-charts mount for one backtest payload.
 *
 * Kept separate from the React wrapper so the chart build can be driven by a
 * fake runtime in unit tests (no canvas or browser needed) and so the React
 * effect only has to decide *when* to mount, update the view, or tear down.
 *
 * Rebuild rules:
 * - a new `payload` identity, symbol, overlay set, sub selection or theme tick
 *   rebuilds the chart;
 * - `range` and `focus` changes never rebuild: they only move the visible range
 *   and repaint the drawdown-zone highlight through the shared focus state;
 * - `zones` are derived from the payload by the panel, so they are read from the
 *   latest props at build time and never appear in the React build dependency.
 */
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

import type { DrawdownZone } from '../../src/lib/chart/diagnosis.ts'
import { overlaySeries, subSeries } from '../../src/lib/chart/indicators.ts'
import type { ChartBar, ChartPayload, ChartTime } from '../../src/lib/chart/types.ts'
import { createAnnotationPrimitive } from './annotations.ts'
import {
  alphaColor,
  buildPaneLayout,
  effectiveIndicator,
  logicalRangeFor,
  markersFor,
  normalizedIndicator,
  resolveSubSelection,
  usesNumericTime,
  type ChartFocus,
  type RangeKey,
} from './model.ts'
import { ZONE_FILL, createZonePrimitive, type ZoneFocusState } from './zones.ts'

export interface Palette {
  background: string
  text: string
  border: string
  grid: string
  up: string
  down: string
  muted: string
  accent: string
  warn: string
}

const FALLBACK_PALETTE: Palette = {
  background: '#ffffff',
  text: '#3c3c3d',
  border: '#0000001f',
  grid: '#0000000a',
  up: '#26a69a',
  down: '#ef5350',
  muted: '#7f8287',
  accent: '#3b82f6',
  warn: '#b45309',
}

/** Read DSH theme tokens from the live document, with safe fallbacks. */
export function readPalette(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): Palette {
  if (doc === undefined || doc.body === undefined || doc.body === null || typeof getComputedStyle !== 'function') {
    return { ...FALLBACK_PALETTE }
  }
  let style: CSSStyleDeclaration
  try {
    style = getComputedStyle(doc.body)
  } catch {
    return { ...FALLBACK_PALETTE }
  }
  const token = (name: string, base: string): string => {
    const value = style.getPropertyValue(name).trim()
    return value === '' ? base : value
  }
  return {
    background: token('--dsw-alias-bg-base', FALLBACK_PALETTE.background),
    text: token('--dsw-alias-label-primary', FALLBACK_PALETTE.text),
    border: token('--dsw-alias-border-l2', FALLBACK_PALETTE.border),
    grid: token('--dsw-alias-border-l1', FALLBACK_PALETTE.grid),
    up: token('--dsw-alias-state-success-primary', FALLBACK_PALETTE.up),
    down: token('--dsw-alias-state-error-primary', FALLBACK_PALETTE.down),
    muted: token('--dsw-alias-label-secondary', FALLBACK_PALETTE.muted),
    accent: token('--dsw-alias-link', FALLBACK_PALETTE.accent),
    warn: token('--dsw-alias-state-warn-primary', FALLBACK_PALETTE.warn),
  }
}

/** Font family of the host body, or `undefined` to let the library default apply. */
export function readFontFamily(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): string | undefined {
  if (doc === undefined || doc.body === undefined || doc.body === null || typeof getComputedStyle !== 'function') return undefined
  try {
    const family = getComputedStyle(doc.body).fontFamily.trim()
    return family === '' ? undefined : family
  } catch {
    return undefined
  }
}

/** Pluggable chart primitives; tests pass a fake runtime, the browser uses LWC. */
export interface ChartRuntime {
  createChart(host: any, options: any): any
  createSeriesMarkers(series: any, markers: any[]): any
  series: { candlestick: any; line: any; area: any; histogram: any }
  lineStyle: { dashed: any; dotted: any }
  crosshairMode: { normal: any }
}

export const defaultChartRuntime: ChartRuntime = {
  createChart: (host, options) => createChart(host, options) as any,
  createSeriesMarkers: (series, markers) => createSeriesMarkers(series, markers) as any,
  series: {
    candlestick: CandlestickSeries,
    line: LineSeries,
    area: AreaSeries,
    histogram: HistogramSeries,
  },
  lineStyle: { dashed: LineStyle.Dashed, dotted: LineStyle.Dotted },
  crosshairMode: { normal: CrosshairMode.Normal },
}

export interface MountChartOptions {
  payload: ChartPayload
  symbol: string
  overlayIds: string[]
  /** Encoded sub-pane selection (`volume` / `indicator:<id>` / `kind:<kind>`). */
  subValue: string
  range: RangeKey
  zones: DrawdownZone[]
  focus: ChartFocus | null
  runtime?: ChartRuntime
  palette?: Palette
  /** `''` explicitly omits `layout.fontFamily`; omitted reads the live body font. */
  fontFamily?: string
}

export interface ChartController {
  chart: any
  /** Current chart pixel size (used for forced repaints on focus changes). */
  size(): { width: number; height: number }
  /** Update zoom/focus without rebuilding the chart. */
  setView(range: RangeKey, focus: ChartFocus | null): void
  /** Resize the chart to the container width. */
  resize(width: number): void
  destroy(): void
}

const OVERLAY_COLORS = ['#f59e0b', '#8b5cf6', '#3b82f6', '#ec4899', '#10b981', '#f97316']
const SYMBOL_COLORS = ['#3b82f6', '#f59e0b', '#10b981', '#ec4899', '#8b5cf6', '#ef4444', '#14b8a6', '#f97316']

function initialWidth(host: any): number {
  const width = typeof host?.clientWidth === 'number' ? host.clientWidth : 0
  return width > 0 ? width : 640
}

/**
 * Build the chart, all panes/series/primitive attachments, and return a
 * controller for view-only updates. Throws if the runtime/host cannot create a
 * chart (the React wrapper catches and offers a retry).
 */
export function mountBacktestChart(host: any, options: MountChartOptions): ChartController {
  const runtime = options.runtime ?? defaultChartRuntime
  const payload = options.payload
  const palette = options.palette ?? readPalette()
  const fontFamily = options.fontFamily !== undefined ? options.fontFamily : readFontFamily()
  const symbolEntry = payload.symbols.find((entry) => entry.code === options.symbol) ?? payload.symbols[0]
  const symbolCode = symbolEntry?.code ?? options.symbol
  const bars: ChartBar[] = symbolEntry?.bars ?? []
  const visibleSeries = payload.series.filter((entry) => entry.symbol === symbolCode)
  const derivedIndicators = payload.spec.indicators.filter(
    (entry) => entry.pane === 'separate' && entry.input !== undefined,
  )
  const paneLayout = buildPaneLayout(payload, symbolCode)
  const numericTime = usesNumericTime(payload, symbolCode)
  const size = { width: initialWidth(host), height: paneLayout.totalHeight }

  const layout: any = {
    background: { color: palette.background },
    textColor: palette.text,
    fontSize: 11,
  }
  // Never pass `fontFamily: 'inherit'`: the canvas API cannot resolve CSS
  // inheritance, so resolve the body font explicitly or leave the library default.
  if (fontFamily !== undefined && fontFamily !== '') layout.fontFamily = fontFamily

  const chart = runtime.createChart(host, {
    width: size.width,
    height: size.height,
    layout,
    grid: {
      vertLines: { color: palette.grid },
      horzLines: { color: palette.grid },
    },
    rightPriceScale: { borderColor: palette.border },
    timeScale: {
      borderColor: palette.border,
      timeVisible: numericTime,
      secondsVisible: false,
      rightOffset: 2,
    },
    crosshair: { mode: runtime.crosshairMode.normal },
  })

  try {
    // Pane 0 comes with the chart; add the four remaining base panes plus one
    // pane per host-recomputed custom series and per derived indicator.
    for (let index = 0; index < 4 + visibleSeries.length + derivedIndicators.length; index += 1) chart.addPane()

    const zoneFocus: ZoneFocusState = { focusedStart: undefined }
    const zoneColors = { zone: ZONE_FILL, focus: alphaColor(palette.down, 0.14) }
    const attachZones = (series: any): void => {
      series.attachPrimitive(createZonePrimitive(options.zones, zoneFocus, zoneColors) as any)
    }

    const candle = chart.addSeries(
      runtime.series.candlestick,
      {
        upColor: palette.up,
        downColor: palette.down,
        borderVisible: false,
        wickUpColor: palette.up,
        wickDownColor: palette.down,
      },
      0,
    )
    candle.setData(bars.map((bar) => ({ time: bar[0], open: bar[1], high: bar[2], low: bar[3], close: bar[4] })))
    const markers = markersFor(
      payload.trades.filter((trade) => trade.code === symbolCode),
      new Set<ChartTime>(bars.map((bar) => bar[0])),
      { up: palette.up, down: palette.down },
    )
    if (markers.length > 0) runtime.createSeriesMarkers(candle, markers)
    attachZones(candle)

    const symbolAnnotations = payload.annotations.filter((entry) => entry.symbol === symbolCode)
    if (symbolAnnotations.length > 0) {
      candle.attachPrimitive(createAnnotationPrimitive(symbolAnnotations, palette) as any)
    }

    // Overlay lines (MA/EMA/BOLL) on the price pane.
    let overlayColor = 0
    for (const id of options.overlayIds) {
      const indicator = payload.spec.indicators.find((entry) => entry.id === id)
      if (indicator === undefined) continue
      const color = OVERLAY_COLORS[overlayColor % OVERLAY_COLORS.length]!
      overlayColor += 1
      for (const series of overlaySeries(bars, normalizedIndicator(indicator))) {
        if (series.points.length === 0) continue
        const line = chart.addSeries(
          runtime.series.line,
          { color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false },
          0,
        )
        line.setData(series.points)
      }
    }

    // Sub pane: volume histogram or the selected strategy indicator (by id, so
    // same-kind indicators with different parameters stay selectable).
    const plan = resolveSubSelection(payload.spec, options.subValue)
    if (plan.mode === 'volume') {
      const volume = chart.addSeries(
        runtime.series.histogram,
        { priceFormat: { type: 'volume' }, priceLineVisible: false, lastValueVisible: false },
        1,
      )
      volume.setData(
        bars.map((bar) => ({
          time: bar[0],
          value: bar[5],
          color: bar[4] >= bar[1] ? palette.up : palette.down,
        })),
      )
    } else {
      const indicator = plan.mode === 'indicator' ? plan.indicator : undefined
      const kind = plan.mode === 'indicator' ? plan.indicator.kind : plan.kind
      if (kind === 'ma' || kind === 'ema' || kind === 'boll') {
        const normalized = indicator === undefined ? undefined : normalizedIndicator(indicator)
        const seriesList = normalized === undefined ? [] : overlaySeries(bars, normalized)
        for (const series of seriesList) {
          if (series.points.length === 0) continue
          const line = chart.addSeries(
            runtime.series.line,
            { priceLineVisible: false, lastValueVisible: false },
            1,
          )
          line.setData(series.points)
        }
      } else {
        const seriesList = subSeries(bars, kind, plan.effective, indicator?.input)
        for (const series of seriesList) {
          if (series.points.length === 0) continue
          const definition = series.type === 'histogram' ? runtime.series.histogram : runtime.series.line
          const api = chart.addSeries(definition, { priceLineVisible: false, lastValueVisible: false }, 1)
          api.setData(series.points)
        }
      }
    }

    // Weights pane: target weights per symbol (solid) and the selected symbol's
    // actual weights (dashed) so execution drift is visible.
    const weightDates = payload.weights.dates
    if (weightDates.length > 0) {
      payload.symbols.forEach((entry, index) => {
        const values = payload.weights.target[entry.code]
        if (values === undefined) return
        const line = chart.addSeries(
          runtime.series.line,
          {
            color: SYMBOL_COLORS[index % SYMBOL_COLORS.length],
            lineWidth: 1,
            priceLineVisible: false,
            lastValueVisible: false,
          },
          2,
        )
        line.setData(weightDates.map((time, cursor) => ({ time, value: values[cursor] ?? 0 })))
      })
      const actual = payload.weights.actual[symbolCode]
      if (actual !== undefined) {
        const line = chart.addSeries(
          runtime.series.line,
          {
            color: palette.muted,
            lineWidth: 1,
            lineStyle: runtime.lineStyle.dashed,
            priceLineVisible: false,
            lastValueVisible: false,
          },
          2,
        )
        line.setData(weightDates.map((time, cursor) => ({ time, value: actual[cursor] ?? 0 })))
      }
    }

    // Equity vs benchmark, then the underwater curve.
    const equity = payload.equity
    const equitySeries = chart.addSeries(
      runtime.series.line,
      { color: palette.accent, lineWidth: 1, priceLineVisible: false, lastValueVisible: false },
      3,
    )
    equitySeries.setData(equity.dates.map((time, index) => ({ time, value: equity.equity[index] ?? 0 })))
    attachZones(equitySeries)
    const benchmarkValues = Array.isArray(equity.benchmark) ? equity.benchmark : []
    const hasBenchmark = benchmarkValues.some((value) => value !== null && value !== undefined)
    if (hasBenchmark) {
      const benchmark = chart.addSeries(
        runtime.series.line,
        {
          color: palette.muted,
          lineWidth: 1,
          lineStyle: runtime.lineStyle.dotted,
          priceLineVisible: false,
          lastValueVisible: false,
        },
        3,
      )
      benchmark.setData(
        equity.dates
          .map((time, index) => ({ time, value: benchmarkValues[index] }))
          .filter(
            (point): point is { time: ChartTime; value: number } =>
              typeof point.value === 'number' && Number.isFinite(point.value),
          ),
      )
    }
    const drawdown = chart.addSeries(
      runtime.series.area,
      {
        lineColor: palette.down,
        topColor: alphaColor(palette.down, 0.2),
        bottomColor: alphaColor(palette.down, 0.06),
        priceLineVisible: false,
        lastValueVisible: false,
      },
      4,
    )
    drawdown.setData(equity.dates.map((time, index) => ({ time, value: (equity.drawdown[index] ?? 0) * 100 })))
    attachZones(drawdown)

    // Host-recomputed custom series, one pane each.
    visibleSeries.forEach((entry, index) => {
      if (entry.points.length === 0) return
      const line = chart.addSeries(
        runtime.series.line,
        {
          color: OVERLAY_COLORS[index % OVERLAY_COLORS.length],
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
          title: entry.label,
        },
        5 + index,
      )
      line.setData(entry.points)
    })

    // Indicators declared on a non-close input (e.g. MA of z-score) cannot share
    // the price scale or the fixed sub pane; give each its own pane.
    derivedIndicators.forEach((indicator, index) => {
      const paneIndex = 5 + visibleSeries.length + index
      const color = OVERLAY_COLORS[(index + 2) % OVERLAY_COLORS.length]!
      const seriesList =
        indicator.kind === 'ma' || indicator.kind === 'ema' || indicator.kind === 'boll'
          ? overlaySeries(bars, normalizedIndicator(indicator)).map((entry) => ({ ...entry, type: 'line' as const }))
          : subSeries(bars, indicator.kind, effectiveIndicator(indicator), indicator.input)
      for (const series of seriesList) {
        if (series.points.length === 0) continue
        const api = chart.addSeries(
          series.type === 'histogram' ? runtime.series.histogram : runtime.series.line,
          {
            color,
            lineWidth: 1,
            priceLineVisible: false,
            lastValueVisible: false,
            title: series.label,
          },
          paneIndex,
        )
        api.setData(series.points)
      }
    })

    // Pane proportions are applied after every series exists. The chart height is
    // the sum of the pane heights, so each stretch factor contributes exactly its
    // pane height and the layout sum still matches the chart container.
    const panes = chart.panes()
    paneLayout.heights.forEach((height, index) => {
      panes[index]?.setStretchFactor(height / paneLayout.totalHeight)
    })

    const applyZoom = (range: RangeKey, focus: ChartFocus | null): void => {
      const timeScale = chart.timeScale()
      if (focus !== null) {
        // Table row selection wins over the range selector until the range changes.
        timeScale.setVisibleRange({ from: focus.start, to: focus.end } as any)
        return
      }
      const logical = logicalRangeFor(bars, range)
      if (logical === null) timeScale.fitContent()
      else timeScale.setVisibleLogicalRange(logical)
    }

    const setView = (range: RangeKey, focus: ChartFocus | null): void => {
      const nextStart = focus?.start
      const focusChanged = zoneFocus.focusedStart !== nextStart
      zoneFocus.focusedStart = nextStart
      if (focusChanged) {
        // The zone primitive reads the shared focus state; force one repaint even
        // when the new visible range happens to equal the current one.
        chart.resize(size.width, size.height, true)
      }
      applyZoom(range, focus)
    }

    setView(options.range, options.focus)

    return {
      chart,
      size: () => ({ ...size }),
      setView,
      resize(width: number): void {
        const next = Number.isFinite(width) && width > 0 ? Math.floor(width) : 640
        size.width = next
        chart.applyOptions({ width: next })
      },
      destroy(): void {
        chart.remove()
      },
    }
  } catch (error) {
    // A partially-built chart must not leak canvas/listeners behind the error fallback.
    try {
      chart.remove()
    } catch {
      /* already torn down */
    }
    throw error
  }
}
