# dsh-vibe-trading 架构（v1.1）

> 设计事实来源。设计决策见 [`decisions.md`](decisions.md)；开发/测试/发版见 [`development.md`](development.md)；
> 数字核实机制见 [`number-verification.md`](number-verification.md)；数据源见 [`data-sources.md`](data-sources.md)。
>
> 一句话：**DSH 当 agent；Vibe-Trading 的工具/技能/领域规则通过一个常驻 Python worker 提供给 DSH；
> 命令按会话激活；工具与技能目录静态、正文/签名按需；全程不破坏前缀缓存。**

## 1. 目标与边界

- 用 DSH 替换 Vibe-Trading 的 agent（LangGraph loop + providers + CLI/API/frontend 全部不启用）。
- 复用 Vibe-Trading 的**工具、技能与系统提示词的领域纪律**：0.1.18 基线为 82 个 MCP 对外 / 113 个注册表 / 90 份 SKILL.md；本机实装 0.1.19 实测为 **127 个发布工具（118 注册表 + 9 virtual）/ 90 份技能（含插件自带 `vibe-trading-chart`）**。
- 插件是普通宿主插件，装进 profile，**不创建 agent preset**；用命令在**当前会话**激活/取消激活。
- 不启动 Vibe-Trading 的 MCP server，也不启动它的 API server；直接调用它的 Python 工具注册表。
- 版本基线：`PINNED_VERSION = 0.1.19`（`src/lib/config.ts` 单一事实源）。默认安装精确固定到该版本，
  只有显式 `--latest` / `mode=latest` 才跟随最新（结果标记“未验证”）；`_vendor`/pyproject/uv.lock/运行时 venv
  必须与之对齐（`scripts/validate/check_pin.mjs`），升级流程见 skill `vt-version-pin`。

## 2. 总体架构

```
DSH（profile 由使用者决定，本机为 web/desktop）
│
├─ 宿主插件 dsh-vibe-trading（Host 进程，无沙箱；TypeScript 源码 src/ → 构建 dist/）
│   ├─ /vibe-trading 命令（init | status | config）；会话开关在输入框右下角模型菜单
│   ├─ 初始化：预检 → 建 venv/装包 → 写 config.json（失败交给 agent）
│   ├─ Host 工具 vibe_trading_setup（agent 可调用：check/create-venv/install/verify/write-config/repair）
│   ├─ worker 管理：懒启动、保活、崩溃重启、日志
│   └─ 激活时向当前 agent 作用域注册：工具 + 提示词段落（关闭开关时撤销）
│
└─ Python worker（每个 DSH 进程一个，常驻；运行在我们的 venv）
    ├─ build_registry() / SkillsLoader（vibe-trading-ai 内部实现）
    ├─ newline JSON-RPC：ping / capabilities / tools/list / tools/call / skills/list / skills/load / shutdown
    └─ cwd = ~/.vibe-trading/dsh/work；会话 id 随调用透传
```

数据流（一次工具调用）：
`模型 → DSH 工具（例如 vt_call / core 工具）→ 插件 Host → worker tools/call → registry.execute(...) → JSON 字符串 → 原样回给模型`

## 3. 目录结构

**插件仓库（当前目录）**

```
dsh-vibe-trading/
├─ package.json               # 插件包 manifest（dsh.bundle.patch、exports、files）
├─ cordis.patch.yml           # 只插入插件行（不改任何宿主行）
├─ src/index.ts               # 插件入口（TypeScript）：commands / init / worker 管理 / 工具与提示词注册
├─ src/lib/*.ts               # config/preflight/install/setup-tool/worker/gateway/activate/prompt/verify
├─ src/lib/chart/             # 回测图表：run 校验/产物解析/指标推断/chart_spec/http route（见 §3.1）
├─ skills/                    # 插件自带 VT 技能（worker 注入 SkillsLoader）
├─ src/types.ts               # DSH 边界类型
├─ client/                    # 客户端半源码（TSX）：状态芯片 / 门禁面板 / 设置页 / 回测图表
│  ├─ index.tsx               # 客户端入口（构建为 dist/client.js）
│  ├─ constants.ts            # PLUGIN_ID / 投影 key / tab id
│  └─ backtest/               # 回测卡片、右栏图表 tab、payload 校验、指标/标注与样式
│     └─ register.ts          # 回测相关贡献注册（turnTail 卡片、sidebarRightTabs + tab body/title）
├─ dist/                      # tsc + esbuild 产物（package.json main/exports 指向这里）
├─ worker/
│   └─ vibe_trading_worker.py # Python worker（JSON-RPC，直调 registry）
├─ toolsets.json              # 工具分组（core + research/backtest/quant/verify/team/trading-reads/goals/runio）
├─ prompt/
│   ├─ vibe-trading.md        # 移植后的领域提示词（静态段落来源）
│   └─ bridge.md              # DSH 原生工具映射说明
├─ locale/{en,zh}.json        # 插件名/描述（Plugin Manager 展示）
├─ icon.svg
├─ docs/                      # 设计文档（本文件等）
└─ scripts/                   # 本地验证脚本（不进运行路径）
```

**运行期数据（`~/.vibe-trading/`）**

```
~/.vibe-trading/
├─ .env、data-bridge/、券商 *.json        # 原版 VT 共享的密钥/数据桥/连接配置（两边共用）
├─ runs/、sessions.db、memory/、pyenv/    # 原版 VT 自己的运行产物（插件不写）
└─ dsh/                                   # 插件专属数据根
   ├─ config.json            # 初始化产物（安装事实；行为偏好在 profile patch）
   ├─ init-report.json       # 预检/安装诊断（agent 交接用）
   ├─ logs/                  # init / worker 日志
   ├─ venv/                  # Python 虚拟环境
   └─ work/                  # worker cwd + **VT 运行时根**（VIBE_TRADING_HOME）
      ├─ runs/<id>/          # config.json + code/signal_engine.py + artifacts
      ├─ research/           # hypotheses / goals / research_artifacts / strategy store / playbooks
      ├─ cache/              # 行情缓存（VIBE_TRADING_DATA_CACHE_ROOT）
      ├─ results/            # 工具结果 spill
      ├─ panel/              # 因子面板输入输出
      └─ reports/、strategies/、paper-trading/、shadow_*/   # VT 按 runtime root 自动创建
```

