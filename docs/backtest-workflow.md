# 回测工作流与参数（backtest workflow）

> 面向使用者和后续维护者：一次回测需要准备什么、`backtest` 工具怎么被调用、参数各自影响什么，
> 以及图表/诊断从哪些产物读数据。设计事实见 [`architecture.md`](architecture.md) §3.1，图表相关决策见
> [`decisions.md`](decisions.md) D30–D34；声明式图表的技能说明见 skill `vibe-trading-chart`。
> 本文按上游 `vibe-trading-ai` 0.1.19 的实际行为核对（`runner.py`、`engines/base.py`、`engines/china_a.py`、
> `src/tools/backtest_tool.py`）。

## 1. 一个 run 目录的最小结构

Vibe-Trading 的回测以 **run 目录**为单位。工具 `backtest(run_dir)` 只接受一个已经准备好
`config.json` + `code/signal_engine.py` 的目录；它不负责生成策略，也不改你的文件。

```
runs/<run_id>/
├─ config.json            # 必填：行情源、标的、区间、资金、成本、调仓方式（见 §3）
├─ code/
│  └─ signal_engine.py    # 必填：class SignalEngine + generate(data_map)（见 §4）
├─ chart_spec.json        # 可选：插件自有的图表声明 sidecar（见 §5.1）
├─ run_card.json          # 回测后由引擎写入：配置摘要、指标、产物清单、哈希、警告
├─ run_card.md            # run_card.json 的人类可读版
├─ state.json             # 回测后由 backtest 工具写入：{"status": "success" | "error", ...}
└─ artifacts/             # 回测成功后由引擎写入（不要手写）
   ├─ ohlcv_<code>.csv
   ├─ equity.csv
   ├─ metrics.csv
   ├─ trades.csv
   ├─ fills.jsonl         # 逐笔成交审计（append-only；图表不直接绘图）
   ├─ positions.csv / target_positions.csv
   ├─ rebalance_notes.json / rebalance_notes.md
   ├─ risk_xray.json / risk_xray.md
   └─ validation.json     # 仅当引擎产出验证结果
```

`run_card.json`（schema 1.0）记录 `backtest`（codes/dates/interval/source/initial_cash）、`metrics`、
`warnings`、`reproducibility`（`config_hash`、`strategy_hash`）、`structured_metrics`、`generated_at`、
`artifacts` 等；`run_card.md` 是同一份内容的可读摘要。`state.json` 由 `backtest` 工具在成功/失败时写入
（`RunStateStore.mark_success/mark_failure`）。`planner_output.json` / `design_spec.json` 只有走完整
strategy 规划流程时才存在（本机语料里目前为 0）。

图表对产物的硬性要求是 `run_card.json` + `artifacts/equity.csv` + `artifacts/ohlcv_*.csv`；其余产物缺失
只会标成「部分产物」并写 quality note，不会让整张图空白。

## 2. 两种实际用法

**A. agent 全流程（常见）**：研究 → 写 `config.json` 和 `signal_engine.py`（通过 `write_file` /
`edit_file`）→ 调 `backtest(run_dir)` → 读 `artifacts/*`、`run_card.json`/`run_card.md` 与 `state.json`
诊断 → 改代码重跑。`backtest-diagnose` 技能规定先看 `metrics.csv` / `equity.csv` / `trades.csv`，再看源码，
最后才改。

**B. 已有 run 只重跑（我们做验收时用的）**：把 `config.json` 和 `code/signal_engine.py` 放好，
直接让 agent 调 `backtest(run_dir=...)`。适合复现/对比，不涉及策略生成。

两种方式最终都落到同一个 run 目录，图表只读这些产物，不需要额外接口或 VT 改动。

## 3. config.json 参数

必填（`BacktestConfigSchema` 要求）：

| 字段 | 说明 |
|---|---|
| `codes` | 标的列表，如 `["159915.SZ"]`；不能为空，也不能含空字符串 |
| `start_date` | 数据起点（`YYYY-MM-DD`；可早于评估起点，用于指标预热） |
| `end_date` | 数据终点（`YYYY-MM-DD`） |

常用可选：

