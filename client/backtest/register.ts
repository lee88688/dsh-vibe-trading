/**
 * Tab wiring: the resource type + body/title slots, the turnTail entry, and the
 * one entry point the chat link calls.
 *
 * Only the official right-Sidebar API is used. Better Sidebar registers its own
 * tabs onto the same native surface, so a single official registration renders
 * correctly with or without that plugin; nothing is exposed in the `+` menu or
 * the guide page (the chart is reachable only from a chat link).
 */
import { TAB_ID, TAB_KIND } from '../constants'
import { RESOURCE_PATTERN, resourceAddress, titleFromAddress } from './payload'
import { BacktestTabBody, BacktestTabTitle } from './panel'
import { BacktestTail } from './tail'
import { ensureBacktestStyles } from './styles'

/** Open (or focus) the right-Sidebar chart tab for one run. */
export function openBacktestTab(ctx: any, runKey: string): boolean {
  const right = ctx?.get?.('sidebarRight')
  if (typeof right?.openResource !== 'function' || typeof runKey !== 'string' || runKey === '') return false
  try {
    right.openResource(resourceAddress(runKey), { params: { run: runKey } })
    return true
  } catch {
    return false
  }
}

/**
 * Register the backtest UI contributions on the client context.
 * @param ctx - the client plugin context.
 */
export function registerBacktest(ctx: any): void {
  ensureBacktestStyles()

  // Chat entry: a list slot entry that renders nothing unless this turn folded
  // backtest refs. `inject` closes over the client context for the open action.
  try {
    ctx.slots?.inject?.('conversation.chat.turnTail', () =>
      ctx.slots.register(
        {
          name: 'conversation.chat.turnTail',
          id: 'vibe-trading-backtest',
          order: 30,
          inject: () => ({ openBacktest: (runKey: string) => openBacktestTab(ctx, runKey) }),
        },
        BacktestTail,
      ),
    )
  } catch {
    /* optional: a host without turnTail keeps the sidebar tab registration */
  }

  // Right-Sidebar type + body + title, through the official two-stage path.
  try {
    ctx.inject?.(['sidebarRightTabs', 'sidebarRight'], (child: any) => {
      const tabs = child?.sidebarRightTabs
      if (typeof tabs?.register !== 'function') return
      child.effect?.(() => {
        const disposeType = tabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          patterns: [RESOURCE_PATTERN],
          priority: 'extension',
          title: (address: string) => titleFromAddress(address),
        })
        const disposeBody = child.slots?.inject?.('sidebar.right.pane.tab', () =>
          child.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, BacktestTabBody),
        )
        const disposeTitle = child.slots?.inject?.('sidebar.right.pane.tab.title', () =>
          child.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, BacktestTabTitle),
        )
        return () => {
          if (typeof disposeBody === 'function') disposeBody()
          if (typeof disposeTitle === 'function') disposeTitle()
          if (typeof disposeType === 'function') disposeType()
        }
      })
    })
  } catch {
    /* headless/older hosts: the turn link reports that the sidebar is unavailable */
  }
}
