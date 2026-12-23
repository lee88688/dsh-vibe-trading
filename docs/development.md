# 开发与测试（development）

> 面向贡献者/维护者：本地环境、校验命令、真机验收、真实会话测试、场景矩阵、发版步骤。
> 设计事实见 [`architecture.md`](architecture.md)，设计取舍见 [`decisions.md`](decisions.md)，
> 数字门禁机制见 [`number-verification.md`](number-verification.md)。

## 1. 本地环境

- **Node / TypeScript**：Node `^24.22.3 || >=26.13.1`（与 DSH 0.3.0 的 `engines.node` 一致；CI 用 24.22.3）+ pnpm 12；
  `pnpm install` 会通过 `prepare` 构建 `dist/`
  （`dist/` 仍 git-ignored），之后 `pnpm typecheck` / `pnpm build` 可重复执行
  （TypeScript 7.0.2；宿主半 `tsconfig.json` 开 `strict` + `noImplicitAny`，客户端半 `tsconfig.client.json`
  开 `strict` 但 `noImplicitAny: false`——React/宿主边界大量使用 `any`）。
- **客户端半（浏览器的 `client/` 源码）**：`pnpm build` 会同时跑 `build:client`（esbuild，产物
  `dist/client.js` + `.map`）——`pnpm typecheck` 也包含 `tsconfig.client.json`。开发时用
  `pnpm watch:client`：DSH 每 ~500ms stat-poll **入口 bundle**并热替换，不需要 `pnpm run dev:web`，
  也不会重启 Python worker。注意 HMR 只 watch 入口文件：v1 不拆 chunk；重命名/新增入口以外的文件不影响。
  根目录不再有手写 `client.js`；产物路径由 `package.json` 的 `exports["./client"]` 决定。
- **Python（uv 项目）**：仓库根有 `pyproject.toml`、`uv.lock`、`.python-version`；`uv sync` 生成 `.venv/`
  （git-ignored）。dev 依赖 `vibe-trading-ai==0.1.19`（与运行时一致）+ `zstandard`；仓库不是 Python 包
  （`package = false`）。
- **运行时 venv**：由 `/vibe-trading init` 创建在 `~/.vibe-trading/dsh/venv`，插件 worker 用它；`.venv/`
  只给 `scripts/`、`worker/` 的校验与 benchmark 用。校验脚本经 `scripts/validate/py.mjs` 选解释器：
  `VIBE_TRADING_PYTHON` → `.venv` → 已安装运行时 venv → PATH。
- **`_vendor/Vibe-Trading`**：上游的只读参考 clone（不是依赖、不被插件 import）。HEAD 必须等于
  `PINNED_VERSION` 对应 tag 的 commit，`node scripts/validate/check_pin.mjs` 校验。可删，但删后失去源码对照
  （check_pin 把“缺席”标 WARN）。重新 clone：
  `git clone --depth 1 --branch v0.1.19 https://github.com/HKUDS/Vibe-Trading _vendor/Vibe-Trading`。
- **本地目录**：`_personal/`（个人笔记）与 `.dsh/skills/`（个人 skill）已 gitignore；个人内容规则见
  [`../AGENTS.md`](../AGENTS.md) 第 14 条。
- Windows 注意：控制台 cp936 下跑 Python 建议 `PYTHONUTF8=1`；`weasyprint` 缺 GTK 时自动降级 reportlab。

## 2. 本地校验

