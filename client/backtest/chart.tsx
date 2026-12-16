/**
 * React wrapper around the imperative backtest chart.
 *
 * Two effects keep range/focus interactions cheap:
 * - the build effect re-creates the chart only when the payload identity (or
 *   symbol / overlays / sub selection / theme) changes; drawdown `zones` are
 *   derived from the payload, so a new array identity for the same payload does
 *   not rebuild;
 * - the view effect only moves the visible range and updates the zone focus
 *   highlight (through the chart controller), so selecting a drawdown row or
 *   changing the zoom preset never rebuilds the chart.
 */
import React from 'react'

import type { DrawdownZone } from '../../src/lib/chart/diagnosis'
import type { ChartPayload } from '../../src/lib/chart/types'
import {
  buildPaneLayout,
  type ChartFocus,
  type RangeKey,
  type SubKind,
} from './model'
import { mountBacktestChart, type ChartController, type ChartRuntime, type Palette } from './chart-mount'

export type { ChartFocus, RangeKey, SubKind } from './model'
export type { ChartRuntime, Palette, ChartController } from './chart-mount'

export interface BacktestChartProps {
  payload: ChartPayload
  symbol: string
  overlayIds: string[]
  /** Encoded sub-pane selection (`volume` / `indicator:<id>` / `kind:<kind>`). */
  subValue: string
  range: RangeKey
  /** Drawdown bands of the top episodes (derived from `payload`). */
  zones: DrawdownZone[]
  /** Table-driven zoom target; `null` keeps the range selector in charge. */
  focus: ChartFocus | null
  /** Increments when the host theme changes so the palette is re-read. */
  themeTick: number
  /** Test seam: custom chart runtime; production leaves this undefined. */
  runtime?: ChartRuntime
  /** Test seam: explicit palette; production reads the live theme tokens. */
  palette?: Palette
  /** Test seam: explicit font family (`''` omits the layout option). */
  fontFamily?: string
}

function errorMessage(error: unknown): string {
  if (error !== null && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    const message = (error as { message: string }).message
    if (message !== '') return message
  }
  return String(error)
}

export function BacktestChart(props: BacktestChartProps): React.ReactElement {
  const hostRef = React.useRef<HTMLDivElement | null>(null)
  const controllerRef = React.useRef<ChartController | null>(null)
  // Latest props for the imperative effects; the build effect intentionally
  // omits range/focus/zones from its dependency list.
  const latestRef = React.useRef<BacktestChartProps>(props)
  latestRef.current = props
  const [chartError, setChartError] = React.useState<string | null>(null)
  const [retryTick, setRetryTick] = React.useState(0)
  const overlayKey = props.overlayIds.join('\u0000')
  const height = buildPaneLayout(props.payload, props.symbol).totalHeight

  React.useEffect(() => {
    const host = hostRef.current
    if (host === null) return
    const latest = latestRef.current
    let controller: ChartController
    try {
      controller = mountBacktestChart(host, {
        payload: latest.payload,
        symbol: latest.symbol,
        overlayIds: latest.overlayIds,
        subValue: latest.subValue,
        range: latest.range,
        zones: latest.zones,
        focus: latest.focus,
        runtime: latest.runtime,
        palette: latest.palette,
        fontFamily: latest.fontFamily,
      })
    } catch (error) {
      controllerRef.current = null
      setChartError(errorMessage(error))
      return
    }
    controllerRef.current = controller
    setChartError(null)
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            try {
              controller.resize(host.clientWidth || 640)
            } catch {
              /* a failed resize must not take down the chart */
            }
          })
    observer?.observe(host)
    return () => {
      observer?.disconnect()
      controllerRef.current = null
      try {
        controller.destroy()
      } catch {
        /* the host may already have torn the chart down */
      }
    }
    // The dependency list covers every value that rebuilds the chart. `zones`,
    // `range` and `focus` are read from the latest props instead: zones derive
    // from `payload`, and range/focus are applied incrementally by the view
    // effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.payload, props.symbol, overlayKey, props.subValue, props.themeTick, retryTick])

  React.useEffect(() => {
    const controller = controllerRef.current
    if (controller === null) return
    try {
      controller.setView(props.range, props.focus)
    } catch (error) {
      setChartError(errorMessage(error))
    }
    // Re-applies the view after a rebuild; range/focus changes never rebuild.
  }, [props.range, props.focus, props.payload, props.symbol, overlayKey, props.subValue, props.themeTick, retryTick])

  if (chartError !== null) {
    return React.createElement(
      'div',
      { className: 'dvt-bt-chart-error', role: 'alert' },
      React.createElement('span', { className: 'dvt-bt-chart-error__text' }, `图表渲染失败：${chartError}`),
      React.createElement(
        'button',
        {
          type: 'button',
          className: 'dvt-bt-reset',
          onClick: () => {
            setChartError(null)
            setRetryTick((tick) => tick + 1)
          },
        },
        '重试',
      ),
    )
  }

  return React.createElement('div', {
    className: 'dvt-bt-chart',
    ref: hostRef,
    style: { height: `${height}px` },
  })
}
