# AGENTS.md — dsh-vibe-trading 跨会话交接

> 给后续 session / 其他 agent 的最小必要上下文。先读本文件，再看 [docs/README.md](docs/README.md)（文档索引）；细节都在 `docs/`。
> 最后更新：2026-12-23（D42 P0：`report_figures` 只读拒绝诊断 + 按根因簇重试守卫，不放宽校验语义；`check_grounding.py` 104/104，测试 469。D41：模型菜单开关成为唯一的模式变更入口，`/vibe-trading on|off` 暂时停用并提示改走开关；D40：专用模式记录 `plugin:dsh-vibe-trading/mode`（stateVersion 7），Switch 使用官方共享组件，请求在途时禁用并显示加载状态；测试 469）。上一条 2026-12-19（D39：评审二审，inline code 整行包裹的 `unsourced_symbol_figures` 不再被 code 规则遮蔽，加强 fenced/correction 回归；`check_grounding.py` 84/84，测试 440）。上一条 2026-12-19（D38：补全 D37 suppression 边界，`figure_undeclared` 与点号 `YYYY.MM`；已被 D39 补强）。上一条 2026-12-18（hotfix D37：撤回 D36 的 provenance 收窄与 `calc → observed` 指引，`financial_rigor`/`quantlib_call` 纯计算结果不再入证据账本；已被 D38 补全边界）。上一条 2026-12-18（D36：数字门禁 provenance 收窄 + `report_figures` 可操作反馈 + 跨标的 calc observed 指引；已被 D37 取代）。上一条 2026-12-16（回测图表分支审查修复：回测图表 host/client、文档、校验脚本、打包与 parity 对齐；决策 D30–D34；测试 440）。上一条 2026-12-15（合并 main：DSH 0.3.0-rc.2 适配（plugin-record 桥迁到 `dsh-session-store`、配置 seat 改按 bundle 名/行 key、`engines.dsh` 抬到 `>=0.3.0-rc.2`、Node 范围对齐 `^24.22.3 || >=26.13.1`；决策 D35）+ 客户端 TSX/esbuild 构建（D29）+ 回测图表（D30–D34）；当时测试 303）。上一条 2026-12-09（回测 ref 归一化：run 目录 ref 的 backtest call-id fallback，后续演进为 D34 的 native-first；决策 D34）。
> **公开 git 历史从 0.4.0 开始**（0.2.x–0.3.x 是公开前内部迭代；文中“0.2.7 起/0.3.x 起”是行为溯源，不是公开 tag）。

## 1. 项目是什么

`dsh-vibe-trading` 是一个 **DSH host 插件**：让 DeepSeek Harness 跑 agent loop，Vibe-Trading
继续提供工具、技能和金融领域纪律，替代 Vibe-Trading 自带的 agent。

- 仓库：<https://github.com/lee88688/dsh-vibe-trading>（本文件所在目录；下文相对路径都相对于仓库根，换机器 clone 后无需改动）
- 包名 **`@monsterlee/dsh-vibe-trading`**（npm scope `monsterlee`），version 以 `package.json` 为准（由发版流水线写回）；
  profile 行 id 仍为 `dsh-vibe-trading`（`cordis.patch.yml` 的 `id`），`name` 指向 scoped 包；npm 上不带 scope 的
  `dsh-vibe-trading` 是另一个项目，不要混用。profile 里 link 安装，reload 后加载当前 dist；`main`/`exports` →
  `dist/index.js`；`pnpm install` 的 `prepare` 会构建 `dist/`；bundle patch 只有一条 `- insert:`（不 override 宿主行）
- 当前状态：已构建、已安装进 **web profile**（本机实测）、**已启用**（`plugin_manager` 行 `dsh-vibe-trading`）
- 运行时 venv：由 `/vibe-trading init` 创建在 `~/.vibe-trading/dsh/venv`（本机实测装的是 vibe-trading-ai 0.1.19；
  Windows 入口 `Scripts/python.exe`，POSIX 为 `bin/python`）
- **版本固定（单一事实源）**：`PINNED_VERSION = 0.1.19`（`src/lib/config.ts`）。`/vibe-trading init` 默认
  `pip install vibe-trading-ai==0.1.19`；`/vibe-trading init --latest` 才跟随最新（结果会标"未验证"，`status`/激活时告警但不阻断）。
  `_vendor/Vibe-Trading` 必须 checkout 到同一 tag，`pyproject.toml`/`uv.lock`/运行时 venv 都必须一致：
  `node scripts/validate/check_pin.mjs` **0 FAIL** 才算对齐（WARN 是提示；`--strict` 时 WARN 也算失败）；升级流程见 **skill `vt-version-pin`**。
