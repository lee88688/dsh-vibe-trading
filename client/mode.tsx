/**
 * Model-menu Vibe Trading switch.
 *
 * Registers the same two official slots the built-in agent-team switch uses:
 * a root-menu summary row (`conversation.input.model.options`) and a detail
 * pane with the switch (`conversation.input.model.pane`). State comes from the
 * shared `vibeTrading` projection, which folds the dedicated mode record; the
 * composer chip reads the same value.
 *
 * The switch is the only mode-changing entry point: enabling is allowed at any
 * time, disabling is only allowed before the first turn. It never writes a
 * command record.
 */
import React from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'

import { MODE_ROUTE_RELATIVE, PROJECTION_KEY } from './constants'

const h = React.createElement

const PANE_KEY = 'vibe-trading'
const PANE_TITLE = 'Vibe Trading'
const DESCRIPTION_ID = 'dvt-mode-description'

function isChildSession(props: any): boolean {
  const addressedChild =
    typeof props.useSession === 'function' ? props.useSession((snapshot: any) => snapshot?.subagent !== null) : false
  const listedChild =
    typeof props.useSessions === 'function'
      ? props.useSessions((state: any) => state?.byId?.[props.sessionId]?.origin === 'subagent')
      : false
  return Boolean(addressedChild || listedChild)
}

function Chevron() {
  return h(
    'svg',
    {
      className: 'dvt-mode-chevron',
      viewBox: '0 0 12 12',
      width: 12,
      height: 12,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M4.5 2.5 8 6l-3.5 3.5' }),
  )
}

async function requestMode(sessionId: string, enabled: boolean): Promise<void> {
  const response = await fetch(MODE_ROUTE_RELATIVE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, enabled }),
  })
  let payload: any = null
  try {
    payload = await response.json()
  } catch {
    /* non-JSON failures fall back to the HTTP status below */
  }
  if (!response.ok || !payload || payload.ok !== true) {
    const message =
      payload && payload.error && typeof payload.error.message === 'string' && payload.error.message
        ? payload.error.message
        : `请求失败（HTTP ${response.status}）`
    throw new Error(message)
  }
}

export function ModeSummary(props: any) {
  const child = isChildSession(props)
  const state = typeof props.useProjection === 'function' ? props.useProjection(PROJECTION_KEY) : undefined
  // `started` is part of the stateVersion 7 view; a new client paired with a
  // not-yet-reloaded host hides the entry instead of offering a dead switch.
  if (child || state === undefined || state === null || typeof state.started !== 'boolean') return null
  const active = state.requested === 'on'
  return h(
    'button',
    {
      type: 'button',
      role: 'menuitem',
      className: 'dvt-mode-summary',
      'data-model-menu-pane': PANE_KEY,
      disabled: Boolean(props.locked),
      onClick: () => {
        props.openPane?.({ key: PANE_KEY, title: PANE_TITLE })
      },
    },
    h('span', { className: 'dvt-mode-summary__label' }, PANE_TITLE),
    h('span', { className: 'dvt-mode-summary__state' }, active ? '开启' : '关闭'),
    h(Chevron),
  )
}

export function ModePane(props: any) {
  const child = isChildSession(props)
  const state = typeof props.useProjection === 'function' ? props.useProjection(PROJECTION_KEY) : undefined
  /** The requested target while the host write is in flight; null when idle. */
  const [pending, setPending] = React.useState<boolean | null>(null)
  if (child || state === undefined || state === null || typeof state.started !== 'boolean') return null

  const active = state.requested === 'on'
  const started = state.started === true
  const cannotDisable = active && started
  const busy = pending !== null
  const disabled = Boolean(props.locked) || busy || cannotDisable

  let description = '开启后，本会话的后续模型步骤可以使用 Vibe Trading 的工具与领域提示词。'
  if (pending !== null) {
    description = pending
      ? '正在开启 Vibe Trading（首次需要启动运行环境，请稍候）…'
      : '正在关闭 Vibe Trading…'
  } else if (cannotDisable) {
    description = '本会话已经开始对话，不能关闭 Vibe Trading。需要不带 Vibe Trading 继续，请新建会话。'
  } else if (active) {
    description = '关闭后，后续模型步骤将不再使用 Vibe Trading；开始对话前可以再次开启或关闭。'
  } else if (started) {
    description = '本会话已经开始对话，仍可开启；开启后本会话将不能关闭。'
  }

  const toggle = (next: boolean) => {
    if (disabled) return
    setPending(next)
    void requestMode(String(props.sessionId ?? ''), next)
      .catch((error: any) => {
        props.reportFailure?.(`Vibe Trading ${next ? '开启' : '关闭'}失败：${error?.message ?? error}`)
      })
      .finally(() => setPending(null))
  }

  const switchTitle = busy
    ? pending
      ? '正在开启 Vibe Trading…'
      : '正在关闭 Vibe Trading…'
    : cannotDisable
      ? '本会话已经开始对话，不能关闭 Vibe Trading'
      : undefined

  return h(
    'div',
    { className: 'dvt-mode-pane', 'aria-busy': busy ? 'true' : undefined },
    h(
      'div',
      { className: 'dvt-mode-row' },
      h('span', { className: 'dvt-mode-label' }, PANE_TITLE),
      h(Switch, {
        checked: active,
        onChange: toggle,
        label: PANE_TITLE,
        disabled,
        ...(switchTitle === undefined ? {} : { title: switchTitle }),
        className: busy ? 'dvt-mode-switch dvt-mode-switch--pending' : 'dvt-mode-switch',
        describedBy: DESCRIPTION_ID,
      }),
    ),
    h('p', { id: DESCRIPTION_ID, className: 'dvt-mode-description', role: 'status' }, description),
  )
}

/** Register both model-menu contributions; missing slots simply never call back. */
export function registerModeMenu(ctx: any): void {
  ctx.slots.inject('conversation.input.model.options', () =>
    ctx.slots.register(
      { name: 'conversation.input.model.options', id: 'vibe-trading', order: 10 },
      ModeSummary,
    ),
  )
  ctx.slots.inject('conversation.input.model.pane', () =>
    ctx.slots.register({ name: 'conversation.input.model.pane', key: PANE_KEY }, ModePane),
  )
}
