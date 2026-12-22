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
Limits: at most **8 indicators**, **40 annotations** and **3 series** per run.
Entries beyond a limit are truncated and reported as chart warnings (quality
notes); an invalid entry is skipped with a warning so one typo cannot hide the
rest. The backtest result itself is never affected.

## Indicators

Supported `kind` values:

`ma`, `ema`, `boll`, `macd`, `rsi`, `kdj`, `atr`, `momentum`, `volatility`.

- At most 8 indicators; extra entries are ignored and noted in the quality notes.
- `window`: integer 1–500; defaults are 20 for ma/ema/boll/volatility, 14 for
  rsi/atr, 9 for kdj/momentum.
- `params`: optional overrides, valid only for the keys below (integers unless
  noted); an unknown key or an out-of-range/non-integer value makes the whole
  entry invalid — it is skipped and reported as a chart warning:
  - `macd`: `fast`, `slow`, `signal` — integers 1–500, defaults 12 / 26 / 9.
  - `kdj`: `n`, `k`, `d` — integers 1–500; `n` defaults to `window` (9),
    `k`/`d` default 3.
  - `boll`: `width` — finite number, 0 < width ≤ 10, default 2.
  - `ma`, `ema`, `rsi`, `atr`, `momentum`, `volatility`: no valid `params`;
    use `window` instead. A non-empty `params` object is invalid for these kinds.
- `source`: optional input for `ma`, `ema`, `boll`, `momentum`, `volatility`:
  - `"close"` (default), `"open"`, `"high"`, `"low"`, `"volume"`, `"returns"`;
  - or `{"recipe": "zscore_cumsum", "window": N}`.
  An unrecognized `source` value on these kinds skips the entry with a quality
  note.
  Fixed-input kinds (`rsi`, `macd`, `kdj`, `atr`) have no `source` input:
  `source` is ignored for them even if written (it is not an error).
- `label`: optional display name (≤40 chars). When omitted, the host labels the
  indicator from its effective parameters, e.g. `MA20`, `EMA20`, `BOLL(20,2)`,
  `MACD(12,26,9)`, `KDJ(9,3,3)`, `RSI14`, `ATR14`, `动量9`, `波动率20`; a custom
  source adds a suffix such as `·open` or `·z(20)`.
- `pane` is automatic: `ma`/`ema`/`boll` on close overlay the price pane; every
  other combination gets its own sub-pane. Do not try to force a pane (a
  `pane` field in the spec is ignored).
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
Invalid style values are **not** fatal: `tone` falls back to `accent` (lines and
points) or `muted` (boxes), `lineStyle` to `solid`, `width` to `1`, `icon` to
`circle`, and `extend` to `none`. Over-long labels are truncated.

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

Validation:

- `time` must match a bar time of that symbol: a daily run uses bar dates
  (`YYYY-MM-DD`); an intraday run also accepts the bar's timestamp/UTC epoch
  seconds, and a date-only value maps to that day's first bar. A `line`
  segment's two endpoints may not be identical.
- `price` must be within the run's low/high range, with a **1% tolerance** of
  the symbol's bar range (a price may sit slightly outside the range by up to
  1% of `high − low`).
- At most 40 annotations per run; extra entries are ignored and noted.
- An invalid `type`, unknown/missing `symbol`, unrecognized `mode`, or invalid
  time/price/geometry skips that entry and adds a quality note. Keep drawings
  few and meaningful.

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
`window` is required (integer 1–500). At most 3 series per run; extra entries
are ignored and noted, each accepted series gets its own pane, and an invalid
entry is skipped with a quality note. `id` defaults to a recipe-based name and
is capped at 80 chars; `label` is capped at 40 chars.
Do **not** put raw point data, CSV paths, scripts, or arbitrary formulas in the
spec — that path is deliberately unsupported.

## Finishing touches

- Values inside `chart_spec.json` do **not** need `report_figures` evidence refs:
  the file is presentation data, not an answer figure.
- When the final answer quotes backtest metrics (return, drawdown, Sharpe, final
  value), declare them with `report_figures`:
  - **Summary metrics** (`summary.metrics.*`): ref = the run directory (`rp`,
    `rp::sharpe`, `rp::metrics.final_value`) or the backtest result's
    `[tool_call_id: call-xxxxxxxx]` (e.g.
    `call-xxxxxxxx::summary.metrics.final_value`). If a run-directory ref is not
    accepted, re-declare with the call-id form.
  - **Artifact values** (weights in `target_positions.csv`, trades,
    `risk_xray.json` fields such as `var_95`): first read the run with
    `read_run_artifact`, then use the artifact ref
    (`rp/artifacts/target_positions.csv`, `rp::target_positions.csv`,
    `rp::var_95`, `rp::TEST.SH` for a table column). A JSON artifact field
    (`risk_xray.json`, `run_card.json`) may also use the `read_run_artifact`
    result's `[tool_call_id]` plus the field name (e.g. `call-yyyyyyyy::var_95`);
    table cells are grounded by the artifact ref.
  - The run directory echoed by the backtest result is usually absolute; use
    the returned path verbatim. A run name, full path, or `~`/working-directory
    relative path is accepted; when a short name or `run_id` matches more than
    one run, write the full run directory path.
- After writing `chart_spec.json`, stop chart work. Do not open plugin source or
  generate PNGs just to verify the chart; the Web chart tab is the verification.

## Do not

- Do not edit `signal_engine.py` to emit chart data; the engine has no chart hook.
- Do not add an `artifact` source: weights, equity, benchmark, drawdown, trades
  and rebalances are already rendered by the chart from run artifacts.
- Do not use `chart_spec.json` to change strategy logic, parameters, or results.
- Do not invent prices, dates, or series points; the host validates geometry and
  recomputes recipes, and rejects what it cannot verify.