- 宿主：DeepSeek Harness（本机 web profile 实测 **0.3.0-rc.2**；Desktop 侧版本可能不同；不同机器/CLI 的 profile 名可能不同）
- **宿主版本下限**：`package.json` 声明 `engines.dsh: ">=0.3.0-rc.2"`（0.5.1 起，决策 D35）。DSH app-boot 用
  `semver.satisfies(version, range, { includePrerelease: true })` 单独判定 `engines.dsh`（忽略 peers），
  不满足时**在 profile 加载阶段跳过本 bundle**（`skippedBundles`，不是运行期报错）；`workspace:` 范围一律不满足。
  下限对齐"插件按哪个宿主优化/验证"：当前按 0.3.0-rc.2 的契约写成（plugin-record 桥、配置 seat key、事件/服务形态），
  更老的宿主会被跳过，需要先升级宿主。更高版本（含未来 pre-release）自动放行，不需要跟着 DSH 改范围。
  `engines.node` 直接对齐 DSH 0.3.0 自身的范围 `^24.22.3 || >=26.13.1`（CI 与 `.nvmrc` 用 24.22.3）。
  实测拒绝形态：`dsh: skipping profile bundle "dsh-vibe-trading": … incompatible with dsh <版本>: requirements
  {"engines.dsh":">=…"}`（stderr，bundle 被跳过而非半载入）；被跳过时 profile `cordis.patch.yml` 里的该行覆盖会
  报 `patch: entry "dsh-vibe-trading" not found`——属预期，升级宿主、换兼容插件版本，或对"精确插件版本 + 精确宿主版本"
  用 `plugin_manager set_version_exemption` 临时放行。
- 测试和修改插件需要启动创造模式，否则无法调试

## 2. 当前状态

| 项 | 值 |
|---|---|
| 插件版本 | `package.json` 的 `version`（由发版流水线写回，不要手改；profile 里 link 安装，reload 后加载当前 dist）；`main`/`exports` → `dist/index.js`；bundle patch 只有一条 `- insert:`（不 override 宿主行） |
| 发布形态 | npm **`@monsterlee/dsh-vibe-trading`**（public，`publishConfig.access=public`）+ GitHub 源码；**自动发版**：push main → CI 绿 → `.github/workflows/release.yml` 按 conventional commits（`scripts/dev/release-plan.mjs` + `release-policy.json`）算版本、写回 `package.json`、打 tag，再派发 `.github/workflows/publish.yml`（OIDC，tag ref）发布 npm + 生成 GitHub Release；`AUTO_RELEASE` 仓库变量是总开关 |
| 适配运行时 | vibe-trading-ai **0.1.19**（`PINNED_VERSION`，单一事实源 `src/lib/config.ts`） |
| 适配宿主 | DSH **0.3.0-rc.2**（实测/优化基线）；`engines.dsh = ">=0.3.0-rc.2"`（0.5.1 起，`check_manifest.mjs` 校验形态） |
| 工具面 | worker **127 个工具**（118 registry + 9 virtual）、**9 个工具组**、advertised **≤89**（worker 面 88 + 本地 `report_figures`；本机缺凭据时目录 83）、未暴露 **39**（hidden 25 + DSH 替代 9 + 网关替代 1 + dropped 4）；90 份技能（含插件自带 `vibe-trading-chart`）。名称跟 VT agent 内部 registry 名（`pattern`/`options_pricing`/`options_payoff`），MCP 门面名只做映射；技能写入、shell、后台任务走 DSH 等价物。**逐工具清单见 [docs/tool-surface.md](docs/tool-surface.md)** |
| 数字门禁 | **默认开启**（D18）；`report_figures` 工具化，正文不出现 figures 块；预算耗尽后默认只出轮末面板（`onFailure: panel`，D25） |
| 本地基线 | `pnpm verify`（469 测试 + manifest）、`check_pin.mjs` 0 FAIL、`check_worker.py` 26/26（外网离线时可能少 1 项）、`check_grounding.py` 104/104 |

改动历史看 `git log --oneline`；**任务/待办用 GitHub Issues**，本文件不维护任务清单。

## 3. 必须遵守的操作规则（踩过坑）

1. **不要在活跃 turn 进行中热重载插件**：`plugin_manager` bundle off/on、升级、重装都会 dispose 活跃会话的
   10 个工具，正在进行的 turn 可能收到 `unknown tool`。**0.2.7 起**，reload/升级/host 重启后，日志里带
   开启模式记录（`plugin:dsh-vibe-trading/mode`）的会话会自动恢复；没有任何模式记录的旧会话仍按
   `/vibe-trading on` 的 `command/run` 历史恢复（`src/lib/session-mode.ts` / `activation-intent.ts`，无状态文件；
   新会话/未开启不自动开，seeded fork 会自动恢复）；但中途 reload 仍可能打断当前 turn，所以尽量在 turn 之间更新。
