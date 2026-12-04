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
    default:
      // Parse failures are shown to the user as a normal JSON document so the
      // chart tab can render the reason, not a generic network error.
      return 200
  }
}

/**
 * The pure request handler; exported so tests can call it without a server.
 * @param runsRoot - absolute runs root.
 * @returns a Fetch handler: `Request` in, JSON `Response` out.
 */
export function createChartHandler(runsRoot: string): (request: Request) => Promise<Response> {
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
      return jsonResponse(
        {
          schema: CHART_SCHEMA_VERSION,
          ok: false,
          error: { code: 'internal', message: String(error?.message ?? error).slice(0, 400) },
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
 * @returns `true` when the route was registered.
 */
export function registerChartRoute(
  ctx: any,
  options: { runsRoot: string; log?: (line: string) => void },
): boolean {
  let registered = false
  const child = ctx?.inject?.(['connection'], (scope: any) => {
    const fetchRegistry = scope?.connection?.fetch
    if (typeof fetchRegistry?.register !== 'function') {
      options.log?.('chart route: connection.fetch registry unavailable')
      return
    }
    scope.effect?.(() => {
      const dispose = fetchRegistry.register({
        path: CHART_ROUTE_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: createChartHandler(options.runsRoot),
      })
      return () => {
        void dispose?.()
      }
    })
    registered = true
    // Registration is async from apply()'s point of view (the connection service
    // may mount after the plugin), so report it from inside the inject callback.
    options.log?.('chart route registered on the connection fetch service')
  })
  void child
  return registered
}
