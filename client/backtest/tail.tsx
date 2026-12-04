/**
 * The per-turn backtest link block rendered in `conversation.chat.turnTail`.
 *
 * The projection (stateVersion 5) folds `backtest` tool calls and their results,
 * so the block survives reloads and session switches. It appears only after the
 * turn ends (turnTail's contract), which is exactly when the assistant answer is
 * final, and it never rewrites the assistant message (prefix cache stays intact).
 */
import React from 'react'

import { PROJECTION_KEY } from '../constants'

interface BacktestMetrics {
  totalReturn?: number
  annualReturn?: number
  maxDrawdown?: number
  sharpe?: number
}

interface BacktestRef {
  run: string
  title?: string
  status: 'called' | 'ok' | 'error'
  codes?: string[]
  metrics?: BacktestMetrics
}

interface BacktestView {
  backtests?: Record<string, BacktestRef[]>
}

function pct(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(2)}%`
}

function statusLabel(status: BacktestRef['status']): string {
  if (status === 'called') return '运行中'
  if (status === 'error') return '失败'
  return '完成'
}

/** Registered as the `vibe-trading-backtest` turnTail list entry. */
export function BacktestTail(props: any): React.ReactElement | null {
  const view = (props?.useProjection?.(PROJECTION_KEY) ?? undefined) as BacktestView | undefined
  const turn = Number(props?.turn?.turn ?? props?.turn)
  const refs = view?.backtests?.[String(turn)] ?? []
  const [failure, setFailure] = React.useState<string | null>(null)
  if (!Array.isArray(refs) || refs.length === 0) return null

  const open = (run: string): void => {
    const ok = props?.openBacktest?.(run) === true
    if (!ok) setFailure('当前宿主未提供右侧栏，无法打开图表')
  }

  return React.createElement(
    'div',
    { className: 'dvt-bt-tail', 'data-turn': String(turn) },
    React.createElement('div', { className: 'dvt-bt-tail__title' }, '回测结果'),
    refs.map((ref) =>
      React.createElement(
        'div',
        { className: 'dvt-bt-tail__row', key: ref.run },
        React.createElement('span', { className: `dvt-bt-badge dvt-bt-badge--${ref.status}` }, statusLabel(ref.status)),
        React.createElement('span', { className: 'dvt-bt-tail__name' }, ref.title || ref.run),
        ref.metrics !== undefined
          ? React.createElement(
              'span',
              { className: 'dvt-bt-tail__metrics' },
              `总收益 ${pct(ref.metrics.totalReturn)} · 最大回撤 ${pct(ref.metrics.maxDrawdown)} · Sharpe ${ref.metrics.sharpe === undefined ? '—' : ref.metrics.sharpe.toFixed(2)}`,
            )
          : null,
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dvt-bt-link',
            onClick: () => open(ref.run),
          },
          '查看图表',
        ),
      ),
    ),
    failure !== null ? React.createElement('div', { className: 'dvt-bt-tail__failure' }, failure) : null,
  )
}
