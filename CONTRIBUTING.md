# Contributing

Thanks for taking a look. This is a small project with a deliberately narrow surface: a DSH plugin, a
Python worker, and the tests/checks around them. Contributions that make the tool surface, the number
gate, or the install path more reliable are especially welcome.

By contributing, you agree that your contributions are licensed under the repository's
[MIT license](LICENSE).

## Before you start

1. Read [AGENTS.md](AGENTS.md) (repository rules and code map) and
   [docs/development.md](docs/development.md) (setup and test commands).
2. Check [docs/tool-surface.md](docs/tool-surface.md) before proposing a new tool. Some upstream tools
   are intentionally hidden, replaced by DSH tools, or gated behind credentials, and the table records
   why.
3. For security issues, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## Setup

Prerequisites: **Node.js `^24.22.3` or `>=26.13.1`** (DSH 0.3.0's own range), **pnpm 12.x**, **Python 3.12**
(for the Python checks), and a DSH `>=0.3.0-rc.2` installation if you want to test activation in a real session.

```bash
git clone https://github.com/lee88688/dsh-vibe-trading.git
cd dsh-vibe-trading
pnpm install        # "prepare" builds dist/
pnpm hooks:install  # commit-msg hook: conventional commits + release gate
pnpm verify         # typecheck + build + 440 tests + manifest + test-count check
```

`dist/` is git-ignored. Maintainers publish the package as `@monsterlee/dsh-vibe-trading`; do not run
`npm publish` from a fork. The unscoped `dsh-vibe-trading` package is a different project and is not
this code. For local installation, see the README's “Install → From source”.

The Python checks need an environment with `vibe-trading-ai` installed. `uv sync --frozen` creates the
repo `.venv/`; alternatively `scripts/validate/py.mjs` falls back to the installed runtime venv or PATH
(override with `VIBE_TRADING_PYTHON`):

```bash
uv sync --frozen
pnpm check:grounding  # offline
pnpm check:surface    # offline
pnpm check:worker     # needs network access; a data-source failure can reduce the count
```

`_vendor/Vibe-Trading` is an optional read-only reference checkout at the pinned tag. Without it,
`check_pin.mjs` reports a warning instead of a failure; the source vendor directory is not required to
build or test the plugin.

## Commits and releases

Releases are automated from commit messages, so the `commit-msg` hook is the one check you must install:

```bash
feat(worker): add a tool         # minor
fix(gate): keep evidence         # patch
docs: explain setup              # no release
feat(api)!: drop the old shape   # breaking: minor before 1.0, major after
```

Only `feat`, `fix`, `perf`, and `revert` (plus `!` / `BREAKING CHANGE:`) move the version; `docs`,
`chore`, `ci`, `test`, `style`, `build`, and `refactor` do not. `Release-As: x.y.z` forces a version and
`[skip release]` excludes a commit.

Changes to the release risk surface (`prompt/**`, `worker/**`, `toolsets.json`, `client/**`, or
`package.json`'s `engines.dsh`) must carry a `Release-Gate: verified (...)` footer. Verify first:
`pnpm verify:all`, the parity check, and a real-session/UI smoke as described in the `release-gate`
skill. The hook rejects the commit and the release workflow refuses to tag until the footer is present.

After a push to `main`, CI runs on Linux and Windows. When it is green, the Release workflow derives the
next version, commits the bump, tags it, and dispatches the npm publish (OIDC). Do not bump
`package.json` by hand; preview with `pnpm release:plan`.

## Checks

Run the relevant subset before opening a pull request:

| Command | What it covers |
|---|---|
| `pnpm typecheck` | TypeScript strict typecheck |
| `pnpm build` | Emit `dist/` |
| `node tests/run-all.mjs` | 440 Node unit tests |
| `pnpm check:tests` | doc test counts match the suite (re-runs the tests) |
| `node scripts/validate/check_manifest.mjs` | package/patch/locale/toolset consistency |
| `pnpm check:docs` | relative Markdown links |
| `pnpm check:private` | personal content and machine-specific paths |
| `pnpm check:tools` | `docs/tool-surface.md` freshness |
| `node scripts/validate/check_pin.mjs` | `PINNED_VERSION` vs `uv.lock` / vendor / captures |
| `pnpm release:plan` | preview the version the next release would publish |
| `pnpm check:grounding` | grounding adapter (needs a Python env; offline) |
| `pnpm check:worker` | live worker surface (needs network) |

`pnpm verify:ci` is the Node-only check subset used by the publish workflow (typecheck/build/tests/
test-count/manifest/docs/private/tools/pin), and CI runs the same checks step by step plus a release-plan
smoke, commit-message checks on PRs and `npm pack --dry-run` on Linux. CI covers Linux and Windows; the
Python checks are maintainer checks because they need a populated Python environment and, for
`check:worker`, external data sources.

`pnpm typecheck` checks the host half with `strict` + `noImplicitAny` (`tsconfig.json`) and the client
half with `tsconfig.client.json` (`strict`, `noImplicitAny: false` because the React/host boundary uses
`any`). Both must report zero errors.

## Changing what

- **Prompt or tool catalog:** update `prompt/` and/or `toolsets.json`, then run
  `pnpm docs:tools` and `pnpm check:tools`. Keep the number-gate rules in sync with
  [docs/number-verification.md](docs/number-verification.md) and `src/lib/verify.ts`.
- **Tool surface:** a worker tool must be accounted for in `toolsets.json` (advertised, hidden,
  replaced, gated, or dropped). `check_manifest.mjs` fails on undocumented registry tools.
- **Pin/upstream version:** follow the `vt-version-pin` skill and update `PINNED_VERSION`,
  `pyproject.toml`, `uv.lock`, `_vendor` tag, and the captured surfaces together.
- **Profile settings:** add the default in `src/lib/settings.ts`, mark the schema field `.volatile()`,
  and update `SETTING_KEYS` plus the client-side form. Do not write behavior settings to
  `~/.vibe-trading/dsh/config.json`.
- **Backtest chart / `chart_spec.json`:** update [docs/backtest-workflow.md](docs/backtest-workflow.md)
  §5.1, the `vibe-trading-chart` skill and the chart acceptance list in
  [docs/development.md](docs/development.md) §3 together.
- **User-facing behavior:** update `README.md` (Chinese, default), `README.en.md`, and the relevant
  `docs/` page. Keep the two READMEs aligned on numbers and commands.

## Pull requests

- Keep a PR focused; split unrelated refactors.
- Add a test when behavior changes. Tests import the built `dist/`, so run `pnpm build` first.
- Do not commit `dist/`, `node_modules/`, `.venv/`, logs, generated JSON under `scripts/env/`, or
  personal notes.
- Do not add secrets, API keys, account IDs, machine-specific absolute paths, or personal research
  data. `pnpm check:private` is a guard, not a substitute for care.
- Use clear conventional-style commit messages (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).

## Code of conduct

Participation is covered by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Be direct about technical
problems and respectful to the people discussing them.
