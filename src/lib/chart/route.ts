/**
 * The chart data route: an exact, carrier-neutral Fetch route on `/api`.
 *
 * DSH's `ctx.connection.fetch.register` is the cross-surface data channel used by
 * first-party features (e.g. deliverables): the browser fetches a
 * document-relative `api/...` URL and the connection carrier — HTTP in the Web
 * app, the shell carrier in Desktop — dispatches the request with the host's
 * authentication policy already applied. The route only reads backtest files;
 * it never exposes arbitrary paths.
 */
import {
  CHART_ROUTE_PATH,
  CHART_RUN_PARAM,
  CHART_SCHEMA_VERSION,
  type ChartErrorPayload,
  type ChartResult,
} from './types.js'
import { buildChartPayload } from './build.js'

function jsonResponse(payload: ChartResult, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/** HTTP status for a failure payload: client errors for bad keys/missing runs. */
function statusFor(payload: ChartErrorPayload): number {
  switch (payload.error.code) {
    case 'invalid-run':
      return 400
    case 'run-not-found':
      return 404
    case 'internal':
      return 500
    default:
      // Parse failures are shown to the user as a normal JSON document so the
      // chart tab can render the reason, not a generic network error.
      return 200
  }
}

/**
 * The pure request handler; exported so tests can call it without a server.
 * @param runsRoot - absolute runs root.
 * @param options - optional logger for unexpected failures (never echoed to the browser).
 * @returns a Fetch handler: `Request` in, JSON `Response` out.
 */
export function createChartHandler(
  runsRoot: string,
  options: { log?: (line: string) => void } = {},
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const runKey = (url.searchParams.get(CHART_RUN_PARAM) ?? '').trim()
    if (runKey === '') {
      return jsonResponse(
        {
          schema: CHART_SCHEMA_VERSION,
          ok: false,
          error: { code: 'invalid-run', message: `缺少 ${CHART_RUN_PARAM} 参数` },
        },
        400,
      )
    }
    try {
      const payload = await buildChartPayload(runsRoot, runKey)
      return jsonResponse(payload, payload.ok ? 200 : statusFor(payload))
    } catch (error: any) {
      // Never echo host paths or stack details to the browser; the full error
      // goes to the plugin log.
      try {
        options.log?.(`chart handler failed for run=${runKey}: ${error?.stack ?? error?.message ?? error}`)
      } catch {
        /* logging must never break the response */
      }
      return jsonResponse(
        {
          schema: CHART_SCHEMA_VERSION,
          ok: false,
          error: { code: 'internal', message: '读取回测数据时发生内部错误' },
        },
        500,
      )
    }
  }
}

/**
 * Register the route when the host exposes the connection fetch registry.
 *
 * Registration lives in the plugin's effect scope, so a plugin reload/unload
 * removes the exact route with everything else. Profiles without a browser
 * carrier (headless/CLI) simply skip it.
 *
 * The `connection` service may mount after this plugin, so `ctx.inject` can
 * invoke the callback later. The return value therefore means "registration
 * succeeded or is pending" — never "the callback already ran": `true` when the
 * route is registered or the inject callback is still pending, `false` only
 * when registration was synchronously determined to be unavailable (or failed).
 * Log lines are emitted from inside the callback, where the real outcome is
 * known.
 *
 * @returns `true` when the route was registered or its registration is pending.
 */
export function registerChartRoute(
  ctx: any,
  options: { runsRoot: string; log?: (line: string) => void },
): boolean {
  const log = (line: string): void => {
    try {
      options.log?.(line)
    } catch {
      /* logging must never break registration */
    }
  }
  if (typeof ctx?.inject !== 'function') {
    log('chart route skipped: connection service unavailable')
    return false
  }

  let status: 'pending' | 'registered' | 'unavailable' = 'pending'

  try {
    const child = ctx.inject(['connection'], (scope: any) => {
      try {
        const fetchRegistry = scope?.connection?.fetch
        if (typeof fetchRegistry?.register !== 'function') {
          status = 'unavailable'
          log('chart route skipped: connection.fetch registry unavailable')
          return
        }
        const register = (): (() => void) => {
          try {
            const dispose = fetchRegistry.register({
              path: CHART_ROUTE_PATH,
              methods: ['GET'],
              requestBody: 'buffered',
              fetch: createChartHandler(options.runsRoot, { log }),
            })
            status = 'registered'
            log('chart route registered on the connection fetch service')
            return () => {
              try {
                void dispose?.()
              } catch (error: any) {
                log(`chart route dispose failed: ${error?.message ?? error}`)
              }
            }
          } catch (error: any) {
            status = 'unavailable'
            log(`chart route registration failed: ${error?.message ?? error}`)
            return () => {}
          }
        }
        if (typeof scope?.effect === 'function') {
          try {
            scope.effect(() => register())
          } catch (error: any) {
            status = 'unavailable'
            log(`chart route effect registration failed: ${error?.message ?? error}`)
          }
        } else {
          register()
        }
      } catch (error: any) {
        status = 'unavailable'
        log(`chart route inject callback failed: ${error?.message ?? error}`)
      }
    })
    void child
  } catch (error: any) {
    log(`chart route inject failed: ${error?.message ?? error}`)
    return false
  }

  // A synchronous callback already settled the outcome; a deferred one stays
  // `pending` and is treated as requested (the callback reports the result).
  return String(status) !== 'unavailable'
}