`VIBE_TRADING_HOME` 只对 **worker 子进程**生效（`buildWorkerEnv`），不是宿主环境变量：
VT 所有 `get_runtime_root()/xxx` 路径因此落在 `dsh/work` 下，和原版 VT 的 `~/.vibe-trading/xxx`
完全分开。VT 的 `.env`、`data-bridge/`、各券商 json 由 `Path.home()` 解析，**故意继续共用**
（密钥和数据桥没有第二份）。

### 3.1 客户端半与回测图表

客户端半由 `scripts/dev/build-client.mjs`（esbuild）构建为 `dist/client.js`，平台入口是
`exports["./client"]`；源码在 `client/`，只允许 require 平台 seed（`react` / `react/jsx-runtime`）和
`dsh.client.external` 声明的官方共享模块。模型菜单的 Switch 直接复用 `@deepseek-ai/dsh-client-ui-primitives/client`
的 `Switch`（与内置智能体团队同一个组件；`dsh.client.inject` 里同时声明 `@deepseek-ai/dsh-client-ui-primitives`
的加载顺序），轨道/滑块样式与禁用表现由宿主组件负责，插件不再自绘。其余（包括图表库
`lightweight-charts` 及其依赖 `fancy-canvas`）全部打进来。客户端半注册以下贡献
（入口 `client/index.tsx`；回测相关由 `client/backtest/register.ts` 的 `registerBacktest` 注册）：

| 表面 | 注册 | 作用 | 源码 |
|---|---|---|---|
| `conversation.input.left` | 状态芯片 | 读 `vibeTrading` 投影，显示本会话是否启用 | `client/index.tsx` |
| `conversation.input.model.options` | Vibe Trading 摘要行 | 模型菜单根页的一行 `Vibe Trading 开启/关闭 ›`（与内置智能体团队同款 slot）；点击打开 `vibe-trading` 详情 pane；子代理会话不显示 | `client/mode.tsx` |
| `conversation.input.model.pane` | Vibe Trading Switch | key=`vibe-trading`；读同一投影，开/关走 `POST api/vibe-trading.mode`；随时可开启，第一轮后禁用关闭并显示原因；失败 toast，不假装切换 | `client/mode.tsx` |
| `conversation.chat.turnTail` | 门禁面板（order 20） | 数字门禁未通过的轮末三组折叠面板 | `client/index.tsx` |
| `conversation.chat.turnTail` | 回测卡片（order 30） | 本轮回测 run 的卡片入口（单 run `回测结果 · <run>`、metrics、非 ok 状态；多 run 可展开/收起），无 run 时返回 null | `client/backtest/register.ts` |
| `plugins.bundle.config` | 配置表单（bundle 页） | key = bundle 包名（`@monsterlee/dsh-vibe-trading`）；写 profile 行的 volatile 设置 | `client/index.tsx` + `client/constants.ts` |
| `plugins.row.config` | 配置表单（行页） | key = `<包名>#<Loader 行 id>`（`@monsterlee/dsh-vibe-trading#dsh-vibe-trading`）；与 bundle 页同一表单 | 同上 |
| `sidebar.right.pane.tab` + `.title` | 回测图表 tab | 官方右栏资源页：注册 `vibe-trading-backtest` 资源类型与 body/title slot，经 `sidebarRight.openResource` 打开；`better-sidebar` 启用时同样渲染 | `client/backtest/register.ts` |

**回测链路（不写 VT、不改 VT）**：

1. **探测**：`vibeTrading` 投影（stateVersion 7；v6 及更早 checkpoint 作废）折叠 `tool/call` 与其 `tool/result`：
   既识别直接调用 `backtest`（`name === "backtest"`），也识别 `vt_call("backtest", …)`（解析外层
   `arguments` 的 `name` 与内层 `arguments`）；从参数/结果的 `run_dir` 得到 runs 根下的相对 key（保留嵌套
   key，不再截成 basename），从结果 summary 取 codes 与四个指标（容错门禁的 `[tool_call_id: …]` footer
   和非纯 JSON 文本）。每轮最多 6 个、最近 20 轮；`calls` 只保留在飞记录，`turn/end` 时仍 pending 的 ref
   标为 `error`；全部是持久化日志的函数，刷新/切会话可复现。
2. **卡片**：`turnTail` 在回答下方渲染回测卡片。单 run 头部为 `回测结果 · <run key>`（悬停 title 为
   `run · title`，codes 在 title 里），第二行 `收益/回撤/Sharpe`（缺失显示 `—`），仅状态非 `ok` 才显示
   状态徽标，右侧 `查看图表`；同轮多 run 显示 `回测结果（N）`（任一非 ok 附 `部分未完成`），默认展开
   前 4 行，`全部 N 个`/`收起` 只控制行数，点击头部整体收起/展开（收起时行真正隐藏），行内同样有
   metrics/状态/`查看图表`。点击调用
   `ctx.get('sidebarRight').openResource('dsh-resource://vibe-trading-backtest/run/<key>', { params: { run: key } })`；
   没有该服务时提示 `当前宿主未提供右侧栏，无法打开图表`，`openResource` 抛错时提示
   `打开图表失败：<原因>`，成功打开后清空提示。
3. **数据**：Host 侧 `src/lib/chart/` 直接读 run 目录的文档化产物（`run_card.json`、`config.json`、
   `artifacts/ohlcv_*.csv`、`equity.csv`、`metrics.csv`、`trades.csv`、`positions.csv`、
   `target_positions.csv`、`rebalance_notes.json`、`risk_xray.json`、`code/signal_engine.py`），
   归一化成 schema 1 的 JSON，经 `ctx.connection.fetch.register({ path: '/api/vibe-trading.backtest' })`
   提供给浏览器（客户端用文档相对 URL `api/vibe-trading.backtest?run=…`，Web/Desktop 两种 carrier 共用）。
   runs 根固定为与 worker 同源的 `resolveRuntimeHome(cfg)/runs`（`config.json` 的 `workDir` /
   `worker.runtimeHome` 参与解析）；`worker.allowedRunRoots` 只是 worker 的允许读取根，**不作为图表根**——
   把它改成替换默认 runs 根的高级用法不会出卡片（run_dir 不在图表根内）且图表路由 404，默认或只追加额外根不受影响；
   `apply` 检测到该配置会在 `plugin.log` 写一行 warning（行为不变）。run key 逐段校验（禁止绝对路径/`..`/控制字符/Windows 非法字符等）、解析后
   对 run 目录与读取的每个 artifact 做 realpath 包含检查（防 symlink/junction 逃逸），不接受客户端路径；
   `codes` 只接受安全 symbol 标识（`^?[A-Za-z0-9][A-Za-z0-9._=-]*`、≤64 字符、不含 `..`；合法 codes ≤32 个），
   `ohlcv_*.csv` 只从 `artifacts/` 目录匹配且最多 64 个。
   解析失败返回 `{ ok:false, error }` 并由 tab 原样展示原因；同 key 按文件 mtime 签名做 **8 项 LRU 缓存**。
