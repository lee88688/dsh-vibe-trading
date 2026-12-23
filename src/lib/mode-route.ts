/**
 * Host entry point for the model-menu Vibe Trading switch.
 *
 * The browser posts `{sessionId, enabled}` to this exact carrier-neutral Fetch
 * route (the same channel the backtest chart uses). The connection applies its
 * normal authentication; this handler only accepts a known live session and a
 * boolean, delegates to the shared mode operation and returns a small JSON
 * outcome. It never writes a command record.
 */

/** Exact Fetch route registered on `ctx.connection.fetch` (absolute, below `/api`). */
export const MODE_ROUTE_PATH = '/api/vibe-trading.mode'

/** Outcome returned by the host's shared enable/disable operation. */
export interface ModeSwitchOutcome {
  ok: boolean
  enabled?: boolean
  code?: string
  message?: string
}

/** Dependencies of the pure request handler; tests inject fakes. */
export interface ModeRouteOptions {
  /** Look up the live agent for one session; undefined when it is not loaded. */
  getAgent: (sessionId: string) => any
  /** Enable or disable the session using the shared model-menu switch operation. */
  setMode: (agent: any, enabled: boolean) => Promise<ModeSwitchOutcome>
  log?: (line: string) => void
}

function jsonResponse(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse({ ok: false, error: { code, message } }, status)
}

/**
 * Build the request handler. Exported so tests can drive it without a server.
 */
export function createModeHandler(options: ModeRouteOptions): (request: Request) => Promise<Response> {
  const log = (line: string): void => {
    try {
      options.log?.(line)
    } catch {
      /* logging must never break the response */
    }
  }
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'POST') {
      return errorResponse(405, 'method-not-allowed', '仅支持 POST')
    }
    let body: any
    try {
      body = JSON.parse(await request.text())
    } catch {
      return errorResponse(400, 'invalid-request', '请求体不是有效的 JSON')
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return errorResponse(400, 'invalid-request', '请求体必须是对象')
    }
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
    const enabled = body.enabled
    if (sessionId === '' || typeof enabled !== 'boolean') {
      return errorResponse(400, 'invalid-request', '需要 sessionId 字符串与 enabled 布尔值')
    }
    let agent: any
    try {
      agent = options.getAgent(sessionId)
    } catch (error: any) {
      log(`mode handler: live session lookup failed: ${error?.stack ?? error?.message ?? error}`)
      return errorResponse(500, 'internal', '读取会话状态时发生内部错误')
    }
    if (!agent) {
      return errorResponse(404, 'session-not-found', '会话未加载或不存在')
    }
    try {
      const outcome = await options.setMode(agent, enabled)
      if (!outcome || outcome.ok !== true) {
        return errorResponse(
          409,
          typeof outcome?.code === 'string' && outcome.code !== '' ? outcome.code : 'failed',
          typeof outcome?.message === 'string' && outcome.message !== '' ? outcome.message : 'Vibe Trading 开关操作失败',
        )
      }
      return jsonResponse({ ok: true, enabled: typeof outcome.enabled === 'boolean' ? outcome.enabled : enabled }, 200)
    } catch (error: any) {
      // Never echo host paths or stack details to the browser; the full error
      // goes to the plugin log.
      log(`mode handler failed for session=${sessionId} enabled=${enabled}: ${error?.stack ?? error?.message ?? error}`)
      return errorResponse(500, 'internal', '切换 Vibe Trading 时发生内部错误')
    }
  }
}

/**
 * Register the exact route when the host exposes the connection fetch registry.
 * Registration lives in the plugin's effect scope, so plugin reload/unload
 * removes the route with everything else. Headless profiles simply skip it.
 *
 * @returns `true` when the route is registered or its registration is pending;
 *          `false` only when registration is synchronously unavailable.
 */
export function registerModeRoute(ctx: any, options: ModeRouteOptions): boolean {
  const log = (line: string): void => {
    try {
      options.log?.(line)
    } catch {
      /* logging must never break registration */
    }
  }
  if (typeof ctx?.inject !== 'function') {
    log('mode route skipped: connection service unavailable')
    return false
  }

  let status: 'pending' | 'registered' | 'unavailable' = 'pending'
  try {
    const child = ctx.inject(['connection'], (scope: any) => {
      try {
        const fetchRegistry = scope?.connection?.fetch
        if (typeof fetchRegistry?.register !== 'function') {
          status = 'unavailable'
          log('mode route skipped: connection.fetch registry unavailable')
          return
        }
        const register = (): (() => void) => {
          try {
            const dispose = fetchRegistry.register({
              path: MODE_ROUTE_PATH,
              methods: ['POST'],
              requestBody: 'buffered',
              fetch: createModeHandler(options),
            })
            status = 'registered'
            log('mode route registered on the connection fetch service')
            return () => {
              try {
                void dispose?.()
              } catch (error: any) {
                log(`mode route dispose failed: ${error?.message ?? error}`)
              }
            }
          } catch (error: any) {
            status = 'unavailable'
            log(`mode route registration failed: ${error?.message ?? error}`)
            return () => {}
          }
        }
        if (typeof scope?.effect === 'function') {
          try {
            scope.effect(() => register())
          } catch (error: any) {
            status = 'unavailable'
            log(`mode route effect registration failed: ${error?.message ?? error}`)
          }
        } else {
          register()
        }
      } catch (error: any) {
        status = 'unavailable'
        log(`mode route inject callback failed: ${error?.message ?? error}`)
      }
    })
    void child
  } catch (error: any) {
    log(`mode route inject failed: ${error?.message ?? error}`)
    return false
  }
  return String(status) !== 'unavailable'
}