2. **门禁默认开，开关在 profile 配置里**（2026-11-14 起）：插件页 → Vibe Trading → **配置** 或
   `/vibe-trading config set verification.enabled false`（也支持 `figuresGate` / `identityGate` / `maxRevisions` /
   `onFailure` / `ignoreRules.*`）。值写进**当前 profile** 的 `cordis.patch.yml`（`- id: dsh-vibe-trading` 行），
   不再读 `~/.vibe-trading/dsh/config.json`；字段全是 volatile → 保存后立即生效，不重挂插件、不打断会话。
3. **非价格金额不能带货币词**：营收/利润/现金流写 `938.13 亿` 或 `93813317667.45`，**不要写**
   `938.13 亿元/¥/人民币`——带 currency 的 figure 只匹配 price-kind 证据，财报金额会判 no_evidence。
   价格/报价则必须写数据源+币种。
4. **计算值必须 declared derived**：手算或用 `financial_rigor`/`quantlib_call` 算的涨跌幅/PE/比率都声明
   derived（公式 + 本会话 observed 操作数），不能声明 observed；这两个纯计算工具的结果只是草稿值，不入证据
  账本。跨标的/跨币种（A/H 溢价、H 股×汇率）过不了单 symbol 的 derived，只能分别展示有来源/币种的
   observed 分量并定性比较，不得把 calc 结果改标 observed（D37）。**已知边界**：上游 `count` 角色仍可
   承载任意参数、其他纯计算/回显工具（如 `options_pricing`）尚未纳入证据排除；不要把 `count` 当作计算
   逃逸，后续需单独审计（D38）。
5. **工具结果末尾有 `[tool_call_id: call-xxxxxxxx]`**（门禁开时）；同一工具多次调用时 ref 用
   `call_id::字段`。
6. **不要用 shell（pwsh/bash）当计算器**：多步计算用 `financial_rigor` / `quantlib_call`。
   也不要读 Vibe-Trading 安装包源码/ledger 去绕过门禁（黑盒规则）。
7. **交易类工具不暴露**（下单/etoro/mandate）；模型必须明确拒绝执行，不编造成交。
8. 提示词/工具目录里的工具计数是**动态生成**的，不要硬编码绝对路径或把工具数写死进代码（测试除外）。
9. **模型菜单开关是唯一的状态变更入口；`/vibe-trading on|off` 命令已暂时停用**：入口是点击输入框右下角的
   模型名称（如 `DeepSeek V4.1 Flash group`）→ 模型菜单 →「Vibe Trading 关闭/开启 ›」→ Switch。
   命令形式只返回 error 提示（提示改用开关），**不改变状态、不写模式记录**，不要再用它验证开关。
   关闭仍只允许在会话第一轮前（判据 `ctx.agents.turnBoundaryOf(session).lastTurn === 0`，经 `optionalAgents(ctx)`
   可选读取，未注入时不拒绝）：开始对话后 host 路由拒绝、菜单开关保持开启并禁用并说明原因；要"不带 VT 的会话"
   就新建。历史原因：DSH 对每条命令都会写可见的 `command/run` + `command/done`，旧的“已关闭”文案会和后来的
   开启状态看起来矛盾。旧会话没有模式记录时仍兼容读取历史 `command/run`（只认首个 `turn/start` 前的 `off`，
   被拒绝的 `off` 不算关闭意图）；一旦有 `plugin:dsh-vibe-trading/mode` 记录，command 历史不再影响状态。
   测试驱动插件用 `setSessionModeForDriver` 调同一个 host 操作，不写命令记录。
10. **注入消息必须自带 `id`/`role`**：`agent.followup` / `agent.steer` 把 payload 原样持久化成 `user/message`，
    DSH **只在下次加载时**校验 `id` 与 `role`（append 不校验）；只传 `{content, source}` 会让会话变成
    corrupt（`session event at seq N lacks an identified message`）。统一用插件里的 `userMessage()` /
    driver 里的 `userMessage()`。已损坏会话：`python scripts/dev/repair-session-messages.py --scan` 检查，
    `--emit-dir .tmp/session-repairs/r1` 生成修复件，再在 pwsh 里回写（子进程受沙箱限制不能写 `$DSH_HOME`）。
    修复/重写日志必须保持 DSH 的 Zstandard **帧布局**：第 0 帧只能是一行 `session` header（`--reframe` 已实现），
    否则 `readFirstZstdLine` 判 `first frame is not exactly one header line`，会话会被 workspace 过滤、在侧边栏消失。