4. **tab**：右栏 tab 类型 `id=vibe-trading-backtest`（body/title slot key
   `@monsterlee/dsh-vibe-trading/backtest`），从 `useTabInfo()` 的 resource 地址或 `params.run` 取 run key，
   挂载时 fetch（超时/可重试）、卸载时 abort；同一资源地址复用已有 tab，刷新后按 key 重新取数。tab 标题为
   `回测 · <run key 末两段>`（≤2 段时即全 key，完整 key 放 title）；body 标题取 `run.title`（codes 用
   ` · ` 连接，无 codes 时取 run key 末段），副标题 `start → end · interval · source`。**不维护 run 列表/
   历史浏览**，只能从对话里的卡片进入。

**图表内容**：lightweight-charts v5（Apache-2.0，打进 client bundle）绘制 5 个基础联动 pane：
K 线（买卖点 marker + MA/EMA/BOLL 叠加 + `chart_spec.json` 的 line/box/point 标注）、副图
（成交量或策略指标）、目标/实际权重、净值 vs 基准、回撤曲线；若声明了可复算 `series`，每条再加一个
独立副图。上方指标卡（总收益/年化/最大回撤/Sharpe/胜率/交易数/基准/超额）、质量徽章与警告、
回撤区间表、交易明细表、调仓记录、指标来源（含输入/源码行证据）和按标的/离场原因的结构化分解。
区间（1M/3M/6M/1Y/ALL）与回撤聚焦只改可视范围、不重建整图；副图下拉按指标 id 选择（同 kind 多指标
分别列出）；图表/面板的错误态有 `role=alert` 与 `重试`，loading 为 `role=status`。**时间**：日线 run 用
`YYYY-MM-DD` 字符串，日内/带时区 run 用 UTC epoch 秒（number，time scale 打开时间显示）；bar、交易、
调仓、权重、净值、标注与自定义序列共用同一表示。**上限**：合法 codes ≤32、`ohlcv_*.csv` ≤64、每 symbol
20,000 根 bar 且总计 200,000、5,000 笔交易、500 次调仓、80 个指标键、单个 artifact ≤8 MB、quality note
≤40 条（交易/调仓超限时排序后保留最新的 5,000 笔 / 500 次）；`chart_spec.json` ≤128 KB（指标 8 / 标注 40 / series 3）。run key 限 ≤240 字符、≤6 段（详见
`src/lib/chart/run-key.ts`）。

**诊断视图**：回撤区间按 upstream tearsheet 的 running-peak 语义计算（峰值/谷底/恢复、深度、
peak→trough 与 trough→recovery 日历天数），按深度排序取前 6；这些区间作为半透明竖带画在价格、
净值、回撤三个 pane 上（lightweight-charts 自定义 primitive，媒体坐标，随缩放/主题重绘）。
点击区间行（或键盘 Enter/Space）把图表缩放到该段（选中区域加深，details 内的 `重置缩放` 按钮恢复）；
调仓记录展示最近 20 次的买入/卖出/主要权重变化；交易明细标题显示 `交易明细（最近 60 / 共 N）`，缺失
收益显示 `—`；指标来源表列出每个指标的 kind/source/行号证据，识别到但只有库默认参数的指标
（RSI/MACD/KDJ/BOLL/ATR）标为“参考”。

**指标与声明**：VT 不导出指标序列，`src/lib/chart/spec.ts` 从 `code/signal_engine.py` 识别
pandas 惯用法（`rolling(N).mean()/std()`、`x / x.shift(N)`、`pct_change`、`ewm(span=N)`、常见常量/
dict/`self.*` 参数、跨行调用）与 RSI/MACD/KDJ/BOLL/ATR 标识符；每个指标带 line/expression 证据，
未识别时退回 MA5/MA20 并标注"默认参考线"。**只读文本、不影响回测**。

`src/lib/chart/declaration.ts` 读取 run 根目录的可选 `chart_spec.json`（agent 通过 VT `write_file`
写入；≤128 KB）：`indicators` 出现时替代 L1（空数组 = 明确不画），最多 8 条，`source` 支持基础序列与
`zscore_cumsum` recipe，`params` 按 kind 白名单/范围/整数校验（`boll.width` (0, 10]；`macd` 1–500 整数；
`kdj` 1–500 整数；固定输入 kind 忽略 `source`），非法条目整条跳过并写 warning；`annotations.ts` 校验
line/box/point 的 symbol/time/price 并归一化（时间须匹配 bar，价格允许 low/high 区间 1% 跨度容差），
最多 40 条；`series.ts` 只接受白名单 recipe，由 host 从 OHLCV 重算点（不接收手写数据），最多 3 条。
超限截断与非法条目都会进入 quality note；文件整体不可用时回退 L1；`CHART_INDICATORS` 源码字面量作为
兼容路径保留。日内 run 里无法匹配 bar 的标注/交易/调仓会被跳过并记 note。图表已内置的权重/净值/回撤/
交易/调仓不再通过 sidecar 重复声明。详细参数/上限见 [`backtest-workflow.md`](backtest-workflow.md) §5.1。


## 4. 命令与生命周期

```
/vibe-trading init      # 初始化（幂等）：预检 → 建 venv/装包 → 校验 → 写 config.json；失败交给 agent
/vibe-trading status    # 环境/worker/已加载状态/版本
/vibe-trading config    # profile 设置（get / set）
```