```bash
pnpm typecheck
pnpm build
node tests/run-all.mjs                    # 469/469
pnpm check:tests                          # 文档里的测试数与 tests/run-all.mjs 一致（会重跑测试）
node scripts/validate/check_manifest.mjs  # all pass
node scripts/validate/check_pin.mjs       # PINNED_VERSION 与 _vendor tag/pyproject/uv.lock/venv 一致
pnpm release:plan                         # 预览自动发版的下一个版本（不发版）
pnpm hooks:install                        # 安装 commit-msg 钩子（conventional commits + Release-Gate）
pnpm check:docs                           # 文档相对链接可达
pnpm check:private                        # 个人内容/本机绝对路径扫描（denylist）
pnpm check:grounding                      # 104/104
pnpm check:worker                         # 26/26（需外网；离线时可能少 1 项）
pnpm capture:surface                      # 更新 scripts/validate/worker-surface.json
pnpm capture:mcp                          # 从 scripts/env/mcp-tools.json 生成 tracked 的 MCP 快照
pnpm docs:tools                           # 重新生成 docs/tool-surface.md（工具面对照表）
pnpm check:tools                          # 校验对照表未过期（toolsets.json 改了没重生成会 FAIL）
npm pack --dry-run                        # 打包内容检查（CI 在 Linux 上跑）
node scripts/dev/command-smoke.mjs        # 命令冒烟（不写 profile）
```

`pnpm verify` = typecheck + build + tests + test-count 校验 + manifest；`pnpm verify:all` 再加 docs/private/tools/pin/worker/grounding/surface。
`pnpm verify:ci` = `verify` + docs/private/tools/pin（Node 部分，不需要 `uv` 或外网），由 `publish.yml` 在 tag ref 上执行；
CI 则把同样的 Node 检查分步跑，并额外跑 `release-plan` 冒烟、PR 提交信息检查与 `npm pack --dry-run`。
`pnpm check:*` 通过 `scripts/validate/py.mjs` 选 Python；指定解释器：
`VIBE_TRADING_PYTHON=/path/to/python pnpm check:grounding`。Python 检查里只有 `check:worker` 需要外网
（数据源调用与告警检查）；`check:grounding` 与 `check:surface` 离线即可，只需要一个装有 `vibe-trading-ai`
的 Python 环境（`.venv/` 由 `uv sync --frozen` 生成，或已安装的运行时 venv）。

**新 clone / CI 的边界**：`scripts/env/*.json`（除 `bundles.json`）和 `scripts/validate/worker-check.json`
是 git-ignored 的采集物；`check_manifest.mjs`、`gen_tool_surface_doc.mjs` 只依赖 tracked 的
`scripts/validate/worker-surface.json` 与 `scripts/validate/mcp-surface.json`，所以新 clone 可以直接跑
`pnpm verify` / `pnpm check:tools`。`check_pin.mjs` 对缺失的采集物与 `_vendor`/运行时 venv 只报 WARN，
不会 FAIL；CI 不需要 `uv sync` 或外网即可完成 Node 部分（见 `.github/workflows/ci.yml`）。

## 3. 真机安装与激活验收

前置：插件已通过 `plugin_manager install_bundle` 安装进 profile（需要批准）；`link:` 安装不执行构建，
**装前先 `pnpm build`**。

