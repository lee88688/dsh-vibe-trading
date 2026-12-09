# 回测工作流与参数（backtest workflow）

> 面向使用者和后续维护者：一次回测需要准备什么、`backtest` 工具怎么被调用、参数各自影响什么，
> 以及图表/诊断从哪些产物读数据。设计事实见 [`architecture.md`](architecture.md) §3.1，
> 上游使用方式见 [`decisions.md`](decisions.md) D30–D32。

## 1. 一个 run 目录的最小结构

Vibe-Trading 的回测以 **run 目录**为单位。工具 `backtest(run_dir)` 只接受一个已经准备好
`config.json` + `code/signal_engine.py` 的目录；它不负责生成策略，也不改你的文件。

```
runs/<run_id>/
├─ config.json            # 必填：行情源、标的、区间、资金、成本、调仓方式
├─ code/
│  └─ signal_engine.py    # 必填：class SignalEngine + generate(data_map)
└─ artifacts/             # 回测成功后由引擎写入（不要手写）
   ├─ ohlcv_<code>.csv
   ├─ equity.csv
   ├─ metrics.csv
   ├─ trades.csv
   ├─ positions.csv / target_positions.csv
   ├─ rebalance_notes.json
   └─ risk_xray.json
```

`run_card.json`、`state.json` 由引擎/工具写入，记录产物哈希、指标、状态和警告；`planner_output.json` /
`design_spec.json` 只有走完整 strategy 规划流程时才存在（本机语料里目前为 0）。

## 2. 两种实际用法

**A. agent 全流程（常见）**：研究 → 写 `config.json` 和 `signal_engine.py`（通过 `write_file` /
`edit_file`）→ 调 `backtest(run_dir)` → 读 `artifacts/*` 与 `run_card.json` 诊断 → 改代码重跑。
`backtest-diagnose` 技能规定先看 `metrics.csv` / `equity.csv` / `trades.csv`，再看源码，最后才改。

**B. 已有 run 只重跑（我们做验收时用的）**：把 `config.json` 和 `code/signal_engine.py` 放好，
直接让 agent 调 `backtest(run_dir=...)`。适合复现/对比，不涉及策略生成。

两种方式最终都落到同一个 run 目录，图表只读这些产物，不需要额外接口或 VT 改动。

## 3. config.json 参数

必填：

| 字段 | 说明 |
|---|---|
| `source` | 行情源：`local` / `tushare` / `yfinance` / `akshare` / `baostock` / `auto` 等（完整集合由 VT loader registry 决定） |
| `codes` | 标的列表，如 `["159915.SZ"]`；不能为空 |
| `start_date` | 数据起点（可早于评估起点，用于指标预热） |
| `end_date` | 数据终点 |

常用可选：

| 字段 | 默认 | 作用 |
|---|---|---|
| `evaluation_start_date` | 无 | **业绩从这一天开始算**；之前的 bar 只做指标预热。长 lookback 策略必须设，否则前 N 根会被算进收益 |
| `warmup_bars` | 无 | 与上者二选一，用 bar 数表达预热边界 |
| `interval` | `1D` | `1m`/`5m`/`15m`/`30m`/`1H`/`4H`/`1D`/`1W`/`1M` |
| `initial_cash` | `1000000` | 必须 > 0；收益率以它为分母 |
| `commission` / `commission_rate` / `commission_min` | 0 | 佣金；`commission` 与 `commission_rate` 二选一即可 |
| `stamp_tax` / `transfer_fee` / `slippage` | 0 | 卖出印花税、过户费、滑点（按成交额比例） |
| `position_adjustment` | `hold` | `hold`：只在目标变化时调仓；`rebalance`：按目标权重定期校准 |
| `rebalance_tolerance` | `0.0` | `rebalance` 下的漂移容忍带；0 表示每次按目标精确校准 |
| `benchmark` | 等权买持 | 显式基准代码；`auto` 让引擎选市场参考；取不到时记录等权 fallback 警告 |
| `engine` | `daily` | `daily` 或 `options`（期权引擎参数不同） |
| `fundamental_fields` / `event_feeds` | 无 | 基本面/事件数据（仅部分 source 支持） |

`config.json` 允许额外字段（schema `extra="allow"`），但图表只读取上表这些；不要指望额外字段自动变成图表内容。

## 4. code/signal_engine.py 契约

引擎执行 `import module; SignalEngine().generate(data_map)`，`data_map` 是 `{code: DataFrame}`，
DataFrame 的列包含 `open/high/low/close/volume`（部分源还有 `vwap/amount`），index 是时间。

`generate` 返回 `{code: pd.Series}` 或 `{code: pd.DataFrame}`，**值是目标权重**（0–1，组合内可加总为 1；
空仓 0）。引擎默认在**下一根 bar 开盘**按目标成交，所以策略里通常不需要自己 `shift`；如果在信号里
用了当日收盘价，回测收益仍从下一根开始，避免未来函数。

一个最小可跑策略（单标的 MA 双均线）：

```python
import pandas as pd


class SignalEngine:
    FAST = 5
    SLOW = 20

    def generate(self, data_map):
        out = {}
        for code, df in data_map.items():
            close = df["close"].astype(float)
            fast = close.rolling(self.FAST).mean()
            slow = close.rolling(self.SLOW).mean()
            target = (fast > slow).astype(float)
            out[code] = pd.Series(target.values, index=df.index, name=code)
        return out
```