- **开关入口（唯一的状态变更入口）**：点击输入框右下角的模型名称（如 `DeepSeek V4.1 Flash group`）打开模型菜单，
  在「智能体团队协作」下方点 `Vibe Trading 关闭/开启 ›`，打开 `conversation.input.model.options` →
  `conversation.input.model.pane` 详情面板里的 Switch。开关调用 host 的 `enableSession` / `disableSession`，
  只 POST `/api/vibe-trading.mode`
  （`connection.fetch` 精确路由，与回测图表同一条认证/载体通道，`{sessionId, enabled}`），不新增 remote namespace，
  也不写 command 记录。请求在途时 Switch 保持禁用并在轨道内显示 spinner，说明文字改为正在开启/关闭，
  成功返回并等到投影更新后才翻转；不会乐观切换。
- **模式状态**：每个会话的日志里有 `plugin:dsh-vibe-trading/mode { v:1, enabled }`（ignorable 插件记录，沿用
  `gate-record.ts` 的 `appendPluginRecord` 桥；不进模型上下文，随 resume/fork 携带）。开、关各追加一条，只在最后
  模式记录与目标不同时写，最后一条生效；`vibeTrading` 投影（stateVersion 7，视图带 `requested` + `started`）与
  自动恢复优先读它。没有**任何**模式记录的旧会话才回退读 `/vibe-trading on|off` 的 `command/run` 历史
  （last-wins；首轮后被拒绝的 off 仍忽略）。
- **命令 on/off 暂时停用**：DSH 对每条被解析的命令都会写可见的 `command/run` + `command/done`，后一次用开关
  改状态也不会改写旧文案，用户容易把“已关闭”的旧命令结果误当成当前状态。现在 `/vibe-trading on|off` 只返回
  “请用模型菜单开关”的 error 提示、不改变模式（也不写模式记录）；`/vibe-trading status|init|config` 保留。
  旧会话的命令记录仅为兼容恢复读取。测试驱动插件用 `setSessionModeForDriver` 调同一个 host switch 操作，
  不写命令记录。
- **行为与原来一致**：开启随时可用（包括对话中途；从下一步生效，工具/提示词变化会带来一次缓存 miss，且 DSH 会把
  新增的提示词段记为 `system/message`）；关闭仍只允许在会话第一轮前。开始对话后菜单开关保持开启并禁用，host 同样
拒绝通过路由关闭。chip、菜单行、面板与自动恢复始终读同一份状态。
- 命令结果只显示在 UI，不进模型历史；长任务不在 handler 里做（安装放后台 + `init-report.json`）。
- 激活是**每会话**的（`agent.ctx` 作用域），互不影响；未激活的会话看不到任何 VT 内容。
- 激活时若会话已在对话中：工具定义块变化一次（一次缓存 miss），之后恒定。建议会话开始就激活。

## 5. 初始化

### 5.1 预检（只读、秒级）

| 项 | 判定 |
|---|---|
| 平台/架构 | 支持 win32/darwin/linux |
| 磁盘 | `~/.vibe-trading` 所在盘 ≥1GB |
| Python | `python`/`python3`/`py -0p`/常见目录/conda；≥3.11（推荐 3.12），`import venv` 可用 |
| uv | `uv --version` 可执行（能力安装阶段验证） |
| DSH 自带 Python | 扫 `~/.dsh/dsh-runtimes/*/dependencies/python/python.exe`（**最后备选**） |
| 目录可写 | 可创建 `~/.vibe-trading/dsh/` |
| 已有 config | 有效则直接就绪（并校验版本） |
| `.env` | 只记录 key 名，不读值 |

### 5.2 安装（按优先级，失败自动降级）

1. 系统 Python：`<python> -m venv ~/.vibe-trading/dsh/venv` → `pip install`
2. uv：`uv python find` / 复用 dsh-bundled Python → `<python> -m venv`；安装用 `uv pip install`（失败降级 pip）
3. DSH 自带 Python：`<dsh python> -m venv` → `pip install`
4. 都失败 → 写 `init-report.json`，命令返回诊断，并 `agent.followup` 交给当前会话的 agent；
   agent 用 Host 工具 `vibe_trading_setup` 逐项修复后重跑 init。

包版本：插件内置 **`PINNED_VERSION = 0.1.19`**（`src/lib/config.ts`，单一事实源）与 `DEFAULT_VERIFIED_VERSIONS`。
- 安装 spec：默认 `vibe-trading-ai==0.1.19`；显式 `mode=latest`（`/vibe-trading init --latest` 或
  `vibe_trading_setup(action=install, mode=latest)`）才用 `>=minimumVersion`。
- `DEFAULT_MINIMUM_VERSION` 与 pin 对齐：每次从菜单开关激活都校验 floor；低于 floor → 拒绝激活并提示 init。
- 安装/激活返回 `{verified, pinnedVersion, verifiedVersions}`；`config.package` 记录 `mode/pinnedVersion/verified`，
  `status` 显示「策略 + 已验证/未验证」，未验证只告警不阻断。
- 工具面自检：激活时把 worker 实时 `tools/list` 与 `toolsets.json` 快照比对（`src/lib/surface.ts`），
  缺失目录工具 → 激活/`status` 报"工具面漂移"。
- 本地一致性：`scripts/validate/check_pin.mjs`（无子进程）校验 `PINNED_VERSION` ↔ `pyproject.toml`/`uv.lock` ↔
  `_vendor/Vibe-Trading` tag ↔ 运行时 venv；升级流程见 skill `vt-version-pin`。

### 5.3 config.json（安装事实）与 profile 行配置（行为偏好）

`~/.vibe-trading/dsh/config.json` 只存**安装事实**（解释器、venv、工作目录、包版本策略）；
行为偏好（`verification` / `worker` / `skills`）属于 **DSH profile**，存在该 profile 的
`cordis.patch.yml` 里本插件行（`dsh-vibe-trading`）的 `config:` 下，默认值编译在
`src/lib/settings.ts` 的 `SETTING_DEFAULTS`（同时是 Loader `Config` schema 的 default）。

