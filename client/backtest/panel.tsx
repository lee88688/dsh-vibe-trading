/**
 * The right-Sidebar backtest tab: fetch one run's payload, render the header,
 * controls, chart and the review tables.
 *
 * The tab is a resource page (`dsh-resource://vibe-trading-backtest/run/<key>`),
 * so the same run opened again focuses the existing tab. It never fetches until
 * the tab mounts, and aborts on unmount.
 */
import React from 'react'

import type { ChartIndicator, ChartPayload, ChartTrade } from '../../src/lib/chart/types'
import { BacktestChart, type RangeKey, type SubKind } from './chart'
import { fetchChartPayload, runKeyFromAddress } from './payload'

const RANGES: RangeKey[] = ['1M', '3M', '6M', '1Y', 'ALL']

const SUB_LABELS: Array<{ kind: SubKind; label: string }> = [
  { kind: 'volume', label: '成交量' },
  { kind: 'momentum', label: '动量' },
  { kind: 'volatility', label: '波动率' },
  { kind: 'rsi', label: 'RSI' },
  { kind: 'macd', label: 'MACD' },
  { kind: 'kdj', label: 'KDJ' },
  { kind: 'atr', label: 'ATR' },
]

function pct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(2)}%`
}

function num(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return value.toFixed(digits)
}

function metric(payload: ChartPayload, key: string): number | null {
  const value = payload.metrics[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

interface Episode {
  start: string
  trough: string
  end: string
  depth: number
  recovered: boolean
}

function drawdownEpisodes(payload: ChartPayload): Episode[] {
  const { dates, drawdown } = payload.equity
  const episodes: Episode[] = []
  let start = -1
  let trough = -1
  for (let index = 0; index < drawdown.length; index += 1) {
    const value = drawdown[index] ?? 0
    if (start < 0) {
      if (value < 0) {
        start = index
        trough = index
      }
      continue
    }
    if (value < (drawdown[trough] ?? 0)) trough = index
    if (value >= 0) {
      episodes.push({
        start: dates[start]!,
        trough: dates[trough]!,
        end: dates[index]!,
        depth: drawdown[trough] ?? 0,
        recovered: true,
      })
      start = -1
      trough = -1
    }
  }
  if (start >= 0) {
    episodes.push({
      start: dates[start]!,
      trough: dates[trough]!,
      end: dates[dates.length - 1]!,
      depth: drawdown[trough] ?? 0,
      recovered: false,
    })
  }
  return episodes.sort((left, right) => left.depth - right.depth).slice(0, 6)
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
  const rows = props.trades.filter((trade) => trade.code === props.code).slice(-60).reverse()
  if (rows.length === 0) return null
  return React.createElement(
    'details',
    { className: 'dvt-bt-details' },
    React.createElement('summary', null, `交易明细（${rows.length}）`),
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
              { key: `${trade.time}-${index}` },
              React.createElement('td', null, trade.time),
              React.createElement('td', { className: trade.side === 'buy' ? 'dvt-bt-up' : 'dvt-bt-down' }, trade.side === 'buy' ? '买入' : '卖出'),
              React.createElement('td', null, num(trade.price, 3)),
              React.createElement('td', null, trade.qty === null ? '—' : String(trade.qty)),
              React.createElement('td', { className: 'dvt-bt-num' }, num(trade.pnl, 2)),
              React.createElement('td', { className: 'dvt-bt-num' }, pct((trade.returnPct ?? 0) / 100)),
              React.createElement('td', null, trade.reason || trade.event),
            ),
          ),
        ),
      ),
    ),
  )
}

function DrawdownTable(props: { episodes: Episode[] }): React.ReactElement | null {
  if (props.episodes.length === 0) return null
  return React.createElement(
    'details',
    { className: 'dvt-bt-details', open: true },
    React.createElement('summary', null, '回撤区间（按深度排序）'),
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
            ['高点', '谷底', '恢复', '深度', '状态'].map((label) => React.createElement('th', { key: label }, label)),
          ),
        ),
        React.createElement(
          'tbody',
          null,
          props.episodes.map((episode) =>
            React.createElement(
              'tr',
              { key: `${episode.start}-${episode.trough}` },
              React.createElement('td', null, episode.start),
              React.createElement('td', null, episode.trough),
              React.createElement('td', null, episode.recovered ? episode.end : '未恢复'),
              React.createElement('td', { className: 'dvt-bt-down dvt-bt-num' }, pct(episode.depth)),
              React.createElement('td', null, episode.recovered ? '已恢复' : '水下'),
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
            entries.map(([name, value]) =>
              React.createElement(
                'tr',
                { key: name },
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
  const address = String(info?.tab?.navigation?.address ?? '')
  const runKey =
    runKeyFromAddress(address) ??
    (typeof info?.tab?.navigation?.params?.run === 'string' ? info.tab.navigation.params.run : '')
  const [payload, setPayload] = React.useState<ChartPayload | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [symbol, setSymbol] = React.useState('')
  const [overlays, setOverlays] = React.useState<string[]>([])
  const [subKind, setSubKind] = React.useState<SubKind>('volume')
  const [range, setRange] = React.useState<RangeKey>('ALL')
  const [themeTick, setThemeTick] = React.useState(0)

  React.useEffect(() => {
    if (runKey === '') {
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
        setSymbol(result.run.codes[0] ?? result.symbols[0]?.code ?? '')
        setOverlays(result.spec.indicators.filter((indicator) => indicator.pane === 'overlay').map((indicator) => indicator.id))
        const firstSub = result.spec.indicators.find((indicator) => indicator.pane === 'separate')
        setSubKind((firstSub?.kind as SubKind) ?? 'volume')
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(String(reason?.message ?? reason))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [runKey])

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
    return React.createElement('div', { className: 'dvt-bt-panel' }, header('回测图表'), React.createElement('div', { className: 'dvt-bt-note' }, '正在读取回测产物…'))
  }
  if (error !== null || payload === null) {
    return React.createElement(
      'div',
      { className: 'dvt-bt-panel' },
      header('回测图表'),
      React.createElement('div', { className: 'dvt-bt-error' }, error ?? '无法解析该回测'),
    )
  }

  const subOptions = [
    ...((payload.spec.indicators.filter((indicator) => indicator.pane === 'separate') as ChartIndicator[]).map((indicator) => ({
      kind: indicator.kind as SubKind,
      label: indicator.label,
    }))),
    ...SUB_LABELS.filter((entry) => !payload.spec.indicators.some((indicator) => indicator.kind === entry.kind)),
  ]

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
            payload.run.warnings.map((warning) => React.createElement('li', { key: warning }, warning)),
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
            value: symbol,
            onChange: (event: any) => setSymbol(event.target.value),
          },
          payload.symbols.map((entry) => React.createElement('option', { key: entry.code, value: entry.code }, entry.code)),
        ),
      ),
      React.createElement(
        'label',
        { className: 'dvt-bt-control' },
        React.createElement('span', null, '区间'),
        React.createElement(
          'select',
          { value: range, onChange: (event: any) => setRange(event.target.value as RangeKey) },
          RANGES.map((entry) => React.createElement('option', { key: entry, value: entry }, entry)),
        ),
      ),
      React.createElement(
        'label',
        { className: 'dvt-bt-control' },
        React.createElement('span', null, '副图'),
        React.createElement(
          'select',
          { value: subKind, onChange: (event: any) => setSubKind(event.target.value as SubKind) },
          subOptions.map((entry) => React.createElement('option', { key: entry.kind, value: entry.kind }, entry.label)),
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
                    indicator.source === 'inferred' ? React.createElement('span', { className: 'dvt-bt-tag' }, '推断') : null,
                  ),
                ),
            ),
          )
        : null,
    ),
    React.createElement(BacktestChart, {
      payload,
      symbol,
      overlayIds: overlays,
      subKind,
      range,
      themeTick,
    }),
    React.createElement(DrawdownTable, { episodes: drawdownEpisodes(payload) }),
    React.createElement(TradesTable, { trades: payload.trades, code: symbol }),
    React.createElement(StructuredTables, { payload }),
  )
}

/** The tab chip's title. */
export function BacktestTabTitle(props: any): React.ReactElement {
  const info = props?.useTabInfo?.()
  const address = String(info?.tab?.navigation?.address ?? '')
  const runKey = runKeyFromAddress(address)
  const title = runKey === null ? '回测' : `回测 · ${runKey.split('/').pop()}`
  return React.createElement('span', { className: 'dvt-bt-tabtitle' }, title)
}
