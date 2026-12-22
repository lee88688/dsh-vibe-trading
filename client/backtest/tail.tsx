/**
 * The per-turn backtest artifact card rendered in `conversation.chat.turnTail`.
 *
 * The projection (stateVersion 6) folds `backtest` tool calls and their results,
 * so the card survives reloads and session switches. It appears only after the
 * turn ends (turnTail's contract), which is exactly when the assistant answer is
 * final, and it never rewrites the assistant message (prefix cache stays intact).
 *
 * Visual language follows the host's native tool-artifact card (`已编辑 N 个文件`):
 * a 16px-radius bordered card, a tinted header row with a 20px glyph and a
 * 13px/500 title, and 11px secondary file-like rows inside. A single run lives
 * entirely in the header; multiple runs expand into one row each, preview four
 * rows, and genuinely hide the rows (and the "全部 N 个" button) when collapsed.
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

/** Codes shown in the hover tooltip: projection title first, codes fallback. */
function refTitle(ref: BacktestRef): string | undefined {
  if (typeof ref.title === 'string' && ref.title !== '') return ref.title
  if (Array.isArray(ref.codes) && ref.codes.length > 0) return ref.codes.join(' · ')
  return undefined
}

/** Metrics line shared by the header and the rows. */
function metricsText(ref: BacktestRef): string {
  if (ref.metrics === undefined) return ''
  const parts = [
    `收益 ${pct(ref.metrics.totalReturn)}`,
    `回撤 ${pct(ref.metrics.maxDrawdown)}`,
    `Sharpe ${ref.metrics.sharpe === undefined || !Number.isFinite(ref.metrics.sharpe) ? '—' : ref.metrics.sharpe.toFixed(2)}`,
  ]
  return parts.join(' · ')
}

function ChartGlyph(): React.ReactElement {
  return React.createElement(
    'svg',
    { width: 20, height: 20, viewBox: '0 0 28 28', fill: 'none', 'aria-hidden': true },
    React.createElement('path', {
      d: 'M5 23V13M5 10V6M9 23V17M9 14V9M13 23V15M13 12V7M17 23V11M17 8V4M21 23V16M21 13V10M23 23H4',
      stroke: 'currentColor',
      strokeWidth: 1.6,
      strokeLinecap: 'round',
    }),
  )
}