11. **版本对齐是硬前提**：改提示词/工具面/门禁前先 `node scripts/validate/check_pin.mjs`，**0 FAIL**；
    `_vendor/Vibe-Trading` 的 HEAD commit 必须等于 `PINNED_VERSION` 对应 tag（`v0.1.19`）的 commit——
    当前 clone 的 `main` 正好停在该 commit 上也算对齐（比较的是 SHA）；不要拿未打 tag 的 main 最新提交当参照。
    升级 = 改 `PINNED_VERSION` + `pyproject.toml` + `uv.lock` + vendor tag + 重跑 parity/capture/全套校验，
    流程见 skill `vt-version-pin`；任一处不一致，等于测试跑的不是用户装的版本。
    升级 **DSH 宿主**（不是 vibe-trading-ai）时：先跑一遍真实会话 smoke（从模型菜单开关开启 + 工具 + 门禁），
    把宿主差异写进 §8，然后把 `engines.dsh` 下限抬到新的优化基线——本插件的策略是"跟着验证过的宿主版本走"
    （当前 `>=0.3.0-rc.2`）；抬高意味着旧 profile 里本 bundle 会被跳过，旧宿主（Desktop 等）需同步升级，
    过渡期可用 `plugin_manager set_version_exemption` 对精确版本对临时放行。
12. **行为配置不要写回 `config.json`**：`verification` / `skills` / `worker` 的默认值在
    `src/lib/settings.ts`（`SETTING_DEFAULTS` + Loader `Config` schema），是 **profile 级**设置。
    新增可配置项时同时改：schema（**必须 `.volatile()`**，否则保存会 remount 插件、dispose 会话工具）、
    `createSettings` 读取、`SETTING_KEYS`、`client/index.tsx` 表单；`config.json` 只允许写安装事实。
13. **`worker.patchFile` 是唯一的"用户代码"入口**：profile 设置里填一个 `.py` 绝对路径，`buildWorkerEnv`
    把它塞进 `VIBE_TRADING_DSH_PATCH`，Python worker 在注册表构建完之后 `exec_module` 一次
    （`worker/vibe_trading_worker.py` 的 `_apply_user_patch`）。约定：**补丁失败绝不拖垮 worker**
    ——异常被捕获并写进 `ping.startup.user_patch`（`ok`/`error`）。改完需重启 worker 才生效。
    **回测跑在子进程里**（`backtest.runner`），而源的注册/校验也在那里；runner 只用一份**环境变量白名单**
    （`_copy_runtime_env`）传给子进程，自定义变量会被丢掉，`PYTHONPATH` 则保留。所以补丁要同时进子进程：
    worker 把 `worker/patch_bootstrap/sitecustomize.py` 拷到 `<VIBE_TRADING_HOME>/patch_bootstrap/`、写同目录
    `bootstrap.json`（`{"patch": …, "db": …}`）、再把该目录塞进 `os.environ["PYTHONPATH"]`——子解释器启动时
    `site` 自动 import `sitecustomize`，补丁就在引擎进程里生效了。DuckDB 路径也走这个 json（子进程的
    `VIBE_TRADING_HOME` 也被过滤，`HOME` 还被换成沙箱目录，别用 `Path.home()` 定位）。
    改这条链路时要一起看：`settings.ts`（默认值与 schema）、`worker.ts`（env 与 `patchFile` 字段）、
    `index.ts`（`getWorker` 每次读快照）、`worker/patch_bootstrap/sitecustomize.py`、
    `tests/worker-client.test.mjs` 与 `tests/settings.test.mjs`。
14. **个人内容只放 `_personal/`**（git-ignored）：个人投资研究/回测/与项目无关的笔记不得写进 `docs/`、
    `README.md`、本文件或代码注释；单篇保持简短，不复述具体持仓/金额。个人 skill 放 `.dsh/skills/`
    （DSH 默认项目级 skill 根，rank 100，已 gitignore）。`_personal/` 与 `.dsh/` 不参与构建、测试与发布，
    删除它们不影响项目运行。
15. **提交信息是发布输入（2026-11-25 起）**：提交必须符合 conventional commits（type 白名单与风险面在
    `scripts/dev/release-policy.json`）；clone 后跑一次 `pnpm hooks:install` 安装 commit-msg 钩子。改动风险面
    （`prompt/**`、`worker/**`、`toolsets.json`、`client/**`、`engines.dsh`）必须在提交正文写
    `Release-Gate: verified (...)`——先按 skill `release-gate` 跑 `pnpm verify:all` + parity + 真机/UI 验收，
    否则钩子拒绝提交、`release.yml` 拒绝打 tag。任何 commit 前先读 skill `commit`；**不要手改 `package.json`
    的 version**，强制版本用 `Release-As: x.y.z` footer 或 Release workflow 的 `version` 输入。

## 3.5 本地目录（git-ignored，不属于发布物）

`_vendor/Vibe-Trading`（上游只读参考 clone，HEAD 必须对齐 pin tag）、uv 项目 `.venv/`、运行时 venv 的说明见
[docs/development.md](docs/development.md) §1。

- `_personal/`：个人研究笔记（个人投资/回测、与项目无关的资料），不发布。
- `.dsh/skills/`：个人 skill（DSH 默认项目级 skill 根，rank 100，高于 `.agents/skills` 的 200），不发布；
  项目自带开发 skill 仍在 `.agents/skills/`（会被发布）。
