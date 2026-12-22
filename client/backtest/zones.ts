/**
 * Drawdown-zone shading for lightweight-charts.
 *
 * The library has no built-in vertical bands, so a small series primitive paints
 * translucent rectangles behind the series: one pane view per attached series.
 * Zones are rendered in media coordinates, which makes the rectangle track the
 * visible time range on every pan/zoom/resize without extra bookkeeping.
 *
 * The focused episode lives in a mutable state object shared with the chart
 * controller, so selecting/resetting a drawdown row only changes the highlight
 * and never rebuilds the chart.
 */
import type { DrawdownZone } from '../../src/lib/chart/diagnosis.ts'
import type { ChartTime } from '../../src/lib/chart/types.ts'

/** Faint neutral band for every top drawdown, stronger accent for the focused one. */
export const ZONE_FILL = 'rgba(128, 128, 128, 0.06)'
export const FOCUS_FILL = 'rgba(239, 83, 80, 0.14)'

/** Mutable focus pointer shared by the primitives and the chart controller. */
export interface ZoneFocusState {
  focusedStart: ChartTime | undefined
}

export interface ZoneColors {
  /** Fill for non-focused episodes (defaults to a faint neutral). */
  zone?: string
  /** Fill for the focused episode (palette-derived by the chart mount). */
  focus?: string
}

function readFocusedStart(focus: ZoneFocusState | ChartTime | undefined): ChartTime | undefined {
  if (focus !== null && typeof focus === 'object' && 'focusedStart' in focus) return focus.focusedStart
  return focus
}

/**
 * Build the primitive attached to a series.
 * @param zones - top drawdown zones, in canonical chart time.
 * @param focus - shared focus state (or a static focused start).
 * @param colors - optional palette-derived fills.
 */
export function createZonePrimitive(
  zones: DrawdownZone[],
  focus: ZoneFocusState | ChartTime | undefined,
  colors: ZoneColors = {},
): any {
  let attached: any = null
  const zoneFill = colors.zone ?? ZONE_FILL
  const focusFill = colors.focus ?? FOCUS_FILL
  return {
    attached(param: any): void {
      attached = param
    },
    detached(): void {
      attached = null
    },
    paneViews(): any[] {
      return [
        {
          zOrder: (): string => 'bottom',
          renderer: (): any => ({
            draw: (target: any): void => {
              const chart = attached?.chart
              if (chart === undefined || chart === null) return
              const focusedStart = readFocusedStart(focus)
              target.useMediaCoordinateSpace(({ context, mediaSize }: any) => {
                const timeScale = chart.timeScale()
                for (const zone of zones) {
                  const from = timeScale.timeToCoordinate(zone.startTime)
                  const to = timeScale.timeToCoordinate(zone.endTime)
                  if (from === null || to === null) continue
                  const left = Math.min(from, to)
                  const width = Math.max(2, Math.abs(to - from))
                  context.fillStyle = focusedStart !== undefined && zone.startTime === focusedStart ? focusFill : zoneFill
                  context.fillRect(left, 0, width, mediaSize.height)
                }
              })
            },
          }),
        },
      ]
    },
  }
}