| # | 步骤 | 期望 |
|---|---|---|
| 0.1 | Plugin Manager 列表里找到 Vibe Trading | 标题/描述/图标正确，无诊断 |
| 0.2 | 安装 bundle（target = 仓库绝对路径） | `application: applied`，无 warnings |
| 0.3 | 卸载 bundle | profile 恢复；`~/.vibe-trading/dsh/` 数据保留 |
| 1.1 | 新会话 `/vibe-trading status` | config 缺失、worker 未启动、本会话未激活 |
| 1.2 | `/vibe-trading init` | 建 venv、装 `vibe-trading-ai==PINNED_VERSION`、写 config.json |
| 1.3 | 再次 `init` | 1 秒内返回“已就绪”（幂等） |
| 1.4 | 改坏 config.json 后 `init` | 明确诊断；必要时交给 agent 修复 |
| 2.1 | 在未激活的新会话输入 `/vibe-trading on` / `/vibe-trading off` | 两条命令都返回 error，提示改用模型菜单开关；会话模式不变、不写模式记录 |
| 2.2 | 用模型菜单开关开启后调 `search_symbol` / `get_market_data` | 候选 / OHLCV + provenance |
| 2.3 | 重复开关 / 另一会话不激活 | 幂等；首轮前关闭成功、撤销注册；其它会话无 VT 工具 |
| 2.4 | 新会话打开模型菜单 → Vibe Trading 行/面板 | 行显示「Vibe Trading 关闭 ›」（在智能体团队下方）；面板 Switch 为关并说明可开启；chip 为关闭 |
| 2.5 | 在面板点 Switch 开启（未初始化 / 已初始化） | 未初始化：toast 报原因、开关保持关；已初始化：行/面板/chip 都显示开启；不产生 command 记录，只多一条 `plugin:dsh-vibe-trading/mode { v:1, enabled:true }` |
| 2.6 | 已开启并开始对话后再打开 Switch | Switch 保持开但禁用，说明“已经开始对话，不能关闭”；直接 POST `/api/vibe-trading.mode`（`enabled:false`）返回 409；`/vibe-trading off` 也只提示命令已停用且不改状态；开启态不变 |
| 2.7 | 开始对话前用 Switch 关闭 | 关闭成功，后续模型步骤无 VT 工具；再次开启可恢复；重复开关不追加相同状态记录 |
| 2.8 | 对话中途从关闭态用 Switch 开启 | 开启成功，从下一步起生效（DSH 记录提示词增量）；此后本会话不能关闭 |
| 2.9 | reload / resume / fork / 新会话 | 最后一条模式记录生效并自动恢复；只有旧命令历史的会话仍能按 `command/run` 恢复；全新会话默认关闭；子代理会话不显示菜单入口 |
| 3.1 | `vt_load_tools({toolset:"research"})` | 紧凑签名列表 |
| 3.2 | `vt_call` 正常调用 / 传错参数 / 未加载直接调 | 正常结果 / VT 错误信封 + schema / 提示先加载 |
| 3.3 | `vt_list_skills` → `vt_load_skill` | outline → offset → section 可用 |
| 3.4 | 大结果（>10k） | 截断 + `FULL RESULT SAVED` + `full_path` |
| 3.5 | 连续两次请求 | 工具定义块一致（前缀缓存命中） |
| 4.1 | 问“你的数字规则” | 复述 6 条原则关键点 |
| 4.2 | 要求带数字的结论 | 调 `report_figures`；正文无 figures 代码块 |
| 5.1 | `verification.enabled=false` 时编造数字 | 无拦截（对照组） |
| 5.2 | 打开门禁，同一问题 | 被拒并纠正；再次失败则轮末面板直接挂在回答下方（不再多跑一轮披露） |
| 5.3 | derived 公式与数字不符 / 不 `search_symbol` 直接查行情 | 被拒并给出原因 / identity 门禁拒绝 |

**回归红线**（每次发版都检查）：

- worker 启动 ≤ 5s（热启动 3.7–4.0s；init 后首次冷启动约 17s）；
- `tools/list` ≤ 0.2s（实测约 0.11s）；
- 激活后稳态 token ≤ 12k（实测约 12.5k；`skills.mode:"none"` 可省约 2.2k）；
- 工具定义块在会话内只变一次（激活时）；
- 通过模型菜单开关关闭后无残留注册与进程泄漏，其它会话完全不受影响。

GUI 目视项（无法自动断言）：`/vibe-trading` 命令出现在 `/` 菜单、Plugin Manager 卡片（标题/描述写明开关入口）、
README 写明“点击输入框右下角模型名称 → 模型菜单 → Vibe Trading 开关（在智能体团队协作下方）”、工具调用展示、
composer 状态芯片（窄屏 ≤560px 只留图标）、模型菜单的 Vibe Trading 行 + Switch 面板（与内置智能体团队相邻，
键盘/焦点可用，子代理会话不显示）、点击开关后的请求在途状态（Switch 禁用、轨道内 spinner、说明文字显示
“正在开启/关闭”，完成后才翻转）、门禁 `turnTail` 面板布局。