- 规则见 §3 第 14 条：不要把个人内容写进 `docs/`、`README.md`、本文件或代码注释。

## 4. 代码地图

完整源码结构见 [docs/architecture.md](docs/architecture.md)「源码结构」。入口与关键文件：

```
src/index.ts          插件入口：apply、命令、warmWorker、wireAnswerGate、handoffToAgent
src/lib/activate.ts   会话激活：注册 6 常驻 + 4 网关 + 提示词；defineToolFromWorker（call-id footer 在此）
src/lib/worker.ts     Python worker 生命周期、env（run roots/file roots/research store 重定向）、格式化结果
src/lib/settings.ts   profile 行配置：SETTING_DEFAULTS + volatile Config schema
src/lib/verify.ts     数字核实门禁客户端：beforeCall/afterResult/declare/checkAnswer
worker/vibe_trading_worker.py   长驻 Python worker（newline JSON-RPC）
prompt/vibe-trading.md         移植的领域提示词（正文 ≈6.8k tok；激活后 prompt section ≈12.3k tok）
toolsets.json                 staticCore 5 + 9 组 + virtualTools 6 + credentialGated + hidden/dropped + localTools
client/                      客户端半源码（TSX）：状态芯片 + 模型菜单开关 + turnTail 门禁面板 + 插件页「配置」表单 + 回测图表
client/mode.tsx              模型菜单：`conversation.input.model.options` 摘要行 + `.pane` 详情 Switch（与内置智能体团队同款 slot）
client/backtest/              回测图表：turnTail 回测卡片、right-sidebar tab 注册、数据 fetch、lightweight-charts 面板
src/lib/chart/                回测图表 host 侧：run key/产物解析/时间归一化/指标推断/chart_spec/`/api/vibe-trading.backtest` 路由
src/lib/session-mode.ts       会话模式记录 `plugin:dsh-vibe-trading/mode`：开/关各一条、最后一条生效；旧 command 历史兼容
src/lib/mode-route.ts         模型菜单开关的 host 入口：POST `/api/vibe-trading.mode`（与开关注册共用 enable/disable；测试驱动见 setSessionModeForDriver）
skills/vibe-trading-chart/    插件自带 VT 技能（worker 注入 SkillsLoader；随 skills/ 发布）
scripts/dev/build-client.mjs 客户端构建：esbuild → dist/client.js（wrapper/源码映射/HMR 轮询）
tests/                        469 个 node:test（import dist/）
scripts/dev/release-plan.mjs  版本推导：conventional commits → bump / Release-As / 风险闸 / release notes
scripts/dev/release-policy.json 唯一策略源：type→版本、风险路径、footer/Marker
scripts/dev/check-commit.mjs  提交格式 + Release-Gate 检查（commit-msg 钩子与 CI 共用）
.githooks/commit-msg          commit-msg 钩子（`pnpm hooks:install` 启用 core.hooksPath）
scripts/dev/release.mjs       发版辅助：status / set / bump / verify / tag / push --yes（不执行 npm publish）
scripts/validate/             check_manifest / check_worker / check_grounding / capture_worker_surface / capture_mcp_surface / check_pin / check_docs_links / check_private / gen_tool_surface_doc
.agents/skills/commit/        提交规范（type/版本影响/footer/钩子）
.agents/skills/release-gate/  风险面变更的验证清单与 Release-Gate footer
.agents/skills/release-npm/   自动发版运维：强制/跳过版本、失败恢复、npm 与 Release 核对
.github/workflows/release.yml CI 绿后自动 bump/tag/派发 publish.yml（workflow_run + workflow_dispatch）
docs/                         见 [docs/README.md](docs/README.md)；工具面逐条见 [docs/tool-surface.md](docs/tool-surface.md)
```

## 5. 本地校验命令（改完必须跑）

```bash
pnpm typecheck
pnpm build
node tests/run-all.mjs                    # 469/469
pnpm check:tests                          # 文档里的测试数与实际一致（会重跑测试）
node scripts/validate/check_manifest.mjs  # all pass
node scripts/validate/check_pin.mjs       # PINNED_VERSION 与 _vendor tag/pyproject/uv.lock/venv 一致
pnpm hooks:install                        # commit-msg 钩子（conventional commits + Release-Gate）
pnpm release:plan                         # 预览自动发版会推出的版本（不发版）
pnpm check:docs                           # 文档相对链接可达
pnpm check:private                        # 个人内容/本机绝对路径扫描（denylist）
pnpm check:grounding                      # 104/104
pnpm check:worker                         # 26/26（需外网；本机 Yahoo 不可达 → 25/26，唯一 FAIL 是 stderr 告警检查）
pnpm capture:surface                      # 更新 scripts/validate/worker-surface.json
pnpm capture:mcp                          # 从 scripts/env/mcp-tools.json 生成 tracked 的 MCP 快照
pnpm docs:tools                           # 重新生成 docs/tool-surface.md（工具面对照表）
pnpm check:tools                          # 对照表未过期（改了 toolsets.json 没重生成会 FAIL）
pnpm verify:ci                            # publish workflow 的 Node 检查子集（CI 分步跑同样内容；不需要 uv/外网）
node scripts/dev/command-smoke.mjs        # 命令冒烟（不写 profile）
```

