/**
 * The right-Sidebar backtest tab: fetch one run's payload, render the header,
 * controls, chart and the review tables.
 *
 * The tab is a resource page (`dsh-resource://vibe-trading-backtest/run/<key>`),
 * so the same run opened again focuses the existing tab. It never fetches until
 * the tab mounts, and aborts on unmount.
 */
import React from 'react'

import type { ChartIndicator, ChartPayload, ChartTrade, ChartTime } from '../../src/lib/chart/types'
import { computeTopDrawdowns, drawdownZones, type DrawdownEpisode } from '../../src/lib/chart/diagnosis'
import { BacktestChart, type ChartFocus, type RangeKey } from './chart'
import {
  VOLUME_SUB_VALUE,
  buildSubOptions,
  effectiveSymbol,
  formatChartTime,
  initialSubValue,
} from './model'
import { fetchChartPayload, runKeyFromNavigation, titleForRunKey } from './payload'

const RANGES: RangeKey[] = ['1M', '3M', '6M', '1Y', 'ALL']

function pct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(2)}%`
}

function num(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return value.toFixed(digits)
}

/** Trade `returnPct` is stored in percent points; missing values read as `—`. */
function returnPctText(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return pct(value / 100)
}

function metric(payload: ChartPayload, key: string): number | null {
  const value = payload.metrics[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function qualityText(payload: ChartPayload): string {
  if (payload.quality.status === 'ok') return '产物完整'
  const parts = [...payload.quality.missing, ...payload.quality.notes]
  return parts.length > 0 ? `部分产物缺失/异常：${parts.join('；')}` : '部分产物缺失'
}

function MetricsCards(props: { payload: ChartPayload }): React.ReactElement {
  const { payload } = props
  const cards: Array<{ label: string; value: string }> = [
    { label: '总收益', value: pct(metric(payload, 'total_return')) },
    { label: '年化', value: pct(metric(payload, 'annual_return')) },
    { label: '最大回撤', value: pct(metric(payload, 'max_drawdown')) },
    { label: 'Sharpe', value: num(metric(payload, 'sharpe')) },
    { label: '胜率', value: pct(metric(payload, 'win_rate')) },
    { label: '交易数', value: metric(payload, 'trade_count') === null ? '—' : String(metric(payload, 'trade_count')) },
    { label: '基准收益', value: pct(metric(payload, 'benchmark_return')) },
    { label: '超额收益', value: pct(metric(payload, 'excess_return')) },
  ]
  return React.createElement(
    'div',
    { className: 'dvt-bt-metrics' },
    cards.map((card) =>
      React.createElement(
        'div',
        { className: 'dvt-bt-metric', key: card.label },
        React.createElement('span', { className: 'dvt-bt-metric__label' }, card.label),
        React.createElement('span', { className: 'dvt-bt-metric__value' }, card.value),
      ),
    ),
  )
}

function TradesTable(props: { trades: ChartTrade[]; code: string }): React.ReactElement | null {
  const matching = props.trades.filter((trade) => trade.code === props.code)
  const total = matching.length
  const rows = matching.slice(-60).reverse()
  if (rows.length === 0) return null
  const title = total > rows.length ? `交易明细（最近 ${rows.length} / 共 ${total}）` : `交易明细（${total}）`
  return React.createElement(
    'details',
    { className: 'dvt-bt-details' },
    React.createElement('summary', null, title),
    React.createElement(
      'div',
      { className: 'dvt-bt-tablewrap' },
      React.createElement(
        'table',
        { className: 'dvt-bt-table' },
        React.createElement(
          'thead',
          null,
          React.createElement(
            'tr',
            null,
            ['日期', '方向', '价格', '数量', '盈亏', '收益率', '原因'].map((label) =>
              React.createElement('th', { key: label }, label),
            ),
          ),
        ),
        React.createElement(
          'tbody',
          null,
          rows.map((trade, index) =>
            React.createElement(
              'tr',
              { key: `${formatChartTime(trade.time)}-${trade.side}-${trade.event}-${index}` },
              React.createElement('td', null, formatChartTime(trade.time)),
              React.createElement('td', { className: trade.side === 'buy' ? 'dvt-bt-up' : 'dvt-bt-down' }, trade.side === 'buy' ? '买入' : '卖出'),
              React.createElement('td', null, num(trade.price, 3)),
              React.createElement('td', null, trade.qty === null || trade.qty === undefined ? '—' : String(trade.qty)),
              React.createElement('td', { className: 'dvt-bt-num' }, num(trade.pnl, 2)),
              React.createElement('td', { className: 'dvt-bt-num' }, returnPctText(trade.returnPct)),
              React.createElement('td', null, trade.reason || trade.event || '—'),
            ),
          ),
        ),
      ),
    ),
  )
}

function signedPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return `${value >= 0 ? '+' : ''}${(value * 100).toFixed(1)}%`
}

function DrawdownTable(props: {
  episodes: DrawdownEpisode[]
  lastTime: ChartTime
  focus: ChartFocus | null
  onFocus: (focus: ChartFocus | null) => void
}): React.ReactElement | null {
  if (props.episodes.length === 0) return null
  const selectEpisode = (episode: DrawdownEpisode): void => {
    props.onFocus({
      start: episode.peakTime,
      end: episode.recoveryTime ?? props.lastTime,
      nonce: Date.now(),
    })
  }
  return React.createElement(
    'details',
    { className: 'dvt-bt-details', open: true },
    React.createElement('summary', null, '回撤区间（按深度排序，点击行缩放到该区间）'),
    props.focus !== null
      ? React.createElement(
          'div',
          { className: 'dvt-bt-dd-toolbar' },
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'dvt-bt-reset',
              'aria-label': '重置回撤区间缩放',
              onClick: () => props.onFocus(null),
            },
            '重置缩放',
          ),
        )
      : null,
    React.createElement(
      'div',
      { className: 'dvt-bt-tablewrap' },
      React.createElement(
        'table',
        { className: 'dvt-bt-table' },
        React.createElement(
          'thead',
          null,
          React.createElement(
            'tr',
            null,
            ['#', '深度', '高点', '谷底', '恢复', '高→谷', '谷→恢复'].map((label) =>
              React.createElement('th', { key: label }, label),
            ),
          ),
        ),
        React.createElement(
          'tbody',
          null,
          props.episodes.map((episode, index) => {
            const active = props.focus !== null && props.focus.start === episode.peakTime
            const peakText = formatChartTime(episode.peakTime)
            const troughText = formatChartTime(episode.troughTime)
            const recoveryText = episode.recoveryTime === null ? '未恢复' : formatChartTime(episode.recoveryTime)
            return React.createElement(
              'tr',
              {
                key: `${index}-${peakText}-${troughText}`,
                className: active ? 'dvt-bt-ddrow is-active' : 'dvt-bt-ddrow',
                tabIndex: 0,
                'aria-label': `回撤 ${index + 1}：${peakText} 至 ${recoveryText}，按 Enter 或空格缩放到该区间`,
                'aria-current': active ? 'true' : undefined,
                title: '缩放到该回撤区间（Enter/Space）',
                onClick: () => selectEpisode(episode),
                onKeyDown: (event: any) => {
                  if (event?.key === 'Enter' || event?.key === ' ' || event?.key === 'Spacebar') {
                    event.preventDefault?.()
                    selectEpisode(episode)
                  }
                },
              },
              React.createElement('td', { className: 'dvt-bt-num' }, String(index + 1)),
              React.createElement('td', { className: 'dvt-bt-down dvt-bt-num' }, pct(episode.depth)),
              React.createElement('td', null, peakText),
              React.createElement('td', null, troughText),
              React.createElement('td', null, recoveryText),
              React.createElement(
                'td',
                { className: 'dvt-bt-num' },
                episode.peakToTroughDays === null ? '—' : `${episode.peakToTroughDays} 天`,
              ),
              React.createElement(
                'td',
                { className: 'dvt-bt-num' },
                episode.troughToRecoveryDays === null ? '—' : `${episode.troughToRecoveryDays} 天`,
              ),
            )
          }),
        ),
      ),
    ),
  )
}

function sourceLabel(indicator: ChartIndicator): string {
  if (indicator.source === 'declared') return '策略声明'
  if (indicator.source === 'default') return '默认参考'
  return '源码推断'
}

function inputLabel(indicator: ChartIndicator): string {
  if (indicator.input === undefined) return 'close'
  if (typeof indicator.input === 'string') return indicator.input
  return `z(${indicator.input.window})`
}

/** Where each plotted indicator came from, with the matched source line. */
function IndicatorEvidence(props: { payload: ChartPayload }): React.ReactElement | null {
  const indicators = props.payload.spec.indicators
  if (indicators.length === 0) return null
  const mode =
    props.payload.spec.mode === 'declared'
      ? props.payload.spec.declaredIn === 'chart_spec.json'
        ? '策略通过 chart_spec.json 声明指标（图表按声明绘制）'
        : '策略文件声明了 CHART_INDICATORS'
      : props.payload.spec.mode === 'inferred'
        ? '从 code/signal_engine.py 识别；未识别的自定义公式不会出现在图上'
        : '未识别到策略指标，当前显示默认 MA5/MA20 参考线'
  return React.createElement(
    'details',
    { className: 'dvt-bt-details' },
    React.createElement('summary', null, `指标来源（${indicators.length}）`),
    React.createElement('div', { className: 'dvt-bt-note' }, mode),
    React.createElement(
      'div',
      { className: 'dvt-bt-tablewrap' },
      React.createElement(
        'table',
        { className: 'dvt-bt-table' },
        React.createElement(
          'thead',
          null,
          React.createElement(
            'tr',
            null,
            ['指标', '类型', '输入', '来源', '证据'].map((label) => React.createElement('th', { key: label }, label)),
          ),
        ),
        React.createElement(
          'tbody',
          null,
          indicators.map((indicator, index) =>
            React.createElement(
              'tr',
              { key: `${indicator.id}-${index}` },
              React.createElement('td', null, indicator.label),
              React.createElement('td', null, indicator.kind),
              React.createElement('td', null, inputLabel(indicator)),
              React.createElement(
                'td',
                null,
                sourceLabel(indicator),
                indicator.approx === true
                  ? React.createElement('span', { className: 'dvt-bt-tag' }, '参数为库默认')
                  : null,
              ),
              React.createElement(
                'td',
                { className: 'dvt-bt-evidence' },
                indicator.evidence === undefined
                  ? '—'
                  : `L${indicator.evidence.line}: ${indicator.evidence.text}`,
              ),
            ),
          ),
        ),
      ),
    ),
  )
}

/** Rebalance reasons: what entered, what exited, and the largest weight moves. */
function RebalanceTable(props: { payload: ChartPayload }): React.ReactElement | null {
  const rows = [...props.payload.rebalances].reverse().slice(0, 20)
  if (rows.length === 0) return null
  const sideText = (entries: Array<{ code: string; weight: number }>): string =>
    entries.length === 0 ? '—' : entries.map((entry) => `${entry.code} ${(entry.weight * 100).toFixed(0)}%`).join('，')
  return React.createElement(
    'details',
    { className: 'dvt-bt-details' },
    React.createElement('summary', null, `调仓记录（最近 ${rows.length} 次）`),
    React.createElement(
      'div',
      { className: 'dvt-bt-tablewrap' },
      React.createElement(
        'table',
        { className: 'dvt-bt-table' },
        React.createElement(
          'thead',
          null,
          React.createElement(
            'tr',
            null,
            ['日期', '换手', '买入', '卖出', '主要变动'].map((label) => React.createElement('th', { key: label }, label)),
          ),
        ),
        React.createElement(
          'tbody',
          null,
          rows.map((rebalance, index) =>
            React.createElement(
              'tr',
              { key: `${formatChartTime(rebalance.date)}-${index}` },
              React.createElement('td', null, formatChartTime(rebalance.date)),
              React.createElement('td', { className: 'dvt-bt-num' }, pct(rebalance.turnover)),
              React.createElement('td', null, sideText(rebalance.entries)),
              React.createElement('td', null, sideText(rebalance.exits)),
              React.createElement(
                'td',
                null,
                rebalance.topMoves === undefined || rebalance.topMoves.length === 0
                  ? '—'
                  : rebalance.topMoves
                      .map((move) => `${move.code} ${signedPct(move.delta)}`)
                      .join('，'),
              ),
            ),
          ),
        ),
      ),
    ),
  )
}

function StructuredTables(props: { payload: ChartPayload }): React.ReactElement | null {
  const structured = props.payload.structured as any
  if (structured === null || typeof structured !== 'object') return null
  const bySymbol = structured.by_symbol
  const byExit = structured.by_exit_reason
  const sections: React.ReactNode[] = []
  const table = (title: string, entries: Array<[string, any]>): React.ReactNode =>
    React.createElement(
      'details',
      { className: 'dvt-bt-details', key: title },
      React.createElement('summary', null, title),
      React.createElement(
        'div',
        { className: 'dvt-bt-tablewrap' },
        React.createElement(
          'table',
          { className: 'dvt-bt-table' },
          React.createElement(
            'thead',
            null,
            React.createElement('tr', null, ['分组', '笔数', '累计盈亏'].map((label) => React.createElement('th', { key: label }, label))),
          ),
          React.createElement(
            'tbody',
            null,
            entries.map(([name, value], index) =>
              React.createElement(
                'tr',
                { key: `${name}-${index}` },
                React.createElement('td', null, name),
                React.createElement('td', { className: 'dvt-bt-num' }, String(value?.count ?? '—')),
                React.createElement('td', { className: 'dvt-bt-num' }, num(value?.total_pnl)),
              ),
            ),
          ),
        ),
      ),
    )
  if (bySymbol !== null && typeof bySymbol === 'object') {
    sections.push(table('按标的分解', Object.entries(bySymbol)))
  }
  if (byExit !== null && typeof byExit === 'object') {
    sections.push(table('按离场原因分解', Object.entries(byExit)))
  }
  return sections.length > 0 ? React.createElement('div', null, sections) : null
}

/** The registered `sidebar.right.pane.tab` body. */
export function BacktestTabBody(props: any): React.ReactElement {
  const info = props?.useTabInfo?.()
  const runKey = runKeyFromNavigation(info?.tab?.navigation)
  const [payload, setPayload] = React.useState<ChartPayload | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [reloadTick, setReloadTick] = React.useState(0)
  const [symbol, setSymbol] = React.useState('')
  const [overlays, setOverlays] = React.useState<string[]>([])
  const [subValue, setSubValue] = React.useState<string>(VOLUME_SUB_VALUE)
  const [range, setRange] = React.useState<RangeKey>('ALL')
  const [focus, setFocus] = React.useState<ChartFocus | null>(null)
  const [themeTick, setThemeTick] = React.useState(0)

  React.useEffect(() => {
    if (runKey === '') {
      setPayload(null)
      setError('缺少回测标识（tab 地址不合法）')
      setLoading(false)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    fetchChartPayload(runKey, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return
        if (!result.ok) {
          setPayload(null)
          setError(`${result.error.code}: ${result.error.message}`)
          return
        }
        setPayload(result)
        setSymbol(effectiveSymbol(result))
        setOverlays(
          result.spec.indicators
            .filter((indicator) => indicator.pane === 'overlay')
            .map((indicator) => indicator.id),
        )
        setSubValue(initialSubValue(result.spec))
        setRange('ALL')
        setFocus(null)
      })
      .catch((reason) => {
        if (controller.signal.aborted) return
        setPayload(null)
        setError(String(reason?.message ?? reason))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
    // `reloadTick` re-runs the same fetch for the error-state retry button.
  }, [runKey, reloadTick])

  React.useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const observer = new MutationObserver(() => setThemeTick((tick) => tick + 1))
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    return () => observer.disconnect()
  }, [])

  const header = (title: string) =>
    React.createElement(
      'header',
      { className: 'dvt-bt-header' },
      React.createElement('div', { className: 'dvt-bt-header__title' }, title),
    )

  if (loading) {
    return React.createElement(
      'div',
      { className: 'dvt-bt-panel' },
      header('回测图表'),
      React.createElement(
        'div',
        { className: 'dvt-bt-note', role: 'status', 'aria-live': 'polite' },
        '正在读取回测产物…',
      ),
    )
  }
  if (error !== null || payload === null) {
    return React.createElement(
      'div',
      { className: 'dvt-bt-panel' },
      header('回测图表'),
      React.createElement(
        'div',
        { className: 'dvt-bt-error', role: 'alert' },
        React.createElement('span', { className: 'dvt-bt-error__text' }, error ?? '无法解析该回测'),
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dvt-bt-reset',
            onClick: () => setReloadTick((tick) => tick + 1),
          },
          '重试',
        ),
      ),
    )
  }

  // The active symbol falls back to the effective one even before the success
  // effect's state update commits (and if a refetch drops the selected code).
  const activeSymbol = payload.symbols.some((entry) => entry.code === symbol) ? symbol : effectiveSymbol(payload)
  const subOptions = buildSubOptions(payload.spec)
  const activeSubValue = subOptions.some((option) => option.value === subValue)
    ? subValue
    : (subOptions[0]?.value ?? VOLUME_SUB_VALUE)
  const episodes = computeTopDrawdowns(payload.equity.dates, payload.equity.equity, 6)
  const lastTime: ChartTime = payload.equity.dates[payload.equity.dates.length - 1] ?? ''
  const zones = drawdownZones(episodes, lastTime)

  return React.createElement(
    'div',
    { className: 'dvt-bt-panel' },
    React.createElement(
      'header',
      { className: 'dvt-bt-header' },
      React.createElement('div', { className: 'dvt-bt-header__title' }, payload.run.title || payload.run.key),
      React.createElement(
        'div',
        { className: 'dvt-bt-header__meta' },
        `${payload.run.start} → ${payload.run.end} · ${payload.run.interval} · ${payload.run.source}`,
      ),
      React.createElement(
        'div',
        { className: 'dvt-bt-badges' },
        React.createElement('span', { className: `dvt-bt-badge dvt-bt-badge--${payload.quality.status}` }, payload.quality.status === 'ok' ? '产物完整' : '部分产物'),
        payload.run.status !== 'success' ? React.createElement('span', { className: 'dvt-bt-badge' }, `状态：${payload.run.status}`) : null,
        payload.spec.mode === 'default'
          ? React.createElement('span', { className: 'dvt-bt-badge dvt-bt-badge--warn' }, '指标为默认参考线')
          : null,
      ),
    ),
    payload.quality.status !== 'ok'
      ? React.createElement('div', { className: 'dvt-bt-warn' }, qualityText(payload))
      : null,
    payload.run.warnings.length > 0
      ? React.createElement(
          'details',
          { className: 'dvt-bt-details' },
          React.createElement('summary', null, `回测警告（${payload.run.warnings.length}）`),
          React.createElement(
            'ul',
            { className: 'dvt-bt-warnings' },
            payload.run.warnings.map((warning, index) => React.createElement('li', { key: `${index}-${warning}` }, warning)),
          ),
        )
      : null,
    React.createElement(MetricsCards, { payload }),
    React.createElement(
      'div',
      { className: 'dvt-bt-controls' },
      React.createElement(
        'label',
        { className: 'dvt-bt-control' },
        React.createElement('span', null, '标的'),
        React.createElement(
          'select',
          {
            value: activeSymbol,
            'aria-label': '选择标的',
            onChange: (event: any) => setSymbol(event.target.value),
          },
          payload.symbols.map((entry, index) => React.createElement('option', { key: `${entry.code}-${index}`, value: entry.code }, entry.code)),
        ),
      ),
      React.createElement(
        'label',
        { className: 'dvt-bt-control' },
        React.createElement('span', null, '区间'),
        React.createElement(
          'select',
          {
            value: range,
            'aria-label': '选择时间区间',
            onChange: (event: any) => {
              setRange(event.target.value as RangeKey)
              setFocus(null)
            },
          },
          RANGES.map((entry) => React.createElement('option', { key: entry, value: entry }, entry)),
        ),
      ),
      React.createElement(
        'label',
        { className: 'dvt-bt-control' },
        React.createElement('span', null, '副图'),
        React.createElement(
          'select',
          {
            value: activeSubValue,
            'aria-label': '选择副图指标',
            onChange: (event: any) => setSubValue(event.target.value),
          },
          subOptions.map((entry, index) => React.createElement('option', { key: `${entry.value}-${index}`, value: entry.value }, entry.label)),
        ),
      ),
      payload.spec.indicators.some((indicator) => indicator.pane === 'overlay')
        ? React.createElement(
            'div',
            { className: 'dvt-bt-control dvt-bt-control--wide' },
            React.createElement('span', null, '叠加'),
            React.createElement(
              'div',
              { className: 'dvt-bt-toggles' },
              payload.spec.indicators
                .filter((indicator) => indicator.pane === 'overlay')
                .map((indicator) =>
                  React.createElement(
                    'label',
                    { key: indicator.id, className: 'dvt-bt-toggle', title: indicator.evidence?.text ?? indicator.label },
                    React.createElement('input', {
                      type: 'checkbox',
                      checked: overlays.includes(indicator.id),
                      onChange: (event: any) =>
                        setOverlays((current) =>
                          event.target.checked ? [...current, indicator.id] : current.filter((id) => id !== indicator.id),
                        ),
                    }),
                    indicator.label,
                    indicator.source === 'inferred'
                      ? React.createElement('span', { className: 'dvt-bt-tag' }, indicator.approx === true ? '参考' : '推断')
                      : null,
                  ),
                ),
            ),
          )
        : null,
    ),
    React.createElement(BacktestChart, {
      payload,
      symbol: activeSymbol,
      overlayIds: overlays,
      subValue: activeSubValue,
      range,
      zones,
      focus,
      themeTick,
      // Optional test seams; the host tab slots do not pass these.
      runtime: props?.chartRuntime,
      palette: props?.chartPalette,
      fontFamily: props?.chartFontFamily,
    }),
    React.createElement(DrawdownTable, {
      episodes,
      lastTime,
      focus,
      onFocus: (next: ChartFocus | null) => setFocus(next),
    }),
    React.createElement(TradesTable, { trades: payload.trades, code: activeSymbol }),
    React.createElement(RebalanceTable, { payload }),
    React.createElement(IndicatorEvidence, { payload }),
    React.createElement(StructuredTables, { payload }),
  )
}

/** The tab chip's title (same run-key display logic as the resource type). */
export function BacktestTabTitle(props: any): React.ReactElement {
  const info = props?.useTabInfo?.()
  const runKey = runKeyFromNavigation(info?.tab?.navigation)
  const title = titleForRunKey(runKey)
  return React.createElement('span', { className: 'dvt-bt-tabtitle', title: runKey === '' ? undefined : runKey }, title)
}