```jsonc
// ~/.vibe-trading/dsh/config.json —— 安装事实
{
  "schemaVersion": 1, "pluginVersion": "0.1.0",
  "createdAt": "...", "updatedAt": "...",
  "package": {
    "name": "vibe-trading-ai",
    "mode": "pinned",                 // pinned = 精确 pin；latest = 跟随最新（标未验证）
    "pinnedVersion": "0.1.19",        // 插件验证过的版本（PINNED_VERSION）
    "verifiedVersions": ["0.1.19"],
    "minimumVersion": "0.1.19",
    "installedVersion": "0.1.19",
    "verified": true,
    "spec": "vibe-trading-ai==0.1.19"
  },
  "python": { "kind": "system|uv|dsh-bundled", "exe": "...", "version": "3.12.14" },
  "uv": { "exe": "...", "version": "0.12.20" },
  "venv": { "dir": "...", "python": "...", "worker": ".../worker/vibe_trading_worker.py" },
  "vibeHome": "<解析后的 ~/.vibe-trading>",
  "workDir": "<dsh/work>",
  "env": { "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8", "VIBE_TRADING_HOME": "<vibeHome>" },
  "detectedKeys": ["DEEPSEEK_API_KEY", "..."],
  "checks": { "workerHandshake": { "ok": true, "toolCount": 127, "at": "..." } }
}
```

```yaml
# ~/.dsh/profiles/<profile>/cordis.patch.yml —— 该 profile 的行为偏好（插件页「配置」或
# /vibe-trading config set 写入；全部字段 volatile，保存后由 Loader 原地提交，不重挂插件）
- id: dsh-vibe-trading
  name: '@monsterlee/dsh-vibe-trading'
  config:
    verification:
      enabled: true
      identityGate: true
      figuresGate: true
      maxRevisions: 2
      onFailure: panel
      ignoreRules: { urls: true, paths: true, code: true, versions: true, dates: true, sections: true, ids: true, extra: [] }
    skills: { mode: short, loadLimitChars: 10000 }
    worker: { idleMinutes: 30, defaultTimeoutMs: 120000, longTimeoutMs: 1860000 }
```

旧 `config.json` 里的 `worker/toolsets/skills/verification/mcp` 段已不再被读取（`toolsets`/`mcp`/
`concurrency`/`reportSuppressed` 从未有消费方，已删除）；`effectiveConfig` 不再补这些默认段。

`config.package.verified` 只是上一次安装的记录，验证结论始终以插件内置 `DEFAULT_VERIFIED_VERSIONS`
与实时版本探测为准；`init` 快路径不改写安装事实，`status` 和每次激活用实时探测计算展示。

## 6. Worker

- **进程模型**：每个 DSH 进程一个，首次从模型菜单开关开启时懒启动；空闲 30 分钟退出（可配）。
- **启动**：`<venv python> <worker.py> --cwd <work>`，env 见上；目标启动 4s 左右（避开 langchain import）。
- **协议**：newline JSON-RPC，stdout 只有 JSON 行，日志走 stderr（重定向到 `logs/worker.log`）。

| method | 参数 | 返回 |
|---|---|---|
| `ping` | — | `{ok, version, toolCount}` |
| `capabilities` | — | `{ok, key_gated: {<tool>: {available, error?}}}`：凭据门禁的可用性，激活时据此决定哪些工具进目录 |
| `tools/list` | — | `[{name, description, inputSchema, readonly, repeatable}]` |
| `tools/call` | `{name, arguments, session_id?}` | `{ok, result}`（result 为 VT 的 JSON 字符串） |
| `skills/list` | — | `[{name, description, category}]` |
| `skills/load` | `{name, section?, offset?}` | `{ok, result}`（骨架/分节/翻页同 VT） |
| `shutdown` | — | 退出 |

- **并发**：线程池（默认 4）；`backtest` 等长任务不阻塞其它会话。
- **超时**：插件侧按工具配置；`backtest` 用 `longTimeoutMs`（1860s）。
- **取消**：DSH `exec.signal` 中止 → 插件停止等待并回错误；**不向 worker 发 cancel**（VT 工具本身不可硬取消，worker 里的调用继续跑完）。
- **崩溃**：当前请求回明确错误；插件自动重启一次并重试；连续失败 → `status` 显示、提示 `/vibe-trading init`。
- **截断**：worker 先截断正文并写入 `work/results/<uuid>.json`，返回 `[TRUNCATED … FULL RESULT SAVED: <path>]` 与 `full_path`；插件原样透传、不再二次截断。模型用 `vt_call("read_file", {path})` 读全文。

## 7. 工具

### 7.1 静态注册（激活时，之后不变）

| 工具 | 说明 |
|---|---|
| `search_symbol` | 标的解析（完整 schema） |
| `get_market_data` | 行情（完整 schema） |
| `read_document` | PDF/Office/OCR（DSH 无替代） |
| `backtest` | 回测入口（schema 仅 run_dir） |
| `financial_rigor` | 数字核实/精确计算（AST `calc`、多源交叉校验、市值/估值复核）；**registry-only，MCP 面没有** |
| `vt_load_tools` | `{toolset?, names?, detail?}` → 返回签名/schema 文本 |
| `vt_call` | `{name, arguments}` → 网关调用 |
| `vt_list_skills` | `{category?, query?}` → 完整技能描述 |
| `vt_load_skill` | `{name, section?, offset?}` → 技能正文 |

工具名保留 VT 原名（无前缀）；注册时做重名检查。

### 7.2 提示词里的工具目录

- VT 式全量目录：每个**广告工具**一行 `- name: 80 字提示`（≈2k tok，静态、缓存友好）。
  广告集合 = `staticCore` + 所有 group 成员（当前 5 + 65 = **70 行**，含 9 个 virtual 工具 + runio 2 个）。
- 分组（`toolsets.json` v4）：research 26 / backtest 9 / quant 11 / verify 1（`report_audit`）/
  team 5 / trading-reads 8 / goals 5 / runio 3 / research-workflow 15（core 不进组）。
- **virtualTools（9 个）**：`analyze_options`、`analyze_options_payoff`、`pattern_recognition`、
  `get_macro_series`、`get_cn_macro_series`、`get_fund_nav`、`get_cn_announcements`、
  `search_broker_reports`、`iwencai_search` —— 它们不在 Python 注册表里，实现位于
  `mcp_server.py` 的包装函数；由 worker 复刻（调用同样的底层模块），对插件表现为普通工具。