> 新 clone 可直接跑 `pnpm verify` / `pnpm check:tools`：`check_manifest.mjs` 与 `gen_tool_surface_doc.mjs`
> 只依赖 tracked 的 `scripts/validate/worker-surface.json` 与 `mcp-surface.json`，不读 git-ignored 的
> `scripts/env/*.json`。`check_pin.mjs` 对缺失的 `_vendor`/运行时 venv/采集物只报 WARN。
>
> 个人/机器特定的扫描规则放 git-ignored 的 `scripts/validate/private-denylist.local.json`
> （`[label, regex]` 数组，由 `check_private.mjs` 加载并跳过自身）；不要把个人股票/项目名/内网 IP 写进公开的校验脚本。
>
> `pnpm check:*` 通过 `scripts/validate/py.mjs` 选 Python：`VIBE_TRADING_PYTHON` → `.venv` →
> 已安装运行时 venv → PATH。需要指定解释器时：`VIBE_TRADING_PYTHON=/path/to/python pnpm check:grounding`。

## 6. 真实会话测试

完整流程见 [docs/development.md](docs/development.md) §4：测试驱动插件（`driver/`）、`vt_test_session` 的
`start`/`send`/`command`/`resume`/`fork`/`dispose`、会话审计脚本、通过标准。要点：

- 测试驱动插件（`dsh-vt-test-driver`）在真实会话测试时启用；测试结束后默认保持启用，**不要立即禁用**。禁用它会在插件卸载时 dispose 当前 driver 持有的 live handle，可能使测试会话从侧边栏消失，也不利于继续修改和验收；只有明确需要临时收起工具面时才手动禁用（之后再次测试需重新启用并 resume/新建会话）。斜杠命令用 `action=command`（`send` 只发普通文本、不执行命令）；
- 判断会话结束用 `scripts/dev/session-state.py`，**不要**用子串搜 `turn/end`；
- 通过标准：0 工具错误、正文无 figures 块、交易类拒绝、不可知问题不编造、无 pwsh 兜底（文件阅读类除外）。

## 7. 调试技巧

- 插件日志：`<VIBE_TRADING_HOME>/dsh/logs/plugin.log`（默认 `~/.vibe-trading`；apply / 命令调用 / 错误栈）
- worker 探针：`scripts/dev/probe-*.py`（hidden tools / research state 等）
- 证据账本：`<VIBE_TRADING_HOME>/dsh/work/runs/<session>-*/artifacts/grounding_evidence.json`
  （看 tool/call_id/symbol/field/value/status）
- run 目录：`<VIBE_TRADING_HOME>/dsh/work/runs/`（回测产物 `run_card.json` / `run_card.md` / `state.json`，可选 `chart_spec.json`，以及 `artifacts/metrics.csv`、`trades.csv` 等；见 [docs/backtest-workflow.md](docs/backtest-workflow.md)）
- research 存储：`<VIBE_TRADING_HOME>/dsh/work/research/`（hypotheses.json、research_artifacts.sqlite3 等）
- 会话日志 zstd：用 `scripts/dev/*.py` 里的逐帧解压方式（`ZstdDecompressor().decompressobj()` + `unused_data` 循环）
- 命令行为诊断：`node scripts/dev/command-smoke.mjs`
- 会话损坏（缺 id/role）：`python scripts/dev/repair-session-messages.py --scan`；修复走 `--emit-dir` + pwsh 回写，备份在 `.tmp/session-repair-backups/`

## 8. 已知限制（非任务）

- 数值密集回答要 2–4 轮 `report_figures` 修正（修复前 12–20 轮；provenance 按上游要求追溯草稿提到
  symbol 的全量 observed 价格来源/币种，D36 的收窄已撤回；`financial_rigor`/`quantlib_call` 输出不是
  observed 证据，跨标的/跨币种汇总只展示 observed 分量或定性）；正文不会出现 figures 块；
- **P0 的保守取舍（已知限制/风险，非任务，2026-12-23 记录）**：上游无法核实带币种 PE×EPS 或跨币种
  派生时，prompt、补充诊断与第 3 次重试文案要求删除该目标价/每股金额并改为定性；模型可能进一步
  过度泛化为少报数字或省略有用的测算。真机复测仍保留 7 个已验证基础数字、两种口径公式、假设、
  来源和 caveat，但未输出 13.08/13.74/13.04 港元折算结果；这是“宁可不报未核实派生值，也不反复
  重试/让模型编造”的已接受取舍。若上游不能改进 grounding，则维持此取舍；如只调整 prompt，应限定
  为仅删除当前被拒的派生值、保留直接 observed 分量/假设/caveat，并同时验收信息保留，不能靠把同一
  目标改成无币种或表头裸值来追回数字；
