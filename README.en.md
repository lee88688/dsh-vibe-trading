# dsh-vibe-trading

**English** | [简体中文 (default)](README.md)

[![CI](https://github.com/lee88688/dsh-vibe-trading/actions/workflows/ci.yml/badge.svg)](https://github.com/lee88688/dsh-vibe-trading/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@monsterlee/dsh-vibe-trading)](https://www.npmjs.com/package/@monsterlee/dsh-vibe-trading)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.3.0--rc.2-4E6DD4)](https://github.com/deepseek-ai/deepseek-harness)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugin that puts
[Vibe-Trading](https://github.com/HKUDS/Vibe-Trading)'s finance research tools, skills, and number
discipline inside DSH sessions. **DSH runs the agent loop**; Vibe-Trading keeps supplying its tool
registry, 89 upstream specialist skills plus the plugin's own `vibe-trading-chart` (90 in total), and
finance-specific output rules.

Published as [`@monsterlee/dsh-vibe-trading`](https://www.npmjs.com/package/@monsterlee/dsh-vibe-trading)
on npm; the source lives in this repository.

> **Status:** pre-1.0, verified against DSH `0.3.0-rc.2` and `vibe-trading-ai` `0.1.19` on a Windows
> 11 web profile. The GitHub Actions workflow builds and tests on Linux and Windows.
> This is an independent community integration, **not** an official HKUDS project.
>
> **Research tooling only.** It does not execute trades and is not investment advice.

## What it does

- **One worker, no MCP server.** A long-lived Python worker calls Vibe-Trading's
  `build_registry()` directly over newline-delimited JSON-RPC. Startup is roughly 3.7–4.0 s;
  `tools/list` is roughly 0.11 s; `mcp_server` is never imported.
- **127 tools and 90 skills** (89 upstream plus the plugin's `vibe-trading-chart`). 6 resident tools plus 4 gateway tools are registered when a session
  activates; the other 83 worker tools load on demand through 9 groups (`research`, `research-workflow`,
  `backtest`, `quant`, `verify`, `team`, `trading-reads`, `goals`, `runio`).
- **Stable prompt cache.** After activation the tool-definition block does not change during the
  session. Steady state is about 12.5k tokens (tool definitions ≈1.8k, prompt ≈10.9k).
- **Number verification on by default.** `report_figures` is a real tool; the model does not write a
  `figures` block into the answer. Identity, evidence, and derived-figure checks run before a numeric
  answer is accepted, and a `turnTail` panel shows what was verified. See
  [docs/number-verification.md](docs/number-verification.md).
- **Per-session, with a switch in the model menu.** Click the model name at the bottom-right of the
  composer (for example `DeepSeek V4.1 Flash group`), then open **Vibe Trading 关闭/开启 ›** below
  **智能体团队协作** and toggle the Switch in the detail pane. It affects only the current session.
  The on/off state is one small mode record in the session log, restored across reload, resume and
  fork (older sessions still restore from their legacy `/vibe-trading on` history). Enabling works
  at any time; disabling is only allowed before the first turn, after which the menu switch stays
  on, is disabled, and explains why.
- **Backtest visualization.** After a backtest turn, a **backtest card** for that turn's run appears
  below the answer (single run: `回测结果 · <run>`; several runs in one turn expand/collapse inside the
  card). The right-Sidebar chart shows candlesticks with buy/sell markers, target/actual weights,
  equity vs benchmark, the drawdown curve, trades and drawdown episodes, plus indicators and drawings.
  The agent can declare strategy indicators (including their computation input), horizontal/vertical/
  trend lines, zones and event points in a run-level `chart_spec.json`, and host-recomputed
  `zscore_cumsum` series; without a declaration the chart falls back to source inference (with evidence,
  or MA5/MA20 reference lines). It reads run artifacts only and never patches Vibe-Trading; parse
  failures are shown verbatim. The tab title is `回测 · <last two run-key segments>`; daily runs use
  date strings and intraday runs use UTC timestamps. Parameters and limits are documented in
  [docs/backtest-workflow.md](docs/backtest-workflow.md).
- **No host-row overrides.** `cordis.patch.yml` inserts one plugin row and changes nothing else.
  Backtest run-directory I/O uses Vibe-Trading's own `read_file` / `write_file` tools.

## Requirements

| Component | Version | Notes |
|---|---|---|
| DSH | `>=0.3.0-rc.2` | Declared as `engines.dsh`; older hosts skip the bundle |
| Node.js | `^24.22.3 \|\| >=26.13.1` | Matches DSH 0.3.0's `engines.node` (CI uses 24.22.3) |
| pnpm | 12.x | Used to install and build the checkout |
| Python | 3.12 | Used by `/vibe-trading init` to create the worker venv |
| Network | PyPI + data sources | `init` installs `vibe-trading-ai`; market tools need data access |

Windows 11 is the primary tested platform. Linux and macOS should work but have less field testing.
`uv` is optional; `init` can use the system Python or an existing `uv` installation.

## Install

The plugin is published as **`@monsterlee/dsh-vibe-trading`**. Install a pinned version through DSH's
plugin manager:

```text
plugin_manager install_bundle target = "@monsterlee/dsh-vibe-trading@latest"
```

For a reproducible install, replace `@latest` with the exact version you want (see
`npm view @monsterlee/dsh-vibe-trading version`); npm's
`latest` tag tracks the current release. Then open a **new session**:

```text
/vibe-trading init     # create ~/.vibe-trading/dsh/venv and install vibe-trading-ai==0.1.19
/vibe-trading status
```

After initialization, **click the model name at the bottom-right of the composer** (for example
`DeepSeek V4.1 Flash group`), find **Vibe Trading 关闭/开启 ›** in the model menu, and toggle the
Switch in the detail pane. The entry sits right below **智能体团队协作**.

`init` takes one to two minutes on a cold cache and is idempotent. It writes installation facts to
`~/.vibe-trading/dsh/config.json`; profile behavior settings are stored separately in the profile's
`cordis.patch.yml`.

> The unscoped npm package `dsh-vibe-trading` is a **different project**. Do not install it expecting
> this code; use the `@monsterlee/` scope shown above.

### From source

Useful when developing the plugin or testing an unreleased change:

```bash
git clone https://github.com/lee88688/dsh-vibe-trading.git
cd dsh-vibe-trading
pnpm install        # installs dev dependencies; "prepare" builds dist/
pnpm hooks:install  # commit-msg hook: conventional commits + release gate
pnpm verify         # optional: typecheck + build + 469 tests + manifest checks
```

Install the checkout directory with `plugin_manager install_bundle target = "<absolute path>"`, or use
**Plugins → Add plugin** and pick the directory. Then run `init` in a new session and enable it from
the model menu as above.

## Commands

| Command | Effect |
|---|---|
| `/vibe-trading init [--pinned\|--latest]` | Create/repair the Python venv and install the pinned `vibe-trading-ai` (default `0.1.19`) |
| `/vibe-trading status` | Show environment, worker, gate, and session state |
| `/vibe-trading config set <key> <value>` | Change profile settings (for example `verification.enabled false`) |

### Where is the enable/disable switch?

1. Click the **model name** at the bottom-right of the composer (for example `DeepSeek V4.1 Flash group`).
2. In the model menu, click **Vibe Trading 关闭/开启 ›** below Model, Reasoning effort and 智能体团队协作.
3. Toggle the Switch in the detail pane.

The composer chip, menu row and pane all read the same record. While the request is in flight the
switch stays disabled and shows a loading indicator; the description notes that the first enable may
need to start the runtime, and the switch only flips after the host confirms the write.

The `/vibe-trading on` and `/vibe-trading off` commands are **temporarily disabled**: they now point
to the switch above and do not change the session mode. This prevents easy-to-misread
“enabled/disabled” command results from lingering in the transcript; legacy command history in old
sessions is only read for compatibility restore.

Activation registers 6 resident tools (including `report_figures`) and 4 gateway tools
(`vt_load_tools`, `vt_call`, `vt_list_skills`, `vt_load_skill`). The complete catalog is in
[docs/tool-surface.md](docs/tool-surface.md).

## Design

- **A per-session switch, not a global mount.** A session gets the worker, tools, and prompt only
  after it is enabled from the model menu. The state is a dedicated
  mode record in the session log (one per change, last one wins) that never enters model context;
  sessions without one fall back to their legacy `/vibe-trading on|off` history.
- **The worker is the boundary.** The TypeScript plugin supervises the Python process, maps JSON-RPC
  results to DSH tools, and enforces output rules; the Python worker owns the Vibe-Trading registry.
- **Numbers come from tools.** Market data, filings, computed figures, and derived metrics must trace
  back to a tool call in the same session. Prices need a source and currency; non-price amounts must
  not carry a currency word. The gate can be disabled per profile, but it is on by default.
- **Trade execution stays out.** Order placement, eToro, and mandate tools are not exposed. The model
  must refuse trade instructions rather than fabricate fills.
- **Installation is pinned.** `/vibe-trading init` installs exactly `vibe-trading-ai==0.1.19` unless
  `--latest` is passed; `--latest` is reported as unverified.

## Validation

```bash
pnpm verify       # typecheck + build + unit tests + test-count check + manifest
pnpm verify:all   # + docs/private/tools/pin/surface/worker/grounding
pnpm verify:ci    # Node-only subset used by the publish workflow; CI runs the same steps separately
```

Current baseline: **469/469** Node tests, manifest checks pass, and `check_pin.mjs` reports 0 failures.
The Python checks need a Python environment with `vibe-trading-ai` installed (`.venv/` from `uv sync`, or
the installed runtime venv). `check:worker` also needs network access; `check:grounding` and
`check:surface` run offline. See [docs/development.md](docs/development.md) §2. CI runs the Node checks on
Linux and Windows, plus the release-plan smoke and `npm pack --dry-run` on Linux.

Releases are automated from [conventional commits](CONTRIBUTING.md#commits-and-releases): a green `main`
CI run derives the next version, tags it, and publishes to npm. Changes to the release risk surface need
a `Release-Gate: verified` footer.

## Documentation

| Document | Purpose |
|---|---|
| [AGENTS.md](AGENTS.md) | Cross-session handoff: rules, environment, code map, debugging |
| [docs/README.md](docs/README.md) | Documentation index and maintenance rules |
| [docs/architecture.md](docs/architecture.md) | Design facts and component boundaries |
| [docs/decisions.md](docs/decisions.md) | Recorded design decisions (D1–D41) |
| [docs/number-verification.md](docs/number-verification.md) | Identity/evidence/figures gate and calculation tools |
| [docs/data-sources.md](docs/data-sources.md) | Market-data sources, failure modes, user configuration |
| [docs/backtest-workflow.md](docs/backtest-workflow.md) | Run layout, `config.json` fields, strategy contract, chart data sources |
| [docs/development.md](docs/development.md) | Setup, checks, real-session testing, release steps |
| [docs/tool-surface.md](docs/tool-surface.md) | Per-tool exposure table with reasons |
| [docs/postmortems/install-hang.md](docs/postmortems/install-hang.md) | First-install hang postmortem |

## Known limitations

- **Hot reload interrupts active turns.** Enabling/disabling or upgrading the plugin disposes the
  session's tools; do it between turns. Sessions with an activation intent recover automatically, but
  an in-flight turn may still see `unknown tool`.
- **Turning the menu switch off is pre-turn only.** After a session's first turn, removing
  tools would invalidate tool calls already in history and the prompt cache. The menu switch stays
  on and is disabled after the first turn; create a new session instead. Enabling has no such
  restriction and can be done mid-conversation, taking effect from the next step.
- **The gate can need 2–4 revisions.** Numeric answers usually converge in a few `report_figures` rounds;
  provenance requires every observed market source and quote currency for each symbol the answer states,
  including sources from cross-checks and probes. Computed results are always `derived` with observed
  operands — never `observed` values manufactured from `financial_rigor calc` or `quantlib_call` outputs.
  Cross-symbol or cross-currency aggregates (e.g. A/H premium) cannot be anchored to one symbol; report
  the observed components separately and state the comparison qualitatively. The adapter enforces this
  for `financial_rigor`/`quantlib_call`; upstream `count` parameters and other pure calculators or echo
  tools are not yet covered (see D38). After the revision budget is spent, the gate falls back to a
  disclosure panel instead of silently accepting unverified numbers.
- **Data sources are best-effort.** Some sources require credentials, rate-limit, or are unreachable
  from a given network. The agent should say “not retrieved” rather than fill gaps from memory.
- **The backtest chart is reachable only from the backtest card in chat.** There is no run list or
  history browser; reopen the card after a refresh. Indicators come from the `chart_spec.json`
  declaration when present, otherwise from L1 source inference (unrecognized/undeclared custom formulas
  are not drawn). Custom derived series currently only support the host-recomputed `zscore_cumsum`
  recipe; handwritten points and scripts are not accepted. Declarations are capped at 8 indicators,
  40 annotations and 3 series; annotation times must match a bar and prices allow a 1% span tolerance;
  invalid entries are skipped with a quality note. Runs with missing artifacts show the concrete parse
  error instead of guessed data.
- **Third-party slash commands have limited UI.** DSH 0.3.0-rc.2 does not draw icons or localized
  titles for non-host commands; `/vibe-trading` appears with its description and input hint only.
- **Profile settings apply at different times.** `verification.*` and worker timeouts apply to the next
  tool call; `skills.mode` only affects the next activation.

## Contributing and security

- Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.
- Report vulnerabilities through
  [GitHub private advisories](https://github.com/lee88688/dsh-vibe-trading/security/advisories/new),
  not a public issue. See [SECURITY.md](SECURITY.md) for the trust model.
- Release notes are generated on
  [GitHub Releases](https://github.com/lee88688/dsh-vibe-trading/releases).

## License and attribution

This project is [MIT licensed](LICENSE). It adapts prompt text, tool names, descriptions, and schemas
from [HKUDS/Vibe-Trading](https://github.com/HKUDS/Vibe-Trading), which is also MIT licensed. The
required copyright and permission notice is reproduced in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md), which also lists the licenses of the libraries
bundled into the client (`lightweight-charts`, Apache-2.0; `fancy-canvas`, MIT) and the build tool
`esbuild` (MIT). The runtime package `vibe-trading-ai` is installed separately and retains its own
license and notices.

This project is not affiliated with or endorsed by HKUDS. “Vibe-Trading” refers to the upstream project.
