/**
 * Canonical chart payloads for the client tests.
 *
 * Kept in `tests/fixtures/chart-client/` (independent of the host-owned
 * `chart-run` fixture): daily runs carry `YYYY-MM-DD` strings, intraday runs
 * carry UTC epoch seconds, exactly as the host canonicalizer emits them.
 */

/** UTC epoch seconds for a calendar instant. */
export const utc = (year, month, day, hour = 0, minute = 0, second = 0) =>
  Date.UTC(year, month - 1, day, hour, minute, second) / 1000

/** The first eight sessions carry the portfolio/trade/rebalance artifacts. */
const DAILY_DATES = [
  '2024-01-02',
  '2024-01-03',
  '2024-01-04',
  '2024-01-05',
  '2024-01-08',
  '2024-01-09',
  '2024-01-10',
  '2024-01-11',
]

/** Longer price history so RSI(6) and RSI(14) both produce sub-pane points. */
const DAILY_BAR_DATES = Array.from({ length: 30 }, (_, index) => {
  const day = new Date(Date.UTC(2024, 0, 2 + index))
  return day.toISOString().slice(0, 10)
})

function dailyBars(offset) {
  return DAILY_BAR_DATES.map((date, index) => {
    const open = 10 + offset + index * 0.25
    const close = open + (index % 2 === 0 ? 0.2 : -0.1)
    const high = Math.max(open, close) + 0.15
    const low = Math.min(open, close) - 0.12
    return [
      date,
      Number(open.toFixed(2)),
      Number(high.toFixed(2)),
      Number(low.toFixed(2)),
      Number(close.toFixed(2)),
      1000 + index * 100,
    ]
  })
}