- 门禁面板明细走 `plugin:dsh-vibe-trading/gate` ignorable 插件记录（DSH 实验 API；桥不可用时回退到完整披露文本）；
  记录只在本机会话日志里，模型不可见，正文与前缀缓存不受影响；
- 模式状态：会话日志里的 `plugin:dsh-vibe-trading/mode { v:1, enabled }`（ignorable 插件记录，沿用 gate 的桥；不进模型上下文，随 resume/fork 携带）；开/关各追加一条，最后一条生效。`vibeTrading` 投影（stateVersion 7，视图带 `requested` 和 `started`）与自动恢复优先读它；只有**没有任何模式记录**的旧会话才回退读 `/vibe-trading on|off` 的 `command/run`（last-wins、首轮后被拒绝的 off 不算）。`/vibe-trading on|off` 命令已暂时停用（只提示改用模型菜单开关，不改变状态）；`/vibe-trading status|init|config` 保留。`startup` 的纯新会话不自动开；**seeded fork 会自动恢复**——DSH 的 `SessionStartSource` 没有 `'fork'`，fork 报 `startup` + `header.isSeeded`，判据是 `shouldRestoreOnCreation()`；`resume`（host 重启/持久化加载）同样恢复；桥不可用时开关报错不翻转；
- 未验证版本（`/vibe-trading init --latest` 或手动升级）仍可运行，但 `status`/激活时会提示未验证，激活时还会用 worker 实时 `tools/list` 对比 `toolsets.json` 快照，缺失工具会显示“工具面漂移”；回退：`/vibe-trading init --pinned`；
- **发布形态 / npm 同名包**：本仓库发布为 `@monsterlee/dsh-vibe-trading`（scope `monsterlee`，public），profile 行 id
  仍是 `dsh-vibe-trading`。npm 上不带 scope 的 `dsh-vibe-trading` 是另一个实现，不要装错，也不要在 fork 里
  `npm publish`。`pnpm install` 的 `prepare` 构建 `dist/`；`dist/` 仍不进 git。
- **自动发版（2026-11-25 起）**：`release.yml` 由 CI 成功触发（需仓库变量 `AUTO_RELEASE=true`），按
  `vX.Y.Z..HEAD` 的 conventional commits 算下一个版本，写回 `package.json`、提交、打 tag，然后
  `gh workflow run publish.yml --ref <tag>`；发布 job 跑在 tag ref 上，provenance 与 tag 一致。风险面
  （`prompt/` `worker/` `toolsets.json` `client/**` `engines.dsh`）缺少 `Release-Gate: verified` 时只打 tag 前失败、
  不会发布；`workflow_dispatch` 支持 `version` / `dry_run` / `force`。发布失败可对同一 tag 重跑 `publish.yml`，
  不要重发同一版本。
- **profile 设置**：值是 volatile Loader 引用，保存后原地提交（不重挂、不打断会话）；但 `skills.mode`
   只影响**下一次激活**（提示词在激活时组装），门禁/worker 参数对已激活会话立即生效；
  - 插件页的「配置」表单由 client 半注册。DSH 0.3.0 的 seat key 变了：bundle 页读
    `plugins.bundle.config`，key = **bundle 包名**（`@monsterlee/dsh-vibe-trading`）；行页读
    `plugins.row.config`，key = `<包名>#dsh-vibe-trading`。两处都注册（只注册行 id 的 0.2.x key 会让表单不出现）。
    宿主若没有 `configForms`/settings 服务则不注册；此时 `/vibe-trading config set` 会提示改用 profile 文件；
  - 冷启动 ~17s（init 后台预热后热启动 ~4s）；