- **dropped（7 个 swarm 工具）**：`run_swarm`、`list_swarm_presets`、`get_swarm_status`、
  `get_run_result`、`list_runs`、`retry_run`、`reap_stale_runs` —— 由 DSH subagent 取代 swarm。
- 注册表里其余工具（0.1.19 为 118 registry / worker 面 88 advertised + 本地 `report_figures` = 89 上限 /
  未暴露 39 = hidden 25 + DSH 替代 9 + 网关替代 1 + dropped 4；其中 9 个为 virtual）
  （`edit_file`、`remember`、`session_search`、`save_skill`、`portfolio_risk_xray`、`etoro_*`、`trading_place_order` 等）不广告、不可经 `vt_call` 调用；
  需要时在 `toolsets.json` 里加进某个 group 即可。逐工具的现状与理由见 [`tool-surface.md`](tool-surface.md)（由 `pnpm docs:tools` 生成）。
- **凭据门禁**：`get_macro_series`（FRED）、`iwencai_search`（问财）、`get_fund_nav` / `get_cn_macro_series` /
  `get_cn_announcements` / `search_broker_reports`（Gildata）只在 worker 的 `capabilities` 报告 `available=true` 时进入目录；
  缺凭据时整条工具（目录行、组计数、`vt_load_tools`）一起消失，而不是留一个只会回 “not configured” 的入口。
- 使用规则：不确定参数时先 `vt_load_tools`；`vt_call` 参数错误会把 worker 的 `error.data`（含可用工具/签名提示）回给模型，不自动附完整 schema。

### 7.3 `vt_load_tools`

- `detail: "compact"`（默认）：每工具一段 TS 风格签名（含 required/enum/default）+ 一句话描述；
- 参数 >8 个或 schema >1.5k 字符 → 自动返回完整 JSON Schema；
- 返回文本只追加历史，不改工具定义。

### 7.4 `vt_call`

- 校验工具存在且已加载（core 或 load 过）；未加载 → 提示先加载；
- 宽松参数转换（JSON 字符串 → list/dict）；
- 结果原样返回（VT JSON 信封）；截断规则见 §6。

### 7.5 数字核实门禁（配置开关，默认开启）

VT 最鲜明的 agent 特色：每个数字必须可追溯到本 session 的工具证据，
`derived` 数字要给出可求值公式且公式结果必须与写的数字一致（详见 `number-verification.md`）。
我们**移植而不是重写**，因为它全是纯 Python 且与 Vibe-Trading 同 venv：

| 环节 | 接入点 | worker 方法 | 行为 |
|---|---|---|---|
| 证据入库 | 工具 execute 内（**在 10k 截断之前**） | `grounding/ingest` | 未截断结果进本轮证据账本 |
| identity 门禁 | 工具包装层 `beforeCall` | `grounding/authorize` | 未锁定标的的 symbol 调用返回结构化拒绝 |
| 回答校验 | `agent/turn-stopping` | `grounding/validate` | 附加 `report_figures` 存储的声明、逐 role 校验、derived 公式求值、比对最终回答与已校验草稿 |
| 纠正 | `agent.steer` | — | 下一轮 steer 逐条失败清单，最多 `maxRevisions`（默认 2）次；"纠正期间工具只用已有证据"尚未实现 |
| 兜底 | `grounding/validate` + 轮末面板 | — | DSH 无法改写已提交的回答，兜底 = 把明细写成 ignorable 记录、由 `turnTail` 面板挂在回答下方并关轮（`onFailure: panel` 默认，不再多跑一轮）；`disclose` 额外 steer 一句"部分数字未核实"，`silent` 两者都不做 |
| 展示 | `conversation.chat.turnTail` + 会话投影 | — | 每轮末尾三组折叠面板（未核实/已通过/自动豁免）；明细写入 ignorable 的 `plugin:dsh-vibe-trading/gate` 记录（模型不可见），桥不可用或旧日志回退解析披露文本；正文不改、前缀缓存不动 |

配置（`config.json`）：

```jsonc
"verification": {
  "enabled": true,         // 总开关（D18 默认开）；关闭时只记录不校验
  "identityGate": true,    // enabled 时生效
  "figuresGate": true,
    "ignoreRules": { "urls": true, "paths": true, "code": true, "versions": true, "dates": true, "sections": true, "ids": true, "extra": [] },
  "maxRevisions": 2,
  "onFailure": "panel"       // panel（默认，只出面板）| disclose（再 steer 一句）| silent（都不做）
}
```

关闭时：`report_figures` 只登记声明，不做机械校验；打开时工具会先校验草稿，`turn-stopping` 再复核最终回答。
adapter 按上游 provenance 规则要求写出草稿提到 symbol 的全部 observed 行情来源/币种；D36 的收窄
因 fail-open 已由 D37 撤回。反馈仍会列出缺失来源的名称/别名并把整段 provenance 问题排在 figure
问题前。`financial_rigor`/`quantlib_call` 的纯计算结果不写入证据账本，只作草稿算术；任何计算值必须
declared `derived` 且操作数为 observed，跨标的/跨币种只能分项展示 observed 分量并定性（D37）。
D38 补全 suppression：inline code 的 `figure_undeclared`/数值 claim 仍会校验（fenced code 保留豁免），
点号日期必须有日才按日期豁免（`YYYY.MM` 不再吞掉小数价格）。D39 进一步覆盖整行 inline code 的
`unsourced_symbol_figures`，并加强 fenced/correction 测试。上游 `count` 角色及其他纯计算工具尚未
纳入强制范围。D42 在 adapter 增加只读拒绝诊断与按根因簇累计的重试守卫（不改 `valid`/issue/
suppression）：反馈补充非价格指标带币种词、币种标记派生被非价格锚点过滤、跨标的/跨币种目标价、
观察值归属其他 symbol、`get_market_data` 行级路径等具体原因；同簇第 2 次要求按指定动作修复，
第 3 次要求删除或改定性，避免换 ref/重取数据空转。校验语义仍由上游 0.1.19 决定，P1 未启用。