| 字段 | 默认 | 作用 |
|---|---|---|
| `source` | `tushare` | 行情源；取值由 VT loader registry 决定（`tushare` / `yfinance` / `akshare` / `baostock` / `okx` / `binance` / `ccxt` / `sina` / `yahoo` / `stooq` / `eastmoney` / `tencent` / `gildata` / `local` / `auto` 等，完整集合见 `backtest/loaders/registry.py` 的 `VALID_SOURCES`）。注意：引擎 schema 默认 `tushare`，但 agent 调用的 `backtest` 工具在入口要求 `config.json` **显式**写 `source`（缺省会直接返回 error）；实际使用时请总是显式填写 |
| `evaluation_start_date` | 无 | **业绩从这一天开始算**；之前的 bar 只做指标预热，不产生交易/净值/基准/指标。长 lookback 策略必须设，否则前 N 根会被算进收益 |
| `warmup_bars` | 无 | 与上者二选一，用 bar 数表达预热边界（`>= 0`） |
| `interval` | `1D` | `1m`/`5m`/`15m`/`30m`/`1H`/`4H`/`1D`/`1W`/`1M` |
| `initial_cash` | `1000000` | 必须 > 0；收益率以它为分母 |
| `position_adjustment` | `hold` | `hold`：只在**方向翻转或目标归零**时调仓，同向 resize 被丢弃并记录警告（见下）；`rebalance`：按目标权重定期校准 |
| `rebalance_tolerance` | `0.0` | 仅 `rebalance` 下生效的漂移容忍带（`>= 0`）：持有权重相对目标的漂移超过该比例才执行 resize；目标本身变化时总会执行。0 表示每次按目标校准 |
| `benchmark` | 等权买持 | 显式基准代码；`auto` 让引擎选市场参考；取不到时记录等权 fallback 警告 |
| `engine` | `daily` | `daily` 或 `options`（期权引擎参数不同）。`daily` 下市场规则引擎（A 股 T+1/涨跌停/手数、美股/港股/英股费用等）按 `codes` 自动选择，不需要也不应该手填引擎名 |
| `fundamental_fields` / `event_feeds` | 无 | 基本面/事件数据（仅部分 source 支持） |

### 3.1 成本与滑点（按引擎不同）

0.1.19 没有全局统一的费率默认值：每个引擎有各自的配置键和默认值，**A 股默认值不是 0**；只写
`commission`/`stamp_tax` 等通用键不一定被当前引擎读取，未识别的键会在 `run_card.json` 的 `warnings`
里提示（`Config keys unused by selected …` / unrecognized config keys）。

| 引擎（按 codes 自动选择） | 默认费用/滑点 |
|---|---|
| A 股 `ChinaAEngine` | `commission_rate` 0.00025（万 2.5，`commission_min` ¥5 双边）、`stamp_tax` 0.0005（卖出单边）、`transfer_fee` 0.00001（双边）、`slippage` 0.001；强制 `leverage=1.0`，不可做空，T+1，主板/创业板/科创板/北交所涨跌停与手数规则不同 |
| 美股/港股/英股/加股 `GlobalEquityEngine` | 美股佣金 0、`slippage_us` 0.0005；港股 `hk_commission` 0.00015、`hk_stamp_tax` 0.001（双边）、`hk_levy` 0.0000565、`hk_settlement` 0.00002、`slippage_hk` 0.001；英股 `uk_stamp_tax` 0.005（买方）、`slippage_uk` 沿用 `slippage_us`；加股 `ca_commission` 默认 0、`slippage_ca` 沿用 `slippage_us` |
| 加密 `CryptoEngine` | `maker_rate` 0.0002、`taker_rate` 0.0005（可被 `commission` 覆盖） |
| 期权 `options` 引擎 | `commission` 默认 0.001 |
| 其它市场（期货、外汇、印度、韩国、越南、巴西等） | 各自模块有独立键与默认值；写配置前先看对应 `backtest/engines/*.py` 的 docstring，不要假设为 0 |

> 结论：写回测说明时不要写「默认全天候零成本」；至少说明用了哪个引擎/市场、默认费用与滑点是多少，
> 以及是否需要显式覆盖。`china_a.py` 的文件头注释列出了 A 股费用口径，是核对基准。

