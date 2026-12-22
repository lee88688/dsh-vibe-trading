/**
 * Declared drawings on the price pane.
 *
 * One lightweight-charts series primitive paints all lines, boxes and points for
 * the selected symbol. Anchors use the same time/price coordinates as the
 * candlestick series, so the drawings follow pan/zoom/resize automatically.
 */
import type { ChartAnnotation, ChartTime } from '../../src/lib/chart/types.ts'

interface AnnotationPalette {
  background: string
  text: string
  muted: string
  accent?: string
  up?: string
  down?: string
  warn?: string
}

const TONE_COLORS: Record<string, string> = {
  accent: '#3b82f6',
  warn: '#f59e0b',
  success: '#10b981',
  muted: '#7f8287',
}

function colorOf(annotation: ChartAnnotation, palette: AnnotationPalette): string {
  const tone = annotation.tone ?? 'accent'
  if (tone === 'muted') return palette.muted
  if (tone === 'success') return palette.up ?? TONE_COLORS.success!
  if (tone === 'warn') return palette.warn ?? TONE_COLORS.warn!
  return palette.accent ?? TONE_COLORS.accent!
}

/** Keep a label box inside the canvas: 2px left margin, 8px right margin. */
export const LABEL_MARGIN = 2
export const LABEL_RIGHT_GAP = 8

export function clampLabelLeft(anchorX: number, labelWidth: number, mediaWidth: number): number {
  const rightBound = Math.max(LABEL_MARGIN, mediaWidth - labelWidth - LABEL_RIGHT_GAP)
  return Math.max(LABEL_MARGIN, Math.min(anchorX, rightBound))
}

function dashOf(annotation: ChartAnnotation): number[] {
  switch (annotation.lineStyle) {
    case 'dashed':
      return [6, 4]
    case 'dotted':
      return [2, 3]
    default:
      return []
  }
}

function drawLabel(
  context: CanvasRenderingContext2D,
  label: string | undefined,
  x: number,
  y: number,
  color: string,
  background: string,
  mediaWidth: number,
  mediaHeight: number,
): void {
  if (label === undefined || label === '') return
  context.font = '11px sans-serif'
  context.textBaseline = 'middle'
  context.textAlign = 'left'
  const metrics = context.measureText(label)
  const height = 14
  const left = clampLabelLeft(x, metrics.width, mediaWidth)
  const top = Math.max(1, Math.min(y - height / 2, mediaHeight - height - 1))
  context.globalAlpha = 0.86
  context.fillStyle = background
  context.fillRect(left - 2, top, metrics.width + 6, height)
  context.globalAlpha = 1
  context.fillStyle = color
  context.fillText(label, left, top + height / 2)
}

function drawPoint(context: CanvasRenderingContext2D, x: number, y: number, icon: string, color: string): void {
  context.fillStyle = color
  context.strokeStyle = color
  context.lineWidth = 1.5
  if (icon === 'arrowUp') {
    context.beginPath()
    context.moveTo(x, y - 1)
    context.lineTo(x - 5, y - 10)
    context.lineTo(x + 5, y - 10)
    context.closePath()
    context.fill()
  } else if (icon === 'arrowDown') {
    context.beginPath()
    context.moveTo(x, y + 1)
    context.lineTo(x - 5, y + 10)
    context.lineTo(x + 5, y + 10)
    context.closePath()
    context.fill()
  } else if (icon === 'square') {
    context.fillRect(x - 4, y - 4, 8, 8)
  } else if (icon === 'none') {
    // Text-only annotation; the label carries the information.
  } else {
    context.beginPath()
    context.arc(x, y, 4, 0, Math.PI * 2)
    context.fill()
  }
}

/**
 * Build the primitive attached to the candlestick series.
 * @param annotations - annotations already filtered to the selected symbol.
 * @param palette - live theme colors.
 */