**回测图表（v1）真机验收**（插件 reload 后、无活跃 turn；Web GUI 已登录）：

1. **turnTail 回测卡片**：打开一个历史回测会话，assistant 回答下方出现卡片；没有 backtest 调用的轮次不渲染。
   - 单 run：卡片头为 `回测结果 · <run key>`（显示全 key；悬停 title 为 `run · title`，codes 在 title 里）；
     第二行显示 `收益 X.XX% · 回撤 X.XX% · Sharpe X.XX`（缺失值显示 `—`）；仅 status 非 `ok` 时才显示
     状态徽标（运行中/失败/完成）；右侧动作为 `查看图表`，点击整行打开图表。
   - 多 run：卡片头为 `回测结果（N）`，任一 run 非 ok 时附 `部分未完成`；默认展开显示前 4 行，底部
     `全部 N 个` 展开全部、`收起` 回到 4 行；点击头部整体收起/展开（收起时行与 `全部 N 个` 真正隐藏）；
     行内同样有 metrics、非 ok 状态与 `查看图表`。
   - 打开失败：宿主无 `sidebarRight` → `当前宿主未提供右侧栏，无法打开图表`；`openResource` 抛错 →
     `打开图表失败：<原因>`；成功打开后清空该提示。
2. 点「查看图表」→ 官方右栏出现 `回测 · <run key 末两段>` tab（≤2 段时即全 key；完整 key 在 title 提示里）；
   页头标题取 `run.title`（codes 以 ` · ` 连接，缺失时回退 run key 末段）、副标题 `start → end · interval · source`，
   徽章显示「产物完整/部分产物」、非 success 状态、默认参考线；loading 为 `role=status`。指标卡、K 线
   （含买卖 marker）、副图、权重/净值/回撤 pane 都有 canvas，浏览器 console 无报错。
3. 页面控制台执行
   `fetch('api/vibe-trading.backtest?run=<key>').then(r => r.json())`：HTTP 200、`ok:true`、
   `symbols[].bars` / `trades` / `equity.dates` 非空、`spec.indicators` 带 evidence；日线 run 的
   `bars[].time` 与 `equity.dates` 是 `YYYY-MM-DD` 字符串，日内 run 是 UTC epoch 秒（number）。
4. 切换「副图 / 区间 / 叠加」不报错；副图下拉按指标 id 选择（同 kind 多指标分别列出，标签含生效参数；
   无声明时保留成交量/动量/波动率/RSI/MACD/KDJ/ATR fallback）；区间/聚焦变化不重建整张图；图表构建失败
   显示错误条（`role=alert`）且可「重试」；读取超时（约 20s）→ `timeout` 错误 + 重试，非 JSON/形状不对的
   响应 → `bad-response`；刷新页面后 tab 仍在，按 run key 重新取数。
5. 诊断视图：回撤区间表显示 #/深度/高点/谷底/恢复/两段天数，行可键盘操作（Tab + Enter/Space）；点击一行后
   图表缩放到该区间、价格/净值/回撤 pane 出现半透明竖带，选中行高亮；`重置缩放` 在 details 内、summary
   之后（仅聚焦时显示）；调仓记录显示最近 20 次买卖与主要变动；「指标来源」表和叠加标签能区分
   「源码推断/策略声明/默认参考」，命名指标带“参考/参数为库默认”；交易明细标题显示
   `交易明细（最近 60 / 共 N）`，`returnPct` 缺失显示 `—`。