### 3.2 `hold` 与 `rebalance` 的实际差异

- `hold`（默认）：只在**目标方向翻转**（多→空/空→多）或**目标归零**时平仓/开仓；同向的权重 resize
  不会成交，而是记入 metrics 的 `dropped_target_adjustment_count` / `dropped_target_adjustments`
  （最多列 20 条明细）并输出 warning。`rebalance_notes.json` 的 `target_change_count` 描述的是策略
  **请求**，不是成交；脚本/报告里不要把二者当成同一件事。需要同向加仓/减仓时改用 `rebalance`。
- `rebalance`：每根 bar 把组合校准到目标权重（在 `rebalance_tolerance` 容忍带内允许不调）；目标改变时
  总会执行。`rebalance_mask` 等时序控制只允许出现在 `rebalance` 模式下。

`config.json` 允许额外字段（schema `extra="allow"`），但图表只读取上表这些与 `run_card.json` 中的摘要；
不要指望额外字段自动变成图表内容。

## 4. code/signal_engine.py 契约

引擎执行 `import module; SignalEngine().generate(data_map)`，`data_map` 是 `{code: DataFrame}`，
DataFrame 的列包含 `open/high/low/close/volume`（部分源还有 `vwap/amount`），index 是 `DatetimeIndex`。

- `generate` 必须返回 `dict[str, pd.Series]`。**只接受 `pd.Series`**：返回 DataFrame 或其它类型会得到
  明确错误（`SignalEngine.generate() must return Dict[str, pd.Series]` / `expected pd.Series`）并结束本次
  run；返回 dict 里不在 `data_map` 的 code 会被忽略，全部无效则报 `No valid signals generated`。
- Series 的值是**目标权重**（不是股数/金额）：NaN 按 0 处理，先 **clip 到 `[-1, 1]`**；随后引擎把信号
  **shift 1 根 bar**（下一根 bar 开盘成交），再按每根 bar 的 `sum(abs(weights))` 归一化（分母下限 1.0），
  因此任意 bar 都满足 `sum(abs(weights)) <= 1`。空仓写 0；负值表示做空（A 股等引擎不允许做空，会被规则拦住）。
- 因为引擎默认在**下一根 bar 开盘**按目标成交，策略里通常不需要自己 `shift`；如果在信号里用了当日收盘价，
  回测收益仍从下一根开始，避免未来函数。
- 预热：信号在整个加载区间上计算，然后 `evaluation_start_date` / `warmup_bars` 之前的前缀会被切掉，
  不参与交易、净值、基准与指标。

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
| `artifacts/trades.csv` | 买卖 marker、交易明细（最多取最近 60 笔展示） |
| `artifacts/positions.csv` + `target_positions.csv` | 目标/实际权重 pane |
| `artifacts/rebalance_notes.json` | 调仓记录（买入/卖出/主要权重变化；最近 20 次） |
| `artifacts/risk_xray.json` | 风险结构（面板当前透传，不直接绘图） |
| `code/signal_engine.py` | L1 指标推断与源码证据（只读文本，不执行） |
| `chart_spec.json` | 可选：agent 声明的指标、标注、可复算序列（见 §5.1） |
| `run_card.json` / `config.json` / `state.json` | 页头元信息、run 标题/codes、指标回退、质量与警告（`run_card.json` 缺失则 tab 直接报错） |
| `fills.jsonl` / `validation.json` / `*.md` | 图表不读取；用于人工审计/诊断（`fills.jsonl` 是逐笔成交证据） |

因此：**只要 run 产物完整，历史 run 不需要重跑就能看图**；解析失败会把原因直接显示在 tab 里。

**runs 根**（图表从哪里找 run）：图表路由与 `vibeTrading` 投影固定使用
`resolveRuntimeHome(cfg)/runs`，与 worker 写入 run 的目录同源（`config.json` 的 `workDir`、
`worker.runtimeHome` 参与解析，见 `src/lib/chart/build.ts` 的 `resolveRunsRoot`）。
`worker.allowedRunRoots` 只是 worker 的允许读取根（`VIBE_TRADING_ALLOWED_RUN_ROOTS`），**不作为图表根**：
把它改成替换默认 runs 根的高级用法不会出卡片（run_dir 不在图表根内）且图表路由 404；默认值或只在默认根之外
追加额外根不受影响。`apply` 检测到 `allowedRunRoots` 不含图表根时会在 `plugin.log` 写一行 warning，但不改行为。