## 5. 图表/诊断从哪里读数据

图表不调用 VT 接口，直接读 run 产物：

| 产物 | 图表用途 |
|---|---|
| `artifacts/ohlcv_<code>.csv` | K 线、成交量、指标计算 |
| `artifacts/equity.csv` | 净值、基准、回撤曲线；running-peak 回撤区间 |
| `artifacts/metrics.csv` | 指标卡（总收益/年化/回撤/Sharpe/胜率/交易数/基准/超额） |
| `artifacts/trades.csv` | 买卖 marker、交易明细 |
| `artifacts/positions.csv` + `target_positions.csv` | 目标/实际权重 pane |
| `artifacts/rebalance_notes.json` | 调仓记录（买入/卖出/主要权重变化） |
| `artifacts/risk_xray.json` | 风险结构（面板当前透传，不直接绘图） |
| `code/signal_engine.py` | L1 指标推断与源码证据（只读文本，不执行） |
| `chart_spec.json` | 可选：agent 声明的指标、标注、可复算序列（见 §5.1） |
| `config.json` / `run_card.json` / `state.json` | 页头元信息、质量与警告 |

因此：**只要 run 产物完整，历史 run 不需要重跑就能看图**；解析失败会把原因直接显示在 tab 里。

### 5.1 `chart_spec.json`（agent 声明）

图表支持一个**插件自有**的 sidecar，由 agent 用 `vt_call("write_file")` 写在 run 根目录。
它只影响展示，不参与回测、不改变 `strategy_hash`、不写进 `run_card.json`；引擎会忽略这个文件。
详细 schema/示例由 VT 技能 `vibe-trading-chart` 提供（agent 在写之前 `vt_load_skill`），这里只列约定：

```json
{
  "schema": 1,
  "indicators": [
    {"kind": "ma", "window": 40},
    {"kind": "atr", "window": 24},
    {"kind": "ma", "window": 11, "source": {"recipe": "zscore_cumsum", "window": 20}}
  ],
  "annotations": [
    {"type": "line", "symbol": "159915.SZ", "mode": "horizontal", "price": 3.55, "label": "压力位", "tone": "warn", "lineStyle": "dashed"},
    {"type": "line", "symbol": "159915.SZ", "mode": "vertical", "time": "2024-09-24", "label": "政策日"},
    {"type": "line", "symbol": "159915.SZ", "mode": "segment", "from": {"time": "2024-01-02", "price": 2.8}, "to": {"time": "2024-05-10", "price": 3.4}, "extend": "right"},
    {"type": "box", "symbol": "159915.SZ", "from": {"time": "2024-03-01", "price": 2.9}, "to": {"time": "2024-06-01", "price": 3.3}, "label": "震荡区"},
    {"type": "point", "symbol": "159915.SZ", "time": "2024-04-15", "price": 3.1, "icon": "arrowUp", "label": "突破"}
  ],
  "series": [
    {"id": "z", "label": "z-score 累积", "symbol": "159915.SZ", "pane": "separate",
     "source": {"recipe": "zscore_cumsum", "window": 20}}
  ]
}
```

约定：

- `indicators` 出现时**替代** L1 推断（空数组表示“明确不画指标”）；省略时回退 L1。
- `source` 仅对 `ma/ema/boll/momentum/volatility` 生效，取 `close/open/high/low/volume/returns`
  或 `{"recipe":"zscore_cumsum","window":N}`；固定输入 kind（rsi/macd/kdj/atr）忽略它。
- `annotations` 只画在价格 pane；`symbol` 必须是该 run 的 code（单标的可省略；多标的必须显式写，
  要全标就重复条目）。时间必须是该标的 bar 日期，价格必须落在该 run 的 low/high 范围内；最多 40 条。
- `series` v1 只支持 `zscore_cumsum` recipe，由 host 从 OHLCV 重算（不接收 agent 手写数据点），
  最多 3 条，每条一个独立副图；不支持 CSV/脚本/任意公式。
- 文件非法（JSON/schema）或条目非法时，坏条目跳过并写入 quality note；指标声明整体不可用时回退 L1，
  图表不会因一个标注错误而空白。
- 历史 run 没有该文件就回退 L1；agent 也可以在回测完成后补写，不需要重跑。
- 图表已内置目标/实际权重、净值/基准、回撤、交易和调仓，不要用 `chart_spec.json` 重复声明这些产物。
- `chart_spec.json` 里的值不需要数字门禁 ref；只有最终回答正文里引用的回测指标才走 `report_figures`。
  回测指标的 ref 可用 run 目录，或被拒绝时改用 backtest 结果的
  `[tool_call_id: call-xxxxxxxx]::summary.metrics.<name>`（adapter 也会把 run 目录自动映射到 call id）。

## 6. 常见诊断顺序

1. 指标卡：总收益/回撤/Sharpe/基准对比是否异常；
2. 回撤区间表：最深回撤发生在哪一段，点行缩放；看该段的价格、权重、指标；
3. 调仓记录/交易明细：是否有 0 交易、交易过晚、频繁换仓、期末仍持仓；
4. 指标来源：图上画的指标是不是策略真实使用的（`chart_spec.json` 声明 / 源码推断 / 默认参考），
   自定义公式是否被声明为可复算 recipe；
5. 仍不对再读 `signal_engine.py` 与 `run_card.json` 的 warnings，改代码重跑。