export function makeDailyPayload() {
  return {
    schema: 1,
    ok: true,
    run: {
      key: 'session-1/alpha/run-1',
      title: 'AAA.SH · BBB.SH',
      codes: ['BBB.SH', 'AAA.SH'],
      start: '2024-01-02',
      evaluationStart: '2024-01-03',
      end: '2024-01-11',
      interval: '1d',
      source: 'tushare',
      initialCash: 1_000_000,
      status: 'success',
      generatedAt: '2024-01-12T00:00:00Z',
      warnings: ['fixture warning'],
    },
    metrics: {
      total_return: 0.05,
      annual_return: 0.18,
      max_drawdown: -0.0288,
      sharpe: 1.42,
      win_rate: 0.5,
      trade_count: 3,
      benchmark_return: 0.02,
      excess_return: 0.03,
    },
    structured: {
      by_symbol: {
        'AAA.SH': { count: 1, total_pnl: 120 },
        'BBB.SH': { count: 2, total_pnl: 80 },
      },
      by_exit_reason: { signal: { count: 2, total_pnl: 200 } },
    },
    risk: {},
    symbols: [
      { code: 'AAA.SH', bars: dailyBars(1) },
      { code: 'BBB.SH', bars: dailyBars(0) },
    ],
    trades: [
      // BBB.SH is run.codes[0]; these markers match bar dates.
      // Prices sit inside the BBB.SH bar range and are consistent with pnl/returnPct
      // (buy 10.25 → sell 10.75 on 100 shares = +50 / +4.88%).
      {
        time: '2024-01-03',
        code: 'BBB.SH',
        side: 'buy',
        price: 10.25,
        qty: 100,
        event: 'entry',
        pnl: null,
        returnPct: null,
        reason: 'momentum',
        holdingBars: null,
      },
      {
        time: '2024-01-05',
        code: 'BBB.SH',
        side: 'sell',
        price: 10.75,
        qty: 100,
        event: 'exit',
        pnl: 50,
        returnPct: 4.88,
        reason: 'take profit',
        holdingBars: 2,
      },
      // Missing returnPct (older row / entry) must render as `—`, not 0.00%.
      {
        time: '2024-01-08',
        code: 'BBB.SH',
        side: 'buy',
        price: 11,
        qty: 100,
        event: 'entry',
        pnl: null,
        reason: '',
        holdingBars: null,
      },
      {
        time: '2024-01-04',
        code: 'AAA.SH',
        side: 'sell',
        price: 12.4,
        qty: 50,
        event: 'exit',
        pnl: -15.5,
        returnPct: -2.34,
        reason: 'stop loss',
        holdingBars: 1,
      },
    ],
    weights: {
      dates: DAILY_DATES,
      actual: {
        'AAA.SH': [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
        'BBB.SH': [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
      },
      target: {
        'AAA.SH': [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
        'BBB.SH': [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
      },
    },
    rebalances: [
      {
        date: '2024-01-03',
        turnover: 0.5,
        entries: [{ code: 'BBB.SH', weight: 0.5 }],
        exits: [],
        topMoves: [{ code: 'BBB.SH', from: 0, to: 0.5, delta: 0.5 }],
      },
      {
        // Same date twice: the table must still use unique React keys.
        date: '2024-01-03',
        turnover: 0.25,
        entries: [{ code: 'AAA.SH', weight: 0.5 }],
        exits: [{ code: 'BBB.SH', weight: 0.25 }],
        topMoves: [{ code: 'AAA.SH', from: 0, to: 0.25, delta: 0.25 }],
      },
    ],
    equity: {
      dates: DAILY_DATES,
      equity: [1_000_000, 1_020_000, 1_040_000, 1_030_000, 1_010_000, 1_030_000, 1_050_000, 1_045_000],
      drawdown: [0, 0, 0, -0.009615, -0.028846, -0.009615, 0, -0.004762],
      benchmark: [1_000_000, 1_005_000, 1_010_000, 1_008_000, 1_006_000, 1_012_000, 1_015_000, 1_014_000],
      ret: [null, 0.02, 0.019608, -0.009615, -0.019417, 0.019802, 0.019417, -0.004762],
      activeRet: [null, 0.015, 0.015444, -0.007905, -0.017544, 0.017831, 0.017412, -0.003831],
    },
    spec: {
      mode: 'declared',
      declaredIn: 'chart_spec.json',
      strategyFile: 'code/signal_engine.py',
      indicators: [
        { id: 'ma:5', kind: 'ma', label: 'MA5', window: 5, pane: 'overlay', source: 'declared' },
        { id: 'rsi:6', kind: 'rsi', label: 'RSI(6)', window: 6, pane: 'separate', source: 'declared' },
        { id: 'rsi:14', kind: 'rsi', label: 'RSI(14)', window: 14, pane: 'separate', source: 'declared' },
        {
          id: 'macd:12-26-9',
          kind: 'macd',
          label: 'MACD(12,26,9)',
          params: { fast: 12, slow: 26, signal: 9 },
          pane: 'separate',
          source: 'declared',
        },
        {
          id: 'kdj:9-3-3',
          kind: 'kdj',
          label: 'KDJ(9,3,3)',
          window: 9,
          params: { n: 9, k: 3, d: 3 },
          pane: 'separate',
          source: 'declared',
        },
        {
          id: 'ma:zscore-5',
          kind: 'ma',
          label: 'MA(5) of zscore',
          window: 5,
          pane: 'separate',
          input: { recipe: 'zscore_cumsum', window: 5 },
          source: 'declared',
        },
      ],
    },
    annotations: [
      // BBB.SH is the default (effective) symbol; these drawings belong to it.
      // Prices sit inside the BBB.SH bar range (low 9.88 / high 17.4, plus the
      // host's 1% span tolerance), so the host would emit them unchanged.
      {
        type: 'line',
        mode: 'horizontal',
        symbol: 'BBB.SH',
        price: 16.8,
        label: '目标价',
        tone: 'warn',
        lineStyle: 'dashed',
      },
      {
        type: 'point',
        symbol: 'BBB.SH',
        time: '2024-01-05',
        price: 10.9,
        icon: 'arrowUp',
        label: '卖出',
        tone: 'success',
      },
      {
        type: 'box',
        symbol: 'BBB.SH',
        from: { time: '2024-01-03', price: 10.2 },
        to: { time: '2024-01-08', price: 11.4 },
        label: '区间',
      },
      {
        type: 'line',
        mode: 'vertical',
        symbol: 'AAA.SH',
        time: '2024-01-04',
        label: '调仓',
      },
    ],
    series: [
      {
        id: 'zscore:5:BBB.SH',
        label: 'ZSCORE(5)',
        symbol: 'BBB.SH',
        pane: 'separate',
        source: { recipe: 'zscore_cumsum', window: 5 },
        points: DAILY_DATES.map((time, index) => ({ time, value: Number((index * 0.5 - 1).toFixed(2)) })),
      },
      {
        id: 'zscore:5:AAA.SH',
        label: 'ZSCORE(5)',
        symbol: 'AAA.SH',
        pane: 'separate',
        source: { recipe: 'zscore_cumsum', window: 5 },
        points: DAILY_DATES.map((time, index) => ({ time, value: Number((index * 0.25).toFixed(2)) })),
      },
    ],
    quality: { status: 'ok', missing: [], notes: [] },
  }
}

const INTRADAY_TIMES = [
  utc(2024, 1, 2, 15, 0),
  utc(2024, 1, 2, 16, 0),
  utc(2024, 1, 2, 17, 0),
  utc(2024, 1, 2, 18, 0),
  utc(2024, 1, 3, 15, 0),
]

export function makeIntradayPayload() {
  const bars = INTRADAY_TIMES.map((time, index) => {
    const open = 100 + index
    const close = open + (index % 2 === 0 ? 0.5 : -0.25)
    return [time, open, Math.max(open, close) + 0.2, Math.min(open, close) - 0.2, close, 500 + index * 10]
  })
  return {
    schema: 1,
    ok: true,
    run: {
      key: 'intraday/1h-run',
      title: 'AAA.SH 1H',
      codes: ['AAA.SH'],
      start: '2024-01-02',
      evaluationStart: null,
      end: '2024-01-03',
      interval: '1h',
      source: 'tushare',
      initialCash: 100_000,
      status: 'success',
      generatedAt: null,
      warnings: [],
    },
    metrics: { total_return: 0.012, trade_count: 2 },
    structured: null,
    risk: {},
    symbols: [{ code: 'AAA.SH', bars }],
    trades: [
      {
        time: utc(2024, 1, 2, 16, 0),
        code: 'AAA.SH',
        side: 'buy',
        price: 101,
        qty: 100,
        event: 'entry',
        pnl: null,
        returnPct: null,
        reason: 'breakout',
        holdingBars: null,
      },
      {
        // 17:00 is a real bar time, so the host would emit both trades and both
        // become markers. Client-side filtering of an off-grid trade (which the
        // host skips while parsing) is covered with a synthetic trade in
        // `client-backtest.test.mjs`.
        time: utc(2024, 1, 2, 17, 0),
        code: 'AAA.SH',
        side: 'sell',
        price: 101.5,
        qty: 100,
        event: 'exit',
        pnl: 50,
        returnPct: 0.5,
        reason: 'scalp',
        holdingBars: 0,
      },
    ],
    weights: {
      dates: INTRADAY_TIMES,
      actual: { 'AAA.SH': [1, 1, 1, 0, 1] },
      target: { 'AAA.SH': [1, 1, 0, 0, 1] },
    },
    rebalances: [
      {
        date: utc(2024, 1, 2, 17, 0),
        turnover: 1,
        entries: [],
        exits: [{ code: 'AAA.SH', weight: 1 }],
      },
    ],
    equity: {
      dates: INTRADAY_TIMES,
      equity: [100_000, 100_200, 100_500, 100_400, 101_200],
      drawdown: [0, 0, 0, -0.000996, 0],
      benchmark: [null, 100_100, 100_300, 100_250, 100_900],
      ret: [null, 0.002, 0.002994, -0.000996, 0.007968],
      activeRet: [null, 0.001, 0.001994, -0.001496, 0.002968],
    },
    spec: {
      mode: 'inferred',
      strategyFile: 'code/signal_engine.py',
      indicators: [],
    },
    annotations: [
      {
        type: 'line',
        mode: 'vertical',
        symbol: 'AAA.SH',
        time: utc(2024, 1, 2, 16, 0),
        label: '调仓',
        tone: 'accent',
      },
    ],
    series: [],
    quality: { status: 'ok', missing: [], notes: [] },
  }
}

/** Deep clone a payload so a test can patch it without touching the fixture. */
export function clone(value) {
  return JSON.parse(JSON.stringify(value))
}