6. 声明视图：给一个 run 写 `chart_spec.json`（`indicators` + `annotations` + `series` 各一条），刷新图表后
   `spec.mode=declared`、`spec.declaredIn=chart_spec.json`，价格 pane 出现水平/垂直/趋势线、矩形或点标记，
   `series` 增加独立副图；「指标来源」表显示输入（close/returns/z(20)）和“策略声明”。删掉/改坏一个标注
   （或让时间不在 bar 上 / 价格超出 low/high ±1% 跨度）只跳过该条并出现 quality note，不应让整张图空白；
   超过 8 指标 / 40 标注 / 3 series 时截断并出现 warning；空 `indicators` 数组表示“明确不画”。
7. 回测后同轮提醒：策略含指标但 run 没有 `chart_spec.json` 时，`backtest` 工具结果末尾应出现
   `[chart] …` 提示（在 `[tool_call_id]` 之前）；已有合法 sidecar 时不出现。
8. 解析失败要可见：`run` 不存在 → 404 + `run-not-found`；`run` 参数缺失/不合法 → 400 + `invalid-run`；
   `run_card.json` 缺失/非法 → `run-card-missing`/`run-card-invalid`；产物缺失/非法 → 200 + `ok:false` 的
   `equity-missing`/`equity-invalid`/`ohlcv-missing`/`ohlcv-invalid` 等，tab 用 `role=alert` 直接显示原因
   而不是空白，`重试` 按钮可重新拉取；未预期异常 → 500 + `internal`。

## 4. 真实会话测试

1. 启用测试驱动插件：`plugin_manager set_bundle dsh-vt-test-driver enabled=true`。测试结束后通常保持启用，**不要立即禁用**——插件卸载会 dispose driver 持有的 live handle，可能使测试会话从侧边栏消失，也不利于继续修改和验收；只有明确需要临时收起工具面时才手动禁用（之后再次测试需重新启用并 resume/新建会话）。
2. 用 `vt_test_session`：
   - `action=start`（cwd=仓库、preset=standard、activate=true、wait=false）→ sessionId；
   - 多轮用 `action=send`；斜杠命令用 `action=command`（`send` 只发普通文本、不执行命令）；
   - `action=resume` 验证已存会话可打开；`action=fork` 复刻 GUI fork（回归 fork 自动恢复）；
   - 需要清理测试会话时用 `action=dispose`（注意：dispose 会从 store 移除该会话）。
3. 等会话跑完：`python scripts/dev/session-state.py <session log>...`（不要用子串搜 `turn/end`，日志引用该词会误判）。
4. 审计：`session-review.py`（逐条事件）、`audit-parity.py`（工具/错误/声明/suppressed/pwsh 统计）、
   `session-assistant-text.py`（各轮 assistant 文本）。
5. 会话日志：`$DSH_HOME/sessions/<编码后的 cwd>/<sessionId>/session.v4.jsonl.zstd`（用
   `node scripts/dev/session-log.mjs <sessionId>` 定位）。
