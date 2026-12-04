/**
 * Drawdown-zone shading for lightweight-charts.
 *
 * The library has no built-in vertical bands, so a small series primitive paints
 * translucent rectangles behind the series: one pane view per attached series.
 * Zones are rendered in media coordinates, which makes the rectangle track the
 * visible time range on every pan/zoom/resize without extra bookkeeping.
 */
import type { DrawdownZone } from '../../src/lib/chart/diagnosis'

/** Faint neutral band for every top drawdown, stronger accent for the focused one. */
const ZONE_FILL = 'rgba(128, 128, 128, 0.06)'
const FOCUS_FILL = 'rgba(239, 83, 80, 0.14)'

/**
 * Build the primitive attached to a series.
 * @param zones - top drawdown zones, in chart time.
 * @param focusedStart - `startTime` of the focused episode (clicked table row).
 */
export function createZonePrimitive(zones: DrawdownZone[], focusedStart: string | undefined): any {
  let attached: any = null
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
              target.useMediaCoordinateSpace(({ context, mediaSize }: any) => {
                const timeScale = chart.timeScale()
                for (const zone of zones) {
                  const from = timeScale.timeToCoordinate(zone.startTime)
                  const to = timeScale.timeToCoordinate(zone.endTime)
                  if (from === null || to === null) continue
                  const left = Math.min(from, to)
                  const width = Math.max(2, Math.abs(to - from))
                  context.fillStyle = focusedStart !== undefined && zone.startTime === focusedStart ? FOCUS_FILL : ZONE_FILL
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
