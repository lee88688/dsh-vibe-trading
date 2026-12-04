/**
 * Browser side of the chart data contract: address helpers and the one fetch.
 *
 * The URL is document-relative (`api/...`, no leading slash) so it keeps working
 * under a Web mount prefix and inside the Desktop shell carrier.
 */
import {
  CHART_RESOURCE_TYPE,
  CHART_ROUTE_RELATIVE,
  CHART_RUN_PARAM,
  type ChartResult,
} from '../../src/lib/chart/types'

/** `dsh-resource://vibe-trading-backtest/run/<encoded run key>` */
export function resourceAddress(runKey: string): string {
  return `dsh-resource://${CHART_RESOURCE_TYPE}/run/${encodeURIComponent(runKey)}`
}

/** Address prefix the tab type claims. */
export const RESOURCE_PATTERN = `dsh-resource://${CHART_RESOURCE_TYPE}/**`

/** Recover the run key from a resource address, or null when foreign. */
export function runKeyFromAddress(address: string): string | null {
  const prefix = `dsh-resource://${CHART_RESOURCE_TYPE}/run/`
  if (typeof address !== 'string' || !address.startsWith(prefix)) return null
  try {
    const decoded = decodeURIComponent(address.slice(prefix.length))
    return decoded === '' ? null : decoded
  } catch {
    return null
  }
}

/** Display title for a resource address (the run id's last path segment). */
export function titleFromAddress(address: string): string {
  const runKey = runKeyFromAddress(address)
  if (runKey === null) return '回测'
  const segments = runKey.split('/')
  return `回测 · ${segments[segments.length - 1]}`
}

/** Fetch the host payload for one run; aborts propagate to the caller. */
export async function fetchChartPayload(runKey: string, signal?: AbortSignal): Promise<ChartResult> {
  const response = await fetch(`${CHART_ROUTE_RELATIVE}?${CHART_RUN_PARAM}=${encodeURIComponent(runKey)}`, {
    signal,
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
  })
  const text = await response.text()
  try {
    return JSON.parse(text) as ChartResult
  } catch {
    return {
      schema: 1,
      ok: false,
      error: { code: 'bad-response', message: `宿主返回了非 JSON 响应（HTTP ${response.status}）` },
    }
  }
}