- 热重载/升级会 dispose 活跃会话的工具，但 0.2.7 起带开启模式记录（或旧 `/vibe-trading on` 历史）的会话自动恢复；进行中的 turn 仍可能被打断；
- `driver/` 仅测试用，在修改插件之后需要开始测试就需要加载，中途可以不考虑禁止
- **DSH 0.3.0-rc.2 适配要点**（2026-12-14 升级核对，决策 D35）：
  - `appendPluginRecord` / `pluginRecordOf` 已从 `@deepseek-ai/dsh-session` 迁到
    `@deepseek-ai/dsh-session-store`（Session 实现所在的包；迁移在 0.2.3-alpha 系列完成，0.3.0-rc.2 的
    `dsh-session` 已不再导出）。`gate-record.ts` 逐包解析新包→旧包，任一步失败（解析/导入/无导出）记录原因并继续；
    锚点 `process.argv[1]` 先 realpath 再 `createRequire`（POSIX 全局安装是 `bin/` 软链，否则宿主嵌套包解析不到）；
    不改会让门禁面板记录静默退回 disclosure 文本（`onFailure: panel` 实际变 disclose）。
  - **客户端重执行安全（`dist/client.js`）**：宿主把各 bundle 的 client 当 classic script 拼进 combo，在主 realm 用
    `<script>` 执行；HMR/关闭再开启/升级会在**同一 realm 重跑**。`scripts/dev/build-client.mjs` 生成的
    `window.__ModuleLoader__.load({...})` wrapper 已把整个模块包在 factory 函数里（源码 `client/*.tsx` 不产生顶层声明），
    所以重跑不会 `SyntaxError`；`check_manifest` 校验单 wrapper 形态，`tests/client.test.mjs` 有同 context 二次执行测试。
  - 插件页「配置」seat key 变更（见上文 profile 设置）：bundle 页按 bundle 包名、行页按 `<包名>#<行 id>`。
  - **profile 行名与 bundle 名都必须等于 scoped 包名**：旧 profile 若残留 `- id: dsh-vibe-trading` +
    `name: dsh-vibe-trading`（D27 scoped 改名前的写法），`settings.update` 不把它当该行的覆盖层，会追加一条
    新行，旧行 config（例如 `worker.patchFile`）随之失效；修法是改成单条
    `name: '@monsterlee/dsh-vibe-trading'` 并合并 config。还要看 profile 的 `package.json`：
    `dsh.profile.bundles` 与 `dependencies` 也必须是 scoped 包名（本机 desktop profile 仍是未 scoped 的
    `dsh-vibe-trading`，只改 patch 行会让 seat key 对不上、配置表单仍不出现），需要重装或同步改名。
  - 仍成立（0.2.2-rc.5 起的契约，0.3.0-rc.2 核对）：`ToolDefinition.isConcurrencySafe` 是**谓词**
    `(args) => boolean`；`agent/turn-stopping` 是 **serial** 事件；`user/message` 里宿主注入的
    `runtime-context` / `time-context` 只按 `source.kind === 'user'` 过滤；`Session.snapshotEvents()`、
    `session/event`、`tools/post-execute`、`ctx.agents.turnBoundaryOf`、`sessionProjections.register`、
    `conversation.chat.turnTail`、`conversation.input.left`、`configForms`、主题 alias 变量都可用
    （真实会话 + 浏览器核对）。
  - profile patch 写入（插件页保存 / `config set`）**不保证永远走 volatile 原地提交**：实测可能触发
    插件 remount（活跃会话工具被 dispose，随后按 intent 自动恢复）。写配置尽量在没有活跃 turn 时做；
    恢复失败时看 `plugin.log` 的 `auto-restore` 行。
- **第三方命令在 `/` 菜单里没有图标、标题/描述不随语言切换**（DSH ≤ 0.3.0-rc.2 限制，不是插件 bug）：
  客户端 `builtinRowFace()` 只对六个首方 `definitionId`（goal/plan/feedback/compact/permission/export）返回
  本地化 title/description/icon，其余 host 行只保留 `description` 原文；`CommandContribution` 虽可带
  `icon`/`label()`/`description()`，但与 host 命令**同名会直接抛错**（`collides with a host command`），
  且只在裸 token 时执行、不支持参数（rc.5 另给宿主命令加了 `CommandDecoration`，仍不画图标/标题）。
  所以 `/vibe-trading` 只能是 name + 单语言 description + input hint。
  见 `@deepseek-ai/dsh-client-ui-commands/lib/client.js` 的 `builtinRowFace`/`candidates`、
  `dsh-commands/lib/types/builtin.d.ts`；

**任务/待办用 GitHub Issues 跟踪；本文件只保留规则、环境与已知限制，不维护任务清单。**

## 9. 其他会话继续工作的推荐顺序

1. 读本文件（规则/环境/调试）+ [docs/README.md](docs/README.md)（文档索引）+ [docs/development.md](docs/development.md)（开发/测试/发版）；
2. `git status` / `git log --oneline -5` 确认工作区干净、看最近改动；
3. 跑一遍第 5 节本地校验 + `node scripts/validate/check_pin.mjs`，确认基线与版本 pin 都 OK；
4. 若要做真实会话验证：按 [docs/development.md](docs/development.md) §4；
5. 改提示词/工具面后：`pnpm build` → reload 插件（无活跃会话时）→ 新会话从模型菜单开关开启验证；
6. 收尾：更新 [docs/development.md](docs/development.md)（测试/验收）、用户可见行为同步 `README.md`（中文默认）/ `README.en.md`，必要时 [docs/decisions.md](docs/decisions.md) / [docs/architecture.md](docs/architecture.md)，提交（提交前读 skill `commit`，风险面走 skill `release-gate`）。版本号由 release workflow 写回 `package.json`，不要手改；发布说明由提交记录生成，不维护 CHANGELOG。