### 5.1 `chart_spec.json`（agent 声明）

图表支持一个**插件自有**的 sidecar，由 agent 用 `vt_call("write_file")` 写在 run 根目录。
它只影响展示，不参与回测、不改变 `strategy_hash`、不写进 `run_card.json`；引擎会忽略这个文件。
完整 schema/示例由 VT 技能 `vibe-trading-chart` 提供（agent 在写之前 `vt_load_skill`），这里只列约定与
校验边界：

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

约定与上限：

- 文件不超过 **128 KB**；`schema` 只支持 `1`；`indicators`/`annotations`/`series` 三个数组都可选。
- `indicators` 出现时**替代** L1 推断（空数组表示“明确不画指标”）；省略或全部条目非法时回退 L1。
  最多 **8 条**；超出的条目被截断并写 quality note。
  - `kind`：`ma`、`ema`、`boll`、`macd`、`rsi`、`kdj`、`atr`、`momentum`、`volatility`。
  - `window`：整数 1–500；默认 `ma/ema/boll/volatility` 20、`rsi/atr` 14、`kdj/momentum` 9。
  - `params` 按 kind 白名单校验（非法值让整条跳过并写 warning）：
    - `ma`/`ema`/`rsi`/`atr`/`momentum`/`volatility`：不接受 params（只接受 window）。
    - `boll`：`width` 有限数且 `0 < width <= 10`，默认 2。
    - `macd`：`fast`/`slow`/`signal` 整数 1–500，默认 12/26/9。
    - `kdj`：`n`/`k`/`d` 整数 1–500；`n` 默认取 window（缺省 9），`k`/`d` 默认 3。
  - `source` 仅对 `ma/ema/boll/momentum/volatility` 生效，取 `close/open/high/low/volume/returns`
    或 `{"recipe":"zscore_cumsum","window":N}`（N 为 1–500 的整数）；固定输入 kind（`rsi/macd/kdj/atr`）
    忽略 `source`，按该 kind 的固定输入计算。
  - `label` 可省略；默认按**生效参数**生成，如 `MACD(12,26,9)`、`BOLL(20,2)`、`KDJ(9,3,3)`、
    `MA20`/`EMA20`/`RSI14`/`ATR14`/`动量9`/`波动率20`；自定义 label 截到 40 字符。
  - `id` 按 kind/生效参数/输入生成并去重；不同窗口或参数不会被去重吞掉（例如 `boll` 的 id 含 window）。
- `annotations` 只画在价格 pane；最多 **40 条**；超出的条目被截断并写 warning。
  - `line`（`mode`：`horizontal`/`vertical`/`segment`，可省略按字段推断；`extend` 仅 `none`/`right`）、
    `box`、`point`（`icon`：`arrowUp/arrowDown/circle/square/none`）；`label` 截到 60 字符，
    `tone`（`accent/warn/success/muted`）、`lineStyle`（`solid/dashed/dotted`）、`width`（1/2）可选。
  - `symbol` 必须是该 run 的 code（单标的可省略；多标的必须显式写，要全标就重复条目）。
  - 时间必须匹配该标的某根 bar 的规范化时间；价格必须落在该 run 的 low/high 范围内（允许
    **1% 价格跨度**容差：`[low - 1%*(high-low), high + 1%*(high-low)]`）。
  - 一条非法只跳过该条并写 quality note，不影响其它标注或指标。
- `series` v1 只支持 `zscore_cumsum` recipe，由 host 从 OHLCV 重算（不接收 agent 手写数据点）：
  `r = close.pct_change()` → `sigma = r.rolling(window, min_periods=window).std()`（样本标准差 `ddof=1`）
  → `z = (r / sigma).fillna(0).cumsum()`。`window` 必填（1–500 整数），最多 **3 条**，每条一个独立副图；
  不支持 CSV/脚本/任意公式。