function Chevron(): React.ReactElement {
  return React.createElement(
    'svg',
    { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
    React.createElement('path', {
      d: 'M4 6.5 8 10.5 12 6.5',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

function Arrow(): React.ReactElement {
  return React.createElement(
    'svg',
    { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': true },
    React.createElement('path', {
      d: 'M4 2.5 8 6 4 9.5',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

function failureText(result: any): string {
  if (result?.reason === 'open-failed') {
    const detail = typeof result.detail === 'string' && result.detail !== '' ? result.detail : '宿主拒绝打开'
    return `打开图表失败：${detail}`
  }
  if (result?.reason === 'invalid-run') return '回测标识无效，无法打开图表'
  return '当前宿主未提供右侧栏，无法打开图表'
}

/** Registered as the `vibe-trading-backtest` turnTail list entry. */
export function BacktestTail(props: any): React.ReactElement | null {
  const view = (props?.useProjection?.(PROJECTION_KEY) ?? undefined) as BacktestView | undefined
  const turn = Number(props?.turn?.turn ?? props?.turn)
  const refs = view?.backtests?.[String(turn)] ?? []
  const [collapsed, setCollapsed] = React.useState(false)
  const [showAll, setShowAll] = React.useState(false)
  const [failure, setFailure] = React.useState<string | null>(null)
  if (!Array.isArray(refs) || refs.length === 0) return null

  const open = (run: string): void => {
    let result: any
    try {
      result = props?.openBacktest?.(run)
    } catch (error: any) {
      setFailure(`打开图表失败：${error?.message ?? String(error)}`)
      return
    }
    // Legacy boolean seam (`true` = opened) stays accepted.
    if (result === true || result?.ok === true) {
      setFailure(null)
      return
    }
    setFailure(failureText(result))
  }

  const single = refs.length === 1
  const first = refs[0]!
  const preview = 4
  const visible = showAll ? refs : refs.slice(0, preview)

  const header = React.createElement(
    'button',
    {
      type: 'button',
      className: 'dvt-bt-card__header',
      onClick: () => (single ? open(first.run) : setCollapsed((value) => !value)),
      'aria-expanded': single ? undefined : !collapsed,
      title: single
        ? refTitle(first) === undefined
          ? first.run
          : `${first.run} · ${refTitle(first)}`
        : collapsed
          ? '展开回测结果'
          : '收起回测结果',
    },
    React.createElement('span', { className: 'dvt-bt-card__icon' }, React.createElement(ChartGlyph)),
    React.createElement(
      'span',
      { className: 'dvt-bt-card__headings' },
      React.createElement(
        'span',
        { className: 'dvt-bt-card__title' },
        React.createElement('span', { className: 'dvt-bt-card__label' }, '回测结果'),
        single
          ? [
              React.createElement('span', { className: 'dvt-bt-card__sep', key: 'sep' }, '·'),
              React.createElement('span', { className: 'dvt-bt-card__name', key: 'name' }, first.run),
            ]
          : React.createElement('span', { className: 'dvt-bt-card__name' }, `（${refs.length}）`),
        !single && refs.some((ref) => ref.status !== 'ok')
          ? React.createElement('span', { className: 'dvt-bt-card__state' }, '部分未完成')
          : null,
      ),
      single && first.metrics !== undefined
        ? React.createElement('span', { className: 'dvt-bt-card__metrics' }, metricsText(first))
        : null,
    ),
    single && first.status !== 'ok'
      ? React.createElement('span', { className: `dvt-bt-card__status dvt-bt-card__status--${first.status}` }, statusLabel(first.status))
      : null,
    single
      ? React.createElement(
          'span',
          { className: 'dvt-bt-card__action' },
          '查看图表',
          React.createElement(Arrow),
        )
      : React.createElement('span', { className: 'dvt-bt-card__chevron' }, React.createElement(Chevron)),
  )

  // Rows are not rendered at all while collapsed, so "收起" really hides them
  // (no CSS-only trick that a host stylesheet could override).
  const rows =
    single || collapsed
      ? null
      : React.createElement(
          'div',
          { className: 'dvt-bt-card__rows' },
          visible.map((ref, index) =>
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'dvt-bt-card__row',
                key: `${ref.run}-${index}`,
                onClick: () => open(ref.run),
                title: refTitle(ref) === undefined ? ref.run : `${ref.run} · ${refTitle(ref)}`,
              },
              React.createElement('span', {
                className: `dvt-bt-card__dot dvt-bt-card__dot--${ref.status}`,
                'aria-hidden': true,
              }),
              React.createElement('span', { className: 'dvt-bt-card__rowname' }, ref.run),
              React.createElement('span', { className: 'dvt-bt-card__metrics' }, metricsText(ref)),
              ref.status !== 'ok'
                ? React.createElement('span', { className: `dvt-bt-card__status dvt-bt-card__status--${ref.status}` }, statusLabel(ref.status))
                : null,
              React.createElement(
                'span',
                { className: 'dvt-bt-card__action' },
                '查看图表',
                React.createElement(Arrow),
              ),
            ),
          ),
        )

  const more =
    single || collapsed || refs.length <= preview
      ? null
      : React.createElement(
          'button',
          {
            type: 'button',
            className: 'dvt-bt-card__more',
            onClick: () => setShowAll((value) => !value),
            'aria-expanded': showAll,
          },
          showAll ? '收起' : `全部 ${refs.length} 个`,
          React.createElement('span', { className: 'dvt-bt-card__chevron' }, React.createElement(Chevron)),
        )

  return React.createElement(
    'div',
    { className: 'dvt-bt-card', 'data-turn': String(turn), 'data-open': String(!collapsed) },
    header,
    rows,
    more,
    failure !== null ? React.createElement('div', { className: 'dvt-bt-card__failure', role: 'alert' }, failure) : null,
  )
}
