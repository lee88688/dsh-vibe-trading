---
name: vibe-trading-chart
description: Declare indicators, drawings and verified derived series for the DSH Vibe-Trading backtest chart.
category: tool
---

# Vibe-Trading chart spec

Use this skill when a backtest run should be explained visually in the DSH Web
chart. The chart reads one optional sidecar file next to the run's artifacts:

```
<run_dir>/chart_spec.json
```

It is **presentation data only**. It never changes the backtest, the strategy
hash, or `run_card.json`. Write it with Vibe-Trading's `write_file` tool (load
`runio` first, as for `config.json`); do not use the DSH file tools for a run
directory outside the workspace.

## When to write or update it

- Write it after `code/signal_engine.py` exists and before or after the
  `backtest` call; it is independent of the run result.
- Re-write it whenever the strategy's indicators, drawings, or plotted derived
  series change, or when the strategy is adapted into a new run.
- If the strategy uses no indicators, drawings, or derived series, omit the file.
- Historical runs without the file fall back to source inference; a missing file
  is not an error.

## Schema

```json
{
  "schema": 1,
  "indicators": [
    {"kind": "ma", "window": 40},
    {"kind": "atr", "window": 24},
    {"kind": "ma", "window": 11, "source": {"recipe": "zscore_cumsum", "window": 20}}
  ],
  "annotations": [
    {"type": "line", "symbol": "159915.SZ", "mode": "horizontal", "price": 3.55, "label": "resistance", "tone": "warn", "lineStyle": "dashed"},
    {"type": "line", "symbol": "159915.SZ", "mode": "vertical", "time": "2024-09-24", "label": "policy day"},
    {"type": "line", "symbol": "159915.SZ", "mode": "segment", "from": {"time": "2024-01-02", "price": 2.8}, "to": {"time": "2024-05-10", "price": 3.4}, "extend": "right"},
    {"type": "box", "symbol": "159915.SZ", "from": {"time": "2024-03-01", "price": 2.9}, "to": {"time": "2024-06-01", "price": 3.3}, "label": "range"},
    {"type": "point", "symbol": "159915.SZ", "time": "2024-04-15", "price": 3.1, "icon": "arrowUp", "label": "breakout"}
  ],
  "series": [
    {"id": "z", "label": "z-score cumulative", "symbol": "159915.SZ", "pane": "separate", "source": {"recipe": "zscore_cumsum", "window": 20}}
  ]
}
```

All three top-level arrays are optional. `schema` must be `1` when present.

## Indicators

Supported `kind` values:

`ma`, `ema`, `boll`, `macd`, `rsi`, `kdj`, `atr`, `momentum`, `volatility`.

- `window`: integer 1–500; defaults are 20 for ma/ema/boll/volatility, 14 for
  rsi/atr, 9 for kdj/momentum.
- `params`: optional numeric overrides, e.g. macd `{"fast":12,"slow":26,"signal":9}`,
  boll `{"width":2}`, kdj `{"n":9,"k":3,"d":3}`.
- `source`: optional input for `ma`, `ema`, `boll`, `momentum`, `volatility`:
  - `"close"` (default), `"open"`, `"high"`, `"low"`, `"volume"`, `"returns"`;
  - or `{"recipe": "zscore_cumsum", "window": N}`.
  Fixed-input kinds (`rsi`, `macd`, `kdj`, `atr`) ignore `source`.
- `label`: optional display name (≤40 chars).
- `pane` is automatic: `ma`/`ema`/`boll` on close overlay the price pane; every
  other combination gets its own sub-pane. Do not try to force a pane.
- Declare only indicators the strategy actually uses, with the strategy's real
  parameters. Do not add reference indicators just to fill space.
- If `indicators` is omitted, the chart falls back to source inference. An empty
  array means "explicitly no indicator".

## Annotations

Drawings are for the price pane only. `symbol` must be one of the run's codes;
on a single-symbol run it may be omitted. To mark several symbols, repeat the
entry per symbol — there is no `all` value.

Shared optional fields: `label` (≤60 chars), `tone`
(`accent|warn|success|muted`), `lineStyle` (`solid|dashed|dotted`), `width` (`1|2`).

### `line`

- `mode: "horizontal"` → `price` (required).
- `mode: "vertical"` → `time` (required).
- `mode: "segment"` → `from` and `to`, each `{"time","price"}`; optional
  `extend: "right"` to extend the line to the right edge (no left extension).
- `mode` may be omitted: price only → horizontal, time only → vertical,
  from+to → segment.

### `box`

`from` and `to`, each `{"time","price"}`. Corners may be in any order.

### `point`

`time`, `price`, optional `icon`: `arrowUp|arrowDown|circle|square|none`.
`none` renders only the label.

Validation: times must be bar dates of that symbol; prices must be within the
run's low/high range; at most 40 annotations per run. Invalid entries are
skipped and shown as a quality note, so keep drawings few and meaningful.

## Derived series

Only one verified recipe is supported in this version:

```json
{"id": "z", "label": "z-score cumulative", "symbol": "159915.SZ",
 "pane": "separate", "source": {"recipe": "zscore_cumsum", "window": 20}}
```

The host computes it from the saved OHLCV; the formula is exactly:

```
r = close.pct_change()
sigma = r.rolling(window, min_periods=window).std()   # sample std, ddof=1
z = (r / sigma).fillna(0).cumsum()
```

Use it only when the strategy's own derived series matches this formula.
`window` is required (1–500). At most 3 series per run; each gets its own pane.
Do **not** put raw point data, CSV paths, scripts, or arbitrary formulas in the
spec — that path is deliberately unsupported.

## Finishing touches

- Values inside `chart_spec.json` do **not** need `report_figures` evidence refs:
  the file is presentation data, not an answer figure.
- When the final answer quotes backtest metrics (return, drawdown, Sharpe, final
  value), declare them with `report_figures`; a backtest metric's ref may be the
  run directory or the backtest result's `[tool_call_id: call-xxxxxxxx]` (for
  example `call-xxxxxxxx::summary.metrics.final_value`).
- After writing `chart_spec.json`, stop chart work. Do not open plugin source or
  generate PNGs just to verify the chart; the Web chart tab is the verification.

## Do not

- Do not edit `signal_engine.py` to emit chart data; the engine has no chart hook.
- Do not add an `artifact` source: weights, equity, benchmark, drawdown, trades
  and rebalances are already rendered by the chart from run artifacts.
- Do not use `chart_spec.json` to change strategy logic, parameters, or results.
- Do not invent prices, dates, or series points; the host validates geometry and
  recomputes recipes, and rejects what it cannot verify.