## 8. 技能
- **目录**：激活时由 `skills/list` 生成静态提示词段落（按类别分组；`skills.mode: "short"` 默认每条首句 ≤100 字符，≈1.8k tok；`full` 5k；`none` 不注入）。
- **查询**：`vt_list_skills({category?, query?})` 返回完整 name+description（≈300–800 tok，按需）。
- **正文**：`vt_load_skill({name, section?, offset?})`，复用 VT 骨架/分节/翻页；单次上限 10k 字符。
- **用户技能**：`~/.vibe-trading/skills/user` 自动包含。
- **不挂 DSH 原生 skill provider**（避免全局目录污染与正文无分页问题）。

## 9. 提示词

- 来源：`src/agent/context.py:23-278` 的 `_SYSTEM_PROMPT` + `agent/SKILL.md`。
- 静态段落（激活时注册）：
  1. identity + 6 条 Output Principles（逐字节保留）；
  2. Task Routing（回测/研究/期权/文档/交易日志/影子账户/swarm 门槛）；
  3. Guidelines（先 identity 后行情、figures 协议、符号 grounding、run_dir 约定）；
  4. 工具目录（≤89 行，缺凭据时更少）+ 使用规则；
  5. 技能目录（按 `skills.mode`）；
  6. **桥接说明**：`read_file/write_file/read_url/web_search/analyze_image` → DSH `read/write/web_fetch/web_search/read_image`；MCP 门面名（`pattern_recognition` → `pattern`、`analyze_options` → `options_pricing`、`analyze_options_payoff` → `options_payoff`）如何对应到 registry 名。
- 易变内容（时间、run 目录、计数）不写入静态段落（避免破坏缓存）。

## 10. 文件与沙箱

- 回测 run 目录固定 `~/.vibe-trading/dsh/work/runs/<id>`。
- **插件不修改宿主 `sandbox-policy`**。原因见 [`postmortems/install-hang.md`](postmortems/install-hang.md)：
  覆盖宿主核心行会整体替换其 config 并在激活期重载基础服务，曾导致安装永久挂起。
- 因此运行目录 I/O 分两路：
  - 工作区内的普通文件：DSH 原生 `read` / `write`；
  - run 目录内的文件（`config.json`、`code/signal_engine.py`、自定义数据）：
    通过 `vt_call` 调 Vibe-Trading 的 `read_file` / `write_file`（`runio` 工具组，按需加载）。
    它们跑在 Python worker 进程里，不受 DSH 文件沙箱限制。
- VT 侧 `VIBE_TRADING_ALLOWED_RUN_ROOTS` 指向 `work`（默认已含 `$CWD/runs`）。
- `VIBE_TRADING_HOME` 由 `buildWorkerEnv` 固定为 `<vibeHome>/dsh/work`（`runtimeHomeDir`），
  **不是** `resolveVibeHome()`：后者决定插件自己的 config.json / logs / venv，以及 `.env` 的读取位置。
  两者混用会让插件目录套娃、密钥读不到。`#checkRuntimeRoots` 在 spawn 时校验
  `<runtimeHome>/runs` 仍在允许根内，防止以后改布局时漏改。
- 该设计让插件补丁退化成**纯插入**，`check_manifest.mjs` 会拒绝任何宿主行覆盖。

## 11. 缓存与 token 预算

| 内容 | 大小 | 变化时机 |
|---|---|---|
| 工具定义块（5 core + 4 网关工具） | ~1.8k tok | 仅激活/取消时 |
| 提示词（原则+路由+guidelines+目录+技能目录+bridge） | ~10.9k tok（short 模式，43,701 字符） | 激活后恒定 |
| `vt_load_tools` / `vt_load_skill` / `vt_call` 结果 | 按需 | 追加，不破坏前缀缓存 |

对比 VT 自己：14.6k/请求（deferred）/48.4k（eager）；我们稳态 ≈12.5k 且缓存全程命中。
超出 12k 红线约 0.5k，可通过 `skills.mode`（`none` 省 2.2k）或后续精简 Task Routing 压缩。

### 11.1 性能基线（2026-11 实测，Windows 11 / Python 3.12.14 / vibe-trading-ai 0.1.19）

| 项 | 值 |
|---|---|
| worker 启动（spawn→ready） | 3.7–4.0s（init 后首次冷启动约 17s；lean registry 4.5s，plain 6.6s） |
| worker 内存 | lean ≈198 MB / plain ≈241 MB |
| `tools/list` | ≈0.11s |
| 工具 schema 总量 | 127 工具 ≈111k 字符（≈28k tok）；注册表 118 个 ≈157k 字符（≈39k tok） |
| 技能 | 90 份（含插件自带 `vibe-trading-chart`）；目录 107 行 ≈20k 字符（≈5k tok）；正文总量 ≈933k 字符 |
| 提示词 | `prompt/vibe-trading.md` ≈27k 字符（≈6.8k tok）；激活后 prompt section ≈49.3k 字符（≈12.3k tok） |
| 激活后稳态 | ≈12.5k tok/请求（工具定义 ≈1.8k + 提示词 ≈10.9k） |

## 源码结构（TypeScript）