export function createAnnotationPrimitive(annotations: ChartAnnotation[], palette: AnnotationPalette): any {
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
          zOrder: (): string => 'top',
          renderer: (): any => ({
            draw: (target: any): void => {
              const chart = attached?.chart
              const series = attached?.series
              if (chart === undefined || chart === null || series === undefined || series === null) return
              target.useMediaCoordinateSpace(({ context, mediaSize }: any) => {
                const timeScale = chart.timeScale()
                const xFor = (time: ChartTime): number | null => {
                  const coordinate = timeScale.timeToCoordinate(time)
                  return coordinate === null ? null : Number(coordinate)
                }
                const yFor = (price: number): number | null => {
                  const coordinate = series.priceToCoordinate(price)
                  return coordinate === null ? null : Number(coordinate)
                }
                for (const annotation of annotations) {
                  const color = colorOf(annotation, palette)
                  context.save()
                  context.strokeStyle = color
                  context.fillStyle = color
                  context.lineWidth = annotation.width ?? 1
                  context.setLineDash(dashOf(annotation))
                  if (annotation.type === 'line') {
                    if (annotation.mode === 'horizontal' && annotation.price !== undefined) {
                      const y = yFor(annotation.price)
                      if (y !== null) {
                        context.beginPath()
                        context.moveTo(0, y)
                        context.lineTo(mediaSize.width, y)
                        context.stroke()
                        drawLabel(context, annotation.label, 6, y - 8, color, palette.background, mediaSize.width, mediaSize.height)
                      }
                    } else if (annotation.mode === 'vertical' && annotation.time !== undefined) {
                      const x = xFor(annotation.time)
                      if (x !== null) {
                        context.beginPath()
                        context.moveTo(x, 0)
                        context.lineTo(x, mediaSize.height)
                        context.stroke()
                        drawLabel(context, annotation.label, x + 4, 12, color, palette.background, mediaSize.width, mediaSize.height)
                      }
                    } else if (annotation.mode === 'segment' && annotation.from !== undefined && annotation.to !== undefined) {
                      const x1 = xFor(annotation.from.time)
                      const y1 = yFor(annotation.from.price)
                      const x2 = xFor(annotation.to.time)
                      const y2 = yFor(annotation.to.price)
                      if (x1 !== null && y1 !== null && x2 !== null && y2 !== null) {
                        let endX = x2
                        let endY = y2
                        if (annotation.extend === 'right' && x2 !== x1) {
                          const slope = (y2 - y1) / (x2 - x1)
                          endX = x2 >= x1 ? mediaSize.width : 0
                          endY = y2 + slope * (endX - x2)
                        }
                        context.beginPath()
                        context.moveTo(x1, y1)
                        context.lineTo(endX, endY)
                        context.stroke()
                        drawLabel(context, annotation.label, endX + 4, endY, color, palette.background, mediaSize.width, mediaSize.height)
                      }
                    }
                  } else if (annotation.type === 'box') {
                    const x1 = xFor(annotation.from.time)
                    const y1 = yFor(annotation.from.price)
                    const x2 = xFor(annotation.to.time)
                    const y2 = yFor(annotation.to.price)
                    if (x1 !== null && y1 !== null && x2 !== null && y2 !== null) {
                      const left = Math.min(x1, x2)
                      const top = Math.min(y1, y2)
                      const width = Math.max(1, Math.abs(x2 - x1))
                      const height = Math.max(1, Math.abs(y2 - y1))
                      context.globalAlpha = 0.08
                      context.fillRect(left, top, width, height)
                      context.globalAlpha = 1
                      context.strokeRect(left, top, width, height)
                      drawLabel(context, annotation.label, left + 4, top + 10, color, palette.background, mediaSize.width, mediaSize.height)
                    }
                  } else if (annotation.type === 'point') {
                    const x = xFor(annotation.time)
                    const y = yFor(annotation.price)
                    if (x !== null && y !== null) {
                      drawPoint(context, x, y, annotation.icon ?? 'circle', color)
                      drawLabel(context, annotation.label, x + 7, y, color, palette.background, mediaSize.width, mediaSize.height)
                    }
                  }
                  context.restore()
                }
              })
            },
          }),
        },
      ]
    },
  }
}
