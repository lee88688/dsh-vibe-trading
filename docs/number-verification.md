# 数字核实系统：VT 为什么"不估算、只计算、且数字会被核实"

> 这是 Vibe-Trading agent 最鲜明的特色，也是我们在 DSH 侧最需要移植的部分。
> 依据 `_vendor/Vibe-Trading` v0.1.19 源码。

## 0. 一句话

它不是靠"提示模型要小心"，而是**把每个数字变成必须可追溯的对象，再用机械校验强制执行**：
模型要么指向工具结果，要么在 `figures` 块里声明并给出**可求值的公式**，
否则回答被拒绝、打回重写；重写两次仍不合格就**遮蔽该数字**再发布。

## 1. 第一层：提示词里的"数字契约"

`src/agent/context.py:193-265`（Guidelines 中的 "Declare every figure..."）：

- 判定标准：**带小数点、百分号、货币符号或位于表格单元格的数字**都算"figure"；
- 纯工具返回的价格/成交量可以直接写，其它必须通过 **`report_figures` 工具**提交（DSH 版：正文不再输出 ```figures 代码块，见 §5）：
  每行格式 `value | role | note | ref`；
- 五种 role（`src/agent/grounding/figures.py:38`）：
  | role | 含义 | 必须提供 |
  |---|---|---|
  | `observed` | 工具返回值（如 PE），或回测输出 | `ref` = 工具名/调用 id/run 目录/run 产物（artifact）ref；回测 summary 指标与产物值的写法见 [backtest-workflow.md](backtest-workflow.md) §5.1 |
  | `derived` | **对观测值做算术** | `note` = 公式；**所有操作数都必须是本 session 观测到的**；`ref` = 来源 |
  | `proposed` | 建议的价位（入场/止损/目标） | 必须落在观测价格区间内，或给公式 |
  | `cited` | 来自本 session 之外 | 同一句话+note 里注明来源 |
  | `count` | 自选的计数/窗口/权重/概率/阈值 | 值 + note 标签必须在正文可见行 |
- 明确禁止："**Never relabel missing data as a chosen parameter: fetch it or remove the calculation**"
  （`context.py:229-230`）——不能把缺失数据"改名"成拍脑袋的参数；
- 明确的兜底："A figure you cannot declare truthfully under one of these roles must be **removed, not relabelled**"
  （`context.py:256-257`）；
- Output Principles 1/3（`context.py:41-55`）：每个数字必须能指出本 session 返回它的一次工具调用；
  工具没返回的，不许补。

## 2. 第二层：机械门禁（真正执行的地方）

`src/agent/grounding/`（约 4.8k 行纯 Python，零第三方依赖）：

| 文件 | 职责 |
|---|---|
| `figures.py` (56KB) | 解析 `figures` 块（`parse_figures_block` :791、`strip_figures_block` :873）；把正文里每个数字按**形状**分类（日期/时间、代码、列表序号、表格标号、测量值、裸整数），并做规范化（不可见字符、Markdown 转义、千分位、全角）；再把正文数字匹配到声明 |
| `ledger.py` | `GroundingLedger`：`ingest_tool_result` (:280) 把**未截断**的工具结果存成本轮证据；`validate_final_answer` (:360) 跑完整校验；`streamable_length` (:217) 给流式扣留用 |
| `policies.py` (119KB) | 逐项检查：`figure-derived` (:2191)、`figure-count` (:1530)、`figure-observed` (:1672)、`figure-proposed` (:2256)、`figure-cited` (:2342)、`undeclared-figure` (:685)、`figure-symbol` (:664)、`figure-price-column` (:717)、provenance 检查 |
| `figures_checks.py` | `figures-block-malformed`、`unsourced-symbol-figures` (:48)：数字挂到本 session 没处理过的 ticker → 拒绝 |
| `release.py` | 拒绝后的纠正提示（`correction_prompt` :176，逐条列出每个失败数字和它的问题）、`MAX_GROUNDING_REVISIONS = 2` (:32)、`redacted_release`（把被拒数字替换成 `（略※）`）、`safe_fallback` (:365) |

**核心机制：`derived` 的公式真的会被求值。**
`_check_derived`（`policies.py:2191-2254`）把 `note` 当算术表达式解析成 AST（`_evaluate_formula`），
用本 session 观测到的值代入，要求：

1. 至少两个操作数、其中至少一个来自本 session 的证据；
2. 不能用未观测的值当"参数"顶替（否则报 `operand_not_observed`）；
3. 求值结果必须与模型写的数字一致（否则报 `derivation_result_mismatch`，并明确告诉模型
   `"its own formula evaluates to X"`，甚至能识别符号写反）。

所以"心算一个数字"必然过不了：要么没声明（`undeclared-figure`），要么公式对不上。

### 2.1 DSH 适配层安全撤回（D37，2026-12-18）

D36 曾在 adapter 侧加了 provenance 收窄和可操作反馈，并为了处理跨标的 `derived` 被上游单
symbol 锚定拒绝，引导模型用 `financial_rigor calc`/`quantlib_call` 计算后把工具返回值声明
`observed`。后续代码审查、红队和真实会话发现两类问题，D37 已做安全撤回：

- **provenance 收窄是 fail-open**：旧实现只从提交的声明 `ref` 推断 relevant，再按全局
  source/currency 集合相减。未被声明的引用价格、混合不可解析（字段式/URL/旧式/回测产物）的
  ref、以及 `derived` 实际锚定另一 provider 的操作数都可能被漏掉来源或币种；0.5% 的近似操作数
  匹配还会把另一 provider 的价格串成已声明来源。D37 删除 `_narrow_provenance_issues`/
  `_relevant_price_records` 及 `_filter_issues` 的 ledger/declarations 参数，恢复上游原始行为：
  **草稿提到某个 symbol 时，该 symbol 在本会话账本中所有 observed 价格来源与币种都要写出**，
  未引用过的交叉核对/探测来源也不例外。D36 的 provenance 优先排序、`message`、来源别名、
  24 条截断提示与 retry guard 保留，只把 retry/hints 里的 calc 建议改成分项展示或定性。
- **`calc → observed` 是规范回归**：上游 validator 只检查数字等于所引工具结果，而
  `financial_rigor`（所有子命令）与 `quantlib_call` 接受调用方 literal；旧提示词本禁止把计算值
  声明 observed，D36 却把它改成官方 workaround。真实会话中 PE/溢价等计算值全改用 calc 结果
  声明 observed（0 条 derived），其中部分输入 literal 不在本会话 observed 账本里。D37 在
  adapter `ingest` 入口对**整个 `financial_rigor` 工具与 `quantlib_call` 工具**的返回不写入
  证据账本：模型仍可看到返回值作为草稿算术，但这些结果不能作为 `observed` 证据或 `derived`
  操作数。任何算术结果（无论心算还是工具算）都声明 `derived`，全部数据操作数须为本会话
  observed；跨标的/跨币种汇总仍受单 symbol 锚定限制，只能分别展示 observed 分量并定性比较，
  不再提供 calc→observed 逃逸。其他纯计算/回显工具的 allowlist 审计列为后续事项。
- **既有 suppression 通道补齐（D37，D38/D39 收紧）**：点号日期只在含日时按 `YYYY.MM.DD` 豁免
  （该形态也可能先命中 versions 规则）；`YYYY-MM`/`YYYY/MM` 仍按 dates 处理，但点号
  `YYYY.MM` 不再当日期。`1999.98`、`1296.29` 以及合法月份小数 `1999.12`、`1500.10`、
  `1000.05` 都不会被日期规则吞掉。`code` 规则不再豁免 inline code 中的
  `figure_undeclared`、`numeric_claim_conflict`、`numeric_claim_unavailable`、
  `unsourced_symbol_figures` 数值类 issue；fenced code 仍豁免。D39 特别覆盖了整行 inline code
  的 symbol 归属问题（issue span 为整行时不再被 code 规则遮蔽）。真正的日期、版本、URL 等仍按
  各自规则忽略。
- **边界（D38 明确）**：上游 `count` 角色仍可承载任意选定参数，因此把跨标的百分比等结果标成
  `count` 仍可能通过验证；这不是本轮修复的通道。`financial_rigor`/`quantlib_call` 整个工具被排除
  后，其原本可能合法的风控/期权等计算结果也不能再作为 `observed` 证据（有意的 fail-closed 取舍）；
  `options_pricing` 等其他纯计算/回显工具尚未审计，仍可能按上游通用数字采集进入账本；
  跨标的 `derived` 仍不支持。
- 验证：main `check_grounding.py` 64/64（D38 新增 inline 未声明 figure、合法月份小数、真实日期
  正向豁免、fenced code 正向、过滤后 correction prompt；D39 新增整行 symbol 归属回归，并让
  fenced 测试直接走 `_filter_issues`、correction prompt 测试包含实际被过滤的 version/URL 数字）；
  feature 分支 84/84（另含回测 ref 回归）；Node 测试 main 保持 236、feature 分支保持 440。
  D36①③ 已被 D37 取代。

### 2.1.1 D42 P0：拒绝诊断与根因簇重试（2026-12-23）

真实会话 `session-44e00bf0…` 在单轮 8 次 `report_figures` 中连续 7 次被拒，但原因不是回测 ref
优化失效：上游 0.1.19 对带币种标记的 observed/derived 只接受 price-kind 锚点，`BASIC_EPS` /
`trailingEps` / `eps_avg` 等非价格财务指标会被过滤；`not_in_referenced_call` 与
`formula_not_anchored` 文案只给出通用原因，模型误判为 ref 不精确，继而换 call id、重取数据、
展开乘法。D42 P0 只做可操作反馈与重试体验，不改校验语义：

- adapter 新增只读 `_rejection_diagnostics`，在 `declare` 反馈、`validate.correction_prompt` 与响应
  `diagnostics` 中解释根因：非价格 observed 指标带币种标记、非价格指标不是带币种 derived 的锚点、
  观察值属于另一 symbol、`get_market_data` 不支持行级 JSON 路径、跨币种目标价（derived/proposed）、
  同币种多标的派生；真实 smoke 还覆盖多标的未归属表格 `unattributed_multi_symbol` 和把 ticker/标的代码误作 ref 的 `symbol_used_as_ref`。诊断不修改 `valid`、issue code/reason 或 suppression，且只引用当前图、声明和
  账本中匹配的值/字段/调用；诊断异常 fail-safe 为空，展示截断仍计数未展开根因；数值按写入精度
  核对，公式另有未匹配 operand 时只标“至少一个阻塞原因”并保留通用提示；支持 call id 与 tool-name ref。
- 重试守卫按根因簇累计而非整组 issue 精确匹配：修掉无关问题或换 call ref/tool name 不重置同簇
  计数；第 2 次给出停止重试文案、具体必做动作与须删除数字，第 3 次要求停止试探、删除/定性并
  列出可保留的已通过数字（均拼入模型可见反馈文本），成功声明清空。
- prompt 与 `report_figures` 描述补清：非价格指标不是带币种 derived 的锚点；直接 observed 的非价格
  金额按既有规则写原始数值不挂币种，PE×EPS 的带币种目标价/派生金额被拒时删除并定性说明，不得
  把同一目标伪装成无币种数字或改标 proposed/observed、换 ref、重取数据或展开加法；`get_market_data`
  用 call id 或 `call_id::close` 而非行级 JSON 路径；FX 分量用 canonical 代码单独列示，跨标的/
  跨币种合并不给目标价；要求优先按 `补充诊断` 修复。
- 未做语义放宽：财务字段币种元数据误标（如财报 `BASIC_EPS` 人民币被记成 HKD）、同标的货币性
  per-share 锚点、`get_market_data` 行级 ref 仍由上游后续设计处理；也不把“伪装成无币种数字”当作
  正式解法。验证：`check_grounding.py` 104/104（含各类诊断、no_quote/mixed/partial operand、精度
  不误报、簇计数跨修无关问题/换 ref/tool name、第 3 次升级与保留/删除文本、valid 清空、同币种
  多标的、两类 smoke 新根因、算术 mismatch 不误诊、fail-safe 与截断），Node 469。
- **已知取舍（非任务，2026-12-23 记录）**：P0 的提示、补充诊断与重试守卫会把模型推向“删除未核实
  派生值并定性”，因此可能降低数字回答的完整度，甚至让模型过度泛化地少报数字或省略有用测算。
  真机复测仍保留基础 observed/count（0.80、0.84、0.49、0.53、14、1.168、9.225）、两种口径公式、
  假设、来源和 caveat，但没有输出折算后的 13.08/13.74/13.04 港元目标价。当前接受此取舍：上游
  尚不能安全核实这些派生，不能靠表头/无币种伪装追回数字；若以后优化 prompt，应约束为仅删除
  被拒派生值、保留其他可核实分量，并同时检查信息保留率，修复根因仍需上游单位/币种/汇率能力。

## 3. 第三层：让"计算"有工具可用

模型之所以"写代码算"，是因为提示词要求可求值公式 + 有现成计算工具：

| 工具 | 位置 | 作用 |
|---|---|---|
| `financial_rigor` | `src/tools/financial_rigor_tool.py` | 6 个纯 stdlib + `Decimal`(28 位) 子命令：`verify_market_cap`（市值复核，1%/5% 判定）、`verify_valuation`（PE/PB/ROE/P/FCF 从原始每股数据推导）、`cross_validate`（同一字段多源交叉，默认 2% 容差、给出中位数共识）、`benford`（≥50 样本首位数字检验）、**`calc`（AST 白名单的精确算术求值）**、`three_scenario`（牛/平/熊目标价） |
| `report_audit` | `src/tools/report_audit_tool.py` | 两阶段报告审计：`extract` 从 markdown 报告抽数字（支持 `亿/万亿/x/倍/%` 单位）并抽样（默认 15%，3–30 个）→ `verdict` 对 1% 容差逐点核对，单点失败即整份报告不通过 |
| `quantlib_call` | `src/quantlib/*` | 确定性金融数学（VaR/ES、归因、期权、统计检验）；技能 `quant-statistics` 明确要求"**import 调用，不要把这些公式重抄进一次性代码**" |
| `read_run_artifact` / `artifacts/*.csv` | `src/tools/read_run_artifact_tool.py` | 让模型读回测产物再计算，而不是凭记忆 |

配套技能里还有一条三层的说法（`src/skills/research-discipline/SKILL.md`）：
`financial_rigor` 校验**数据层**、`report_audit` 校验**输出层**、该技能自己校验**推理层**。

## 4. 完整的一次"数字"生命周期

```
工具返回数据
  → ledger.ingest_tool_result（未截断，进证据账本）
  → 模型用 calc / quantlib_call / 写脚本计算（得到 derived 值）
  → 判定"要写进答案的数字"→ 调用 report_figures({figures, draft})（每个数字一行：value | role | note | ref）
  → validate_final_answer：
      解析块 → 正文数字形状分类 → 匹配声明 → identity → 声明完整性
      → 逐 role 校验（derived 公式求值比对）→ provenance
  → 通过：确认最终回答 == 已校验草稿，正常发布（正文本来就没有块）
  → 不通过：correction_prompt（逐条列出问题）→ 模型重写（最多 maxRevisions 次拒绝）
            → 仍不通过：明细写进轮末面板并关轮（onFailure=panel，默认）；
              disclose 才再 steer 一句"部分数字未核实"，silent 两者都不做
```

## 5. 展示层：门禁参考面板（2026-11-13）

DSH 不能改写已提交的 assistant 消息，所以门禁的参考信息放在每轮末尾的 `turnTail` 面板里，而不是正文：

- **三组**：未核实/未汇报（默认展开；数字 + 上下文 + 原因）、已汇报且通过、自动豁免（无需 report）。
- **数据通道**：`turn-stopping` 耗尽纠正预算时，插件把面板数据写成 `plugin:dsh-vibe-trading/gate` 的
  **ignorable** 会话记录（`ignorable: true`；未知读者跳过、fork/resume 携带、模型不可见），然后**直接关轮**——
  面板紧贴失败的那版回答，不再为一句"部分数字未核实"多跑一轮模型。
- **三种耗尽行为**（`verification.onFailure`）：`panel`（默认，只出面板）/ `disclose`（额外 steer 一句，
  正文里也留披露，适合导出或没有 client 半的客户端）/ `silent`（面板与消息都不做）。
  面板记录写不进去时（桥不可用）退回 `disclose` 行为，否则用户拿不到任何披露。
- **回退**：`appendPluginRecord` 桥不可用（宿主布局变化/实验 API 移除）时，披露消息退回完整文本格式；
  投影两种都解析，旧会话不丢面板。
- **约束**：正文与前缀缓存不变；面板数据仍在本地会话日志中；投影 `stateVersion` 在解析规则变更时递增，
  以丢弃旧 checkpoint（v2→v3 已用于修复“压缩摘要误判为披露”）。