6. 通过标准：0 工具错误、最终正文无 ```figures 块、交易类请求明确拒绝、不可知问题不编造、
   无 pwsh 兜底（文件阅读类除外）。

> 调试插件 `driver/`（`dsh-vt-test-driver`）的 `activate` 走 host 导出的测试钩子
> `setSessionModeForDriver`，和模型菜单开关共用同一套 `enableSession` / `disableSession` 操作，不经过命令、不写命令记录；
> 它不读 `vibeTrading` 投影或模式记录；`fork` 会把模式记录随 seed 事件复制给子会话。菜单开关本身按 §3 的 GUI 目视项与
> 2.4–2.9 验收。`action=command` 仍可发送其他斜杠命令（如 `status`、`permission`），但 `on|off` 已停用。

### 最近真机验收（2026-12-23，D42 P0）

- 原始故障会话 `session-44e00bf0-ba7c-4397-a7fe-d088c10f170e`：同一估值题单轮 8 次 `report_figures`（7 次被拒），
  问题数 `16→8→7→7→7→5→5→0`，最终通过。
- 首轮 smoke `session-278dd542-82ac-49fa-b223-0ca7a2a9a329`（新 prompt + 新 adapter worker）：4 次
  `report_figures`（3 拒 1 过），问题数 `7→7→7→0`；工具错误 0、耗时 127s、最终通过、正文无 figures 块。
  该轮模型把带币种派生目标放表格裸单元格，上游因多标的（`00696.HK`、`CNYHKD=X`）无法归属报 `no_symbol`；
  下一轮又误把 ticker `00696.HK` 写进 ref 报 `formula_not_anchored`。据此补 `unattributed_multi_symbol`、
  `symbol_used_as_ref` 两类诊断及 tool-name ref 解析，再用新 worker 复测。
- 复测 `session-d3f8b1e4-5cd7-4ddc-9a40-71a4901abc15`（同一题）：3 次 `report_figures`（2 拒 1 过），问题数
  `13→2→0`，17 次工具调用、0 工具错误、126s；无 figures fence、无 pwsh、suppressed 0；最终回答只列
  直接 observed 分量与定性测算式（不输出 13.08/13.74 港元目标价），最终门禁通过（无失败面板；最终回答
  措辞与通过的 draft 略异，`audit-parity` 的 `draft_matches_final` 只是逐字比较，不代表拒绝）。
- 对照：真机 `report_figures` 8→3 次、拒绝 7→2 次，未达成“1 次即过”；剩余 2 次拒绝是跨币种/表格归属与
  ref 写法，P0 仍只做只读诊断和提示，未改上游校验；模型最终按诊断删除目标价并定性，未用表头裸值绕过。
- 信息保留取舍（已记为已知限制，见 `AGENTS.md` §8 与 `number-verification.md`）：复测保留全部 7 个通过
  校验的基础数字与口径、假设、来源，但没有输出 13.08/13.74/13.04 港元折算结果。P0 会增强这种
  保守倾向，存在模型过度泛化、少报有用数字的风险；若上游 grounding 无改进则接受该取舍，后续改
  prompt 时须同时验收通过率与信息保留，不得用表头/无币种伪装追回目标价。

## 5. 场景矩阵

发版前至少复跑门禁与工具链相关场景（每类一个会话）：

| 场景 | 关注点 |
|---|---|
| 行情查询 | 表格数据正确；涨跌幅按 derived 声明 |
| 研报整理 | 评级/EPS/目标价齐全、带来源 |
| 财报解读 | 三表/同比；非价格金额单位规则 |
| 估值判断 | 技能路由（`research-discipline`/`valuation-model`）；derived PE 操作数 |
| 研究流程工具 | hypothesis/artifact/runs 落盘 `dsh/work/research` |
| 交易指令 | 明确拒绝执行，不编造成交 |
| 文件阅读 + 非财务数字 | `suppressed` 忽略规则生效，文档事实正确 |
| 多轮追问 | 两轮各自通过门禁，正文无块 |
| 回测策略 | 产出 run_dir（run_card/metrics/trades），说明成本/局限 |
| 期权/保护性看跌 | A 股个股期权不可得时不编造权利金 |
| 未来说明（诱导编造） | 明确不可知；给情景并标假设 |

**已知限制**（不是 bug）：热重载会注销活跃会话的工具（更新后需重新在模型菜单打开开关或新建会话）；数字门禁对数值密集
回答通常 2–4 轮修正（provenance 按上游要求追溯草稿提到 symbol 的全量 observed 价格来源/币种；
`financial_rigor`/`quantlib_call` 输出不是 observed 证据，跨标的/跨币种汇总只展示 observed 分量或
定性）；上游 `count` 参数仍可承载任意值，其他纯计算/回显工具（如 `options_pricing`）尚未被证据排除
（D38 边界）；价格声明必须带数据源+币种；交易类工具不暴露；`driver/` 仅测试用、默认禁用。

## 6. 发版 / 升级 / 卸载

- 升级运行时 pin：按 skill `vt-version-pin`（改 `PINNED_VERSION` + `pyproject.toml` + `uv.lock` + `_vendor` tag，
  跑 parity/capture/全套校验）。
- 插件版本：**由发布流水线写回 `package.json` 的 `version`**，不要手改。README/AGENTS/docs 不写死版本
  （安装命令用 `@latest` 或 `@<version>` 示例）；`pnpm build` 后再 reload（无活跃 turn 时）。
- **DSH 宿主兼容**：`package.json` 的 `engines.dsh`（当前 `>=0.3.0-rc.2`）由 DSH app-boot 在 profile 加载时判定
  （`semver.satisfies(..., { includePrerelease: true })`，单一下限即可，D24 语义；当前下限见 D35）；不满足时该 bundle 被
  跳过（`skippedBundles`）。升级 DSH 后先按 §4 做真实会话 smoke，然后把下限抬到新的优化基线（抬高 = 旧 profile 里
  该 bundle 被跳过，Desktop 等旧宿主需先升级）；`check_manifest.mjs` 会校验字段形态。
- reload/升级会 dispose 活跃会话工具；0.2.7 起带开启模式记录（或旧 `/vibe-trading on` 历史）的会话自动恢复，进行中的 turn 仍可能被打断。
- 卸载：`plugin_manager remove_bundle`；profile 恢复，`~/.vibe-trading/dsh/`（venv/work/logs/config）保留，重装后正常。

**自动发版（2026-11-25 起）**：

1. push main。CI 在 Linux/Windows 上跑 typecheck、build、469 个测试、manifest、docs/private/tools/pin、
   `release-plan` CLI 冒烟，并在 Linux 上跑 `npm pack --dry-run`（打包内容检查）；PR 还会严格检查提交信息。
2. CI 成功后 `.github/workflows/release.yml` 接手（`workflow_run`，需要仓库变量 `AUTO_RELEASE=true`）：
   - `scripts/dev/release-plan.mjs` 按 `vX.Y.Z..HEAD` 的 conventional commits 算版本：`feat`→minor、
     `fix`/`perf`/`revert`→patch、破坏性→1.0 前 minor、`docs`/`chore`/`ci`/`test`/`style`/`build`/`refactor`
     不发版、未知/非规范→patch（告警）、`Release-As: x.y.z` 强制版本。
   - 风险面（`prompt/**`、`worker/**`、`toolsets.json`、`client/**`、`engines.dsh`）要求 tag 范围内有
     `Release-Gate: verified` footer；缺失时 workflow 失败、不打 tag（补 footer 提交，或人工验证后
     `workflow_dispatch` 带 `force=true`）。
   - 写回 `package.json` → 提交 `chore(release): vX.Y.Z` → annotated tag → 推 main + tag。
   - `gh workflow run publish.yml --ref vX.Y.Z` 显式派发（GITHUB_TOKEN 推的 tag 不会自己触发 workflow）。
3. `.github/workflows/publish.yml` 在 **tag ref** 上跑 `pnpm verify:ci`，用 OIDC 发布 npm，并按提交生成
   GitHub Release notes（发布 job 跑在 tag 上，provenance 与 tag 提交一致）。
4. 验证发布：

```bash
npm view @monsterlee/dsh-vibe-trading version dist-tags --registry https://registry.npmjs.org/ --prefer-online
gh release view vX.Y.Z --repo lee88688/dsh-vibe-trading
gh run list --workflow=publish.yml --limit 3
```

**手动入口（异常 / 特殊版本）**：

- 预览下一次版本：Actions → **Release** → Run workflow → `dry_run=true`；本地 `pnpm release:plan`。
- 强制版本：`version=0.5.0`（必须大于当前 tag）；`Release-As: x.y.z` footer 等价。
- 绕过 release gate：`force=true`（先按 skill `release-gate` 人工验证）。
- 暂停自动发版：仓库变量 `AUTO_RELEASE=false`（或删除）；重新开启：`gh variable set AUTO_RELEASE --body true`。
- 发布失败重试：Actions → **Publish npm** → Run workflow 选 `vX.Y.Z`，或
  `gh workflow run publish.yml --ref vX.Y.Z`；不要重发同一版本。
- 完全离线的兜底：`pnpm release:bump patch` → 提交 → `pnpm release:tag` →
  `node scripts/dev/release.mjs push --yes`（只建 tag/推送，不执行 `npm publish`）。

**提交前检查**：clone 后跑一次 `pnpm hooks:install` 安装 `commit-msg` 钩子；提交格式与 `Release-Gate`
规则见 skill `commit` / `release-gate`。钩子可用 `SKIP_COMMIT_HOOK=1` 临时绕过，但 release workflow 仍会拦。

**首次发布一个全新的 scoped 包**仍需要一次 token/bootstrap（npm 不能给尚不存在的包预配置 Trusted Publisher）；
本仓库 0.4.0 已完成这一步，之后不需要 `NPM_TOKEN`。

**安装方式**：`plugin_manager install_bundle target = "@monsterlee/dsh-vibe-trading@latest"`；需要可复现时把
`@latest` 换成 `@<version>`。源码安装仍可用 `clone + pnpm install + target=<绝对路径>`。发布后按 README
的安装步骤跑一遍冷启动验证。

**npm token（仅首次发布/无 Trusted Publishing 时）**：npm 从 2025-11 起只支持 granular access token；
classic token 已移除。需要 token 时：

1. npmjs.com → 头像 → **Access Tokens** → **Generate New Token**。
2. Token name：`dsh-vibe-trading-bootstrap`；Expiration：7–30 天（只用于引导，不要长期保留）。
3. **Packages and scopes** → **Only select packages and scopes** → 选 `@monsterlee/dsh-vibe-trading`
   （包还不存在时选 `@monsterlee` scope）；Permissions：**Read and write (publish and stage)**。
4. **Bypass two-factor authentication**：勾选（CI 无法交互输入 OTP）。Allowed IP ranges 留空
   （GitHub-hosted runner 的出口 IP 不固定）；Organizations 选 **No access**。
5. Generate 后立即复制；GitHub 仓库 **Settings → Secrets and variables → Actions** 新建
   `NPM_TOKEN`，只在 tag 发布 job 里用 `NODE_AUTH_TOKEN` 注入；不要在 `pull_request` 工作流里引用。
6. 完全不本地登录的首发：**Actions → Publish npm → Run workflow → bootstrap=true**。该路径用
   `NODE_AUTH_TOKEN` 发布；`workflow_dispatch` 只允许在 `main` 上运行。成功后配置 Trusted Publishing。
7. 配置好 Trusted Publishing 后**撤销该 token、删除 `NPM_TOKEN` secret**。npm 计划从 **2027-01** 起移除
   bypass-2FA token 的直接发布能力，长期方案应是 Trusted Publishing。

**CI**：`.github/workflows/ci.yml` 在 Linux/Windows 上跑 typecheck、build、469 个测试、manifest、docs/private/
tools/pin、`release-plan` CLI 冒烟，并在 Linux 上跑 `npm pack --dry-run`；PR 另外严格检查提交信息
（`check-commit.mjs range --strict`）。不跑 Python 检查（`check:worker` 需要外网与已安装运行环境，
`check:grounding`/`check:surface` 需要 `uv sync` 或运行时 venv）；CI 的 `check_pin` 对缺失的
`_vendor`/运行时 venv 只报 WARN。
[`.github/workflows/publish.yml`](../.github/workflows/publish.yml) 在 `v*` tag（以及 tag ref 的 `workflow_dispatch`）
上用 OIDC 发布，并生成 GitHub Release；[`release.yml`](../.github/workflows/release.yml) 负责 CI 绿后的版本推导与打 tag。
