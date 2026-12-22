/**
 * Deterministic in-memory stand-in for the lightweight-charts runtime.
 *
 * The chart mount talks to the runtime through `createChart`,
 * `createSeriesMarkers` and the series/line-style tokens only, so these fakes
 * let tests assert pane layout, series data, markers, primitive colors and
 * incremental range/focus updates without a canvas or a browser.
 */

export function makeFakeChartRuntime() {
  const state = {
    charts: [],
    markers: [],
    primitives: [],
    /** time -> x coordinate for primitive draws (default 40). */
    coordMap: new Map(),
    defaultCoordinate: 40,
  }
  const timeToCoordinate = (time) => (state.coordMap.has(time) ? state.coordMap.get(time) : state.defaultCoordinate)

  function createChart(host, options) {
    const initialPane = {
      factor: null,
      setStretchFactor(factor) {
        initialPane.factor = factor
      },
    }
    const chart = {
      host,
      options,
      panesList: [initialPane],
      seriesList: [],
      timeScaleCalls: [],
      resizeCalls: [],
      appliedOptions: [],
      removed: false,
      addPane() {
        const pane = {
          factor: null,
          setStretchFactor(factor) {
            pane.factor = factor
          },
        }
        chart.panesList.push(pane)
        return pane
      },
      panes() {
        return chart.panesList
      },
      addSeries(definition, seriesOptions, paneIndex) {
        const series = {
          definition,
          options: seriesOptions,
          paneIndex,
          data: null,
          primitives: [],
          setData(data) {
            this.data = data
          },
          attachPrimitive(primitive) {
            this.primitives.push(primitive)
            primitive.attached?.({ chart, series: this })
            state.primitives.push({ primitive, series: this, chart })
          },
          priceToCoordinate(price) {
            return price
          },
        }
        chart.seriesList.push(series)
        return series
      },
      timeScale() {
        return {
          setVisibleRange(range) {
            chart.timeScaleCalls.push({ type: 'setVisibleRange', range })
          },
          setVisibleLogicalRange(range) {
            chart.timeScaleCalls.push({ type: 'setVisibleLogicalRange', range })
          },
          fitContent() {
            chart.timeScaleCalls.push({ type: 'fitContent' })
          },
          timeToCoordinate,
        }
      },
      applyOptions(next) {
        chart.appliedOptions.push(next)
      },
      resize(width, height, force) {
        chart.resizeCalls.push({ width, height, force })
        chart.size = { width, height }
      },
      remove() {
        chart.removed = true
      },
    }
    state.charts.push(chart)
    return chart
  }

  const runtime = {
    createChart,
    createSeriesMarkers(series, markers) {
      state.markers.push({ series, markers })
      return { setMarkers() {} }
    },
    series: { candlestick: 'candlestick', line: 'line', area: 'area', histogram: 'histogram' },
    lineStyle: { dashed: 'dashed', dotted: 'dotted' },
    crosshairMode: { normal: 'normal' },
  }
  return { runtime, state }
}

/** Test palette with distinctive colors so palette-derived choices are visible. */
export const TEST_PALETTE = {
  background: '#101010',
  text: '#eeeeee',
  border: '#222222',
  grid: '#333333',
  up: '#00aa00',
  down: '#aa0000',
  muted: '#777777',
  accent: '#0000ff',
  warn: '#ffaa00',
}

/** Invoke a series primitive's draw path against a recording 2D context. */
export function drawPrimitive(primitive, { width = 400, height = 200 } = {}) {
  const calls = { fills: [], texts: [], rects: [], points: [] }
  const context = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textBaseline: '',
    textAlign: '',
    globalAlpha: 1,
    save() {},
    restore() {},
    setLineDash() {},
    beginPath() {},
    moveTo(x, y) {
      calls.points.push({ op: 'moveTo', x, y })
    },
    lineTo(x, y) {
      calls.points.push({ op: 'lineTo', x, y })
    },
    closePath() {},
    fill() {},
    stroke() {},
    fillRect(x, y, w, h) {
      calls.fills.push({ x, y, width: w, height: h, fill: this.fillStyle })
    },
    strokeRect() {},
    fillText(text, x, y) {
      calls.texts.push({ text, x, y, fill: this.fillStyle })
    },
    measureText(text) {
      return { width: text.length * 6 }
    },
  }
  const view = primitive.paneViews()[0]
  const renderer = view.renderer()
  renderer.draw({
    useMediaCoordinateSpace(fn) {
      fn({ context, mediaSize: { width, height } })
    },
  })
  return calls
}