- **时间表示**（图表内部统一）：日线（每天最多一根 bar 且时间可归一为日期）用 `YYYY-MM-DD` 字符串；
  日内/多根 bar/带时区用 **UTC epoch 秒（number）**，bar、交易、调仓、权重、净值、标注、自定义序列与回撤
  区间共用同一表示。日内 run 里只写日期的标注/交易/调仓会映射到当天第一根 bar；无法匹配的条目跳过并写
  quality note（不会让整张图失败）。客户端在数值时间下打开 time scale 的时间显示。
- **其它上限**（host 侧 payload）：codes 只接受 `^?[A-Za-z0-9][A-Za-z0-9._=-]*`（≤64 字符、不含 `..`，可写
  `^GSPC`/`ES=F` 这类符号），合法 codes ≤32、`ohlcv_*.csv` ≤64、每个 symbol 最多 20,000 根 bar 且
  总计 ≤200,000、5,000 笔交易、500 次调仓、80 个指标键、单个 artifact ≤8 MB、quality note ≤40 条；超出会被
  截断并写 note（`trades.csv` / `rebalance_notes.json` / OHLCV 超限均可见）；交易与调仓先按时间排序，超限时
  保留**最新**的 5,000 行 / 500 条（仍按升序输出），而不是文件里最旧的条目。
- 文件非法（JSON/schema/顶层形状）或条目非法时，坏条目跳过并写入 quality note；指标声明整体不可用时回退 L1，
  图表不会因一个标注错误而空白。历史 run 没有该文件就回退 L1；agent 也可以在回测完成后补写，不需要重跑。
- 图表已内置目标/实际权重、净值/基准、回撤、交易和调仓，不要用 `chart_spec.json` 重复声明这些产物。
- `chart_spec.json` 里的值不需要数字门禁 ref；只有最终回答正文里引用的回测指标才走 `report_figures`。
  ref 规则是 **native-first**（D34）：
  - **summary 指标**（backtest 结果里的 `summary.metrics.*`）：用 run 目录作 ref，如 `rp`、`rp::sharpe`、
    `rp::metrics.final_value`（也支持 `backtest::<run>::sharpe`），或 backtest 结果末尾的
    `[tool_call_id: call-xxxxxxxx]::summary.metrics.<name>` / `call-xxxxxxxx::<name>`。
  - **run 产物值**（`target_positions.csv` 的权重、trades、`risk_xray.json` 的 `var_95` 等）：先用
    `read_run_artifact` 读该 run，再用 artifact ref（`rp/artifacts/target_positions.csv`、
    `rp::target_positions.csv`、`rp::var_95`）；JSON 字段也可用 `read_run_artifact` 结果末尾的 call id 加
    字段名（如 `call-yyyyyyyy::var_95`），表格单元由 artifact ref 佐证。
  - adapter 先按原 ref 做原生校验；只有原生解析失败（issue `reason` 为 `unknown_call_id` /
    `not_in_referenced_call` / `value_mismatch` 等）且改成 backtest call id 严格改善校验结果时才回退改写；
    `rp/artifacts/...` 与 artifact 字段保持原样，不会被折叠成裸 call id。
  - run 目录可用短名、完整路径或 `~`/相对路径；当短名（目录 basename / summary `run_id`）在本会话对应多个
    run 时会失效，此时写完整 run 目录路径（失败提示也会说明）。

## 6. 常见诊断顺序

1. 指标卡：总收益/回撤/Sharpe/基准对比是否异常；
2. 回撤区间表：最深回撤发生在哪一段，点行缩放；看该段的价格、权重、指标；
3. 调仓记录/交易明细：是否有 0 交易、交易过晚、频繁换仓、期末仍持仓；`hold` 模式下看
   `dropped_target_adjustment_count` 与 warning，判断是不是被同向 resize 丢弃；
4. 指标来源：图上画的指标是不是策略真实使用的（`chart_spec.json` 声明 / 源码推断 / 默认参考），
   自定义公式是否被声明为可复算 recipe；
5. 仍不对再读 `signal_engine.py`、`run_card.json`/`run_card.md` 的 `warnings` 与 `state.json`，改代码重跑。