```
src/
├─ index.ts              # 插件入口：apply(ctx)、/vibe-trading 命令、答案门禁接线
├─ types.ts              # DSH 边界类型（ToolDefinition / PluginContext / CommandInvocation …）
├─ lib/
│  ├─ config.ts          # 路径解析、config.json 读写与校验（安装事实）
│  ├─ settings.ts        # profile 行配置：volatile Config schema + 读写 + settingPatch
│  ├─ exec.ts            # 不会抛异常的子进程封装
│  ├─ preflight.ts       # 只读预检（平台/磁盘/可写性/python/uv/venv/dotenv）
│  ├─ install.ts         # venv 创建、包安装、verify、报告
│  ├─ setup-tool.ts      # Host 工具 vibe_trading_setup
│  ├─ worker.ts          # Python worker 进程 + JSON-RPC 客户端 + full_path 透传
│  ├─ gateway.ts         # vt_load_tools / vt_call / vt_list_skills / vt_load_skill
│  ├─ activate.ts        # 每会话注册/撤销（agent.ctx 作用域）
│  ├─ activation-intent.ts # 自动恢复：从会话日志读取模式记录（旧会话回退 command/run 意图）
│  ├─ session-mode.ts    # 模式记录 plugin:dsh-vibe-trading/mode：解析/最后一条生效/旧命令兼容/追加
│  ├─ mode-route.ts      # 模型菜单开关 host 入口：POST /api/vibe-trading.mode + 参数/会话校验
│  ├─ prompt.ts          # 提示词组装（纯函数）
│  ├─ figures-tool.ts    # report_figures：声明 + draft 提前校验（DSH 适配）
│  ├─ verify.ts          # 数字核实门禁（identity / figures / 修正 / 兜底）
│  ├─ vibe-state.ts      # 会话投影 vibeTrading（模式状态/started + 回测卡片数据，stateVersion 7）
│  ├─ gate-record.ts     # 通用 ignorable 插件记录桥（dsh-session-store → dsh-session）；gate/mode 共用
│  ├─ surface.ts         # 激活时比对实时工具面与 toolsets.json 快照
│  ├─ tool-output.ts     # 工具结果文本格式化/截断提示
│  └─ chart/             # 回测图表 host 侧：run key/产物解析/时间归一化/指标推断/chart_spec/route
└─ types 内联在各模块

client/                  # 客户端半源码（TSX）；esbuild 打包为 dist/client.js
├─ index.tsx             # 入口：状态芯片 / turnTail 门禁面板 / 双 config seat 表单 / 回测图表
├─ mode.tsx              # 模型菜单：摘要行 + 详情 Switch（conversation.input.model.options / .pane）
├─ constants.ts          # PLUGIN_ID / CONFIG_ENTRY_ID / 投影 key / mode 路由 / tab id
├─ host.d.ts             # 宿主客户端边界类型
└─ backtest/             # 回测卡片、右栏 tab、payload 校验、图表/标注/回撤带/样式

dist/                    # 构建产物（git-ignored）：tsc 的 dist/index.js + dist/lib/**，
                         # 以及 esbuild 的 dist/client.js + .map（package.json main/exports 指向这里）
tests/*.test.mjs         # node:test，import dist/；fixtures/chart-* 为图表回归夹具
```

类型检查用最新稳定版 **TypeScript 7.0.2**：宿主半 `tsconfig.json` 开 `strict` + `noImplicitAny`（0 error）；
客户端半 `tsconfig.client.json` 开 `strict`、`noImplicitAny: false`（React/宿主边界使用 `any`），同样要求 0 error。
构建与校验：`pnpm typecheck` → `pnpm build` → `node tests/run-all.mjs` → `node scripts/validate/check_manifest.mjs`
→ `pnpm check:worker` / `pnpm check:grounding`（经 `scripts/validate/py.mjs` 选 Python；`check:worker` 需外网）。

## 12. 失败模式与降级

| 场景 | 行为 |
|---|---|
| 未初始化就在模型菜单开启 | 开关操作报错（toast）+ 提示 `/vibe-trading init` |
| 预检失败 | 写报告 → `agent.followup` 交当前会话 agent（经 Host 工具修复） |
| worker 启动失败 | 开关操作返回错误 + 日志路径；不注册任何工具 |
| worker 崩溃 | 当前调用错误 + 自动重启一次；失败则提示 init/status |
| 工具参数错误 | VT 错误信封 + `error.data` 提示 |
| 结果过大 | 头部 + `full_path` + 提示用 `vt_call("read_file")` 读全文 |
| 工具不存在（版本差异） | 明确报错并提示版本/升级 |

## 13. 边界与已知限制

- **关闭开关只在会话开始对话前可用**：已产生工具调用的会话不允许撤销（历史里的调用会变成 `unknown tool`，且作废前缀缓存）。
- **热重载/升级会 dispose 活跃会话的会话级工具**：尽量在 turn 之间更新；进行中的 turn 可能被打断。
- **DSH 不能改写已提交的 assistant 消息**：门禁不通过时只能纠正/披露，不能遮蔽正文（展示层见 [`number-verification.md`](number-verification.md)）。
- **第三方命令显示面受限**（DSH ≤ 0.3.0-rc.2）：`/vibe-trading` 在 `/` 菜单没有图标、标题/描述不随语言切换，且只在裸 token 时执行。
- **宿主版本适配**（2026-12-14 核对 0.3.0-rc.2，详见 [`decisions.md`](decisions.md) D35）：`appendPluginRecord` 已从
  `@deepseek-ai/dsh-session` 迁到 `@deepseek-ai/dsh-session-store`（0.2.3-alpha 系列迁移，0.3.0-rc.2 的旧包不再导出）；
  插件页配置 seat 改为 bundle 页按 bundle 包名、行页按 `<包名>#<行 id>` 取 key。0.2.2-rc.5 起的契约仍成立：
  `isConcurrencySafe` 必须是谓词；`user/message` 里宿主注入的 `runtime-context`/`time-context` 不能当作用户输入；
  `agent/turn-stopping` 是 serial 事件；被拒绝的 `off` 不算关闭意图（D23）。
- **宿主版本下限**：`package.json` 的 `engines.dsh = ">=0.3.0-rc.2"` 由 DSH 在 profile 加载时判定（`includePrerelease`，
单一下限，不随宿主小版本调整）；不满足时本 bundle 被跳过而不是半载入（D24 语义；当前下限见 D35）。
  `engines.node` 与宿主对齐为 `^24.22.3 || >=26.13.1`。
- 未验证版本（`--latest`）可运行但 `status`/激活时告警；激活时对比 `tools/list` 与 `toolsets.json` 快照报“工具面漂移”。

## 14. 文档地图

| 文档 | 作用 |
|---|---|
| [`decisions.md`](decisions.md) | 设计决策：已定取舍与被取代的旧决策 |
| 本文件 | 设计事实：边界、架构、命令、初始化、worker、工具、技能、提示词、沙箱、预算、失败模式 |
| [`number-verification.md`](number-verification.md) | 数字核实三层机制与展示层 |
| [`data-sources.md`](data-sources.md) | 行情数据来源、失败原因与用户侧配置 |
| [`backtest-workflow.md`](backtest-workflow.md) | 回测 run 结构、`config.json` 参数、`signal_engine.py` 契约、图表数据来源与 `chart_spec.json` 上限 |
| [`development.md`](development.md) | 本地环境、校验、真机验收、真实会话测试、场景矩阵、发版 |
| [`postmortems/install-hang.md`](postmortems/install-hang.md) | 安装挂起事故复盘与回归防线 |
