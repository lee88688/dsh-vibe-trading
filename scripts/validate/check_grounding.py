#!/usr/bin/env python3
"""Validate the worker's grounding endpoints end to end.

Spawns the worker, creates a grounding session, feeds it a fabricated evidence
set and checks that:

1. a tool call with a symbol is blocked before ``search_symbol`` ran;
2. after ingesting a resolver result the symbol is locked;
3. a normal ``get_market_data`` call is then allowed;
4. an answer quoting a number with no evidence is rejected with a correction;
5. a truthful answer passes;
6. backtest refs work in both directions: summary run-directory refs fall back
   to the backtest call id when the ledger cannot resolve them natively, while
   artifact refs adopted through ``read_run_artifact`` stay as written (and are
   never flattened into a bare call id).

Run with the project venv:
  uv run python scripts/validate/check_grounding.py
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if len(sys.argv) > 1 and sys.argv[1] not in ("-h", "--help"):
    PY_OVERRIDE = Path(sys.argv[1])
else:
    PY_OVERRIDE = None
INSTALLED_PY = Path.home() / ".vibe-trading" / "dsh" / "venv" / "Scripts" / "python.exe"
DEV_VENV = ROOT / ".venv"

def _venv_python(base: Path) -> Path:
    for candidate in (base / "Scripts" / "python.exe", base / "bin" / "python3", base / "bin" / "python"):
        if candidate.is_file():
            return candidate
    return base / "bin" / "python"

VENV_PY = PY_OVERRIDE or (INSTALLED_PY if INSTALLED_PY.is_file() else _venv_python(DEV_VENV))
WORKER = ROOT / "worker" / "vibe_trading_worker.py"
# Runtime products (grounding ledgers, fixture runs) stay under the git-ignored
# and check_private-skipped .tmp/ tree, and are removed after the run.
WORK = ROOT / ".tmp" / "check-grounding-work"

checks: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    checks.append((name, ok, detail))
    print(f"  {'PASS' if ok else 'FAIL'}  {name}{('  ' + detail) if detail else ''}")


class Worker:
    def __init__(self) -> None:
        env = dict(os.environ)
        env.setdefault("PYTHONUTF8", "1")
        env.setdefault("PYTHONIOENCODING", "utf-8")
        work = WORK
        work.mkdir(parents=True, exist_ok=True)
        scratch = ROOT / ".tmp" / "check-grounding-home"
        scratch.mkdir(parents=True, exist_ok=True)
        env["VIBE_TRADING_HOME"] = str(scratch)
        env["VIBE_TRADING_ALLOWED_RUN_ROOTS"] = str(work)
        self.proc = subprocess.Popen(
            [str(VENV_PY), str(WORKER), "--cwd", str(work)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        self.seq = 0

    def call(self, method: str, params: dict | None = None, timeout: float = 120.0) -> dict:
        self.seq += 1
        request = {"jsonrpc": "2.0", "id": self.seq, "method": method, "params": params or {}}
        assert self.proc.stdin and self.proc.stdout
        self.proc.stdin.write(json.dumps(request) + "\n")
        self.proc.stdin.flush()
        deadline = time.time() + timeout
        while time.time() < deadline:
            line = self.proc.stdout.readline()
            if not line:
                raise RuntimeError("worker closed stdout")
            payload = json.loads(line)
            if payload.get("id") == request["id"]:
                if "error" in payload:
                    raise RuntimeError(f"{method}: {payload['error']}")
                return payload.get("result") or {}
        raise TimeoutError(method)

    def close(self) -> None:
        try:
            self.call("shutdown", timeout=10)
        except Exception:
            pass
        try:
            self.proc.wait(timeout=10)
        except Exception:
            self.proc.kill()


def _write_backtest_run(
    run_dir: Path,
    *,
    run_id: str,
    metrics: dict[str, float],
    weights: dict[str, float] | None = None,
) -> dict:
    """Create a minimal engine-like run directory and its backtest result payload.

    ``read_run_artifact`` adopts a prior run only when ``run_card.json`` and
    ``artifacts/metrics.csv`` agree and every table is listed in the run card's
    artifact manifest with a matching sha256, so the fixture writes both.
    """
    if run_dir.exists():
        shutil.rmtree(run_dir)
    artifacts = run_dir / "artifacts"
    artifacts.mkdir(parents=True)
    weights = weights or {"2024-01-02": 0.5, "2024-01-03": 0.75}
    (artifacts / "metrics.csv").write_text(
        ",".join(metrics) + "\n" + ",".join(repr(float(value)) for value in metrics.values()) + "\n",
        encoding="utf-8",
    )
    (artifacts / "risk_xray.json").write_text(
        json.dumps(
            {
                "tail_risk": {"var_95": 0.0234, "es_95": 0.0351},
                "volatility": {"annualized_vol": 0.1},
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    (artifacts / "target_positions.csv").write_text(
        "timestamp,TEST.SH\n" + "".join(f"{day},{weight}\n" for day, weight in weights.items()),
        encoding="utf-8",
    )
    manifest = [
        {
            "path": f"artifacts/{name}",
            "sha256": hashlib.sha256((artifacts / name).read_bytes()).hexdigest(),
        }
        for name in ("metrics.csv", "risk_xray.json", "target_positions.csv")
    ]
    card = {
        "schema_version": "1.0",
        "run_dir": str(run_dir),
        "backtest": {"codes": ["TEST.SH"], "initial_cash": 1000000},
        "metrics": metrics,
        "artifacts": manifest,
    }
    (run_dir / "run_card.json").write_text(json.dumps(card, indent=2), encoding="utf-8")
    return {
        "status": "ok",
        "exit_code": 0,
        "stdout": "",
        "stderr": "",
        "artifacts": {
            "metrics": str(artifacts / "metrics.csv"),
            "target_positions": str(artifacts / "target_positions.csv"),
            "run_card_json": str(run_dir / "run_card.json"),
        },
        "run_dir": str(run_dir),
        "summary": {
            "schema_version": "1.0",
            "run_id": run_id,
            "codes": ["TEST.SH"],
            "initial_cash": 1000000,
            "metrics": metrics,
        },
        "warnings": [],
    }


def main() -> int:
    print("== grounding gate validation ==")
    started = time.time()
    # Start clean so a failed run cannot leave stale fixtures behind; the whole
    # tree is removed again in the finally block.
    shutil.rmtree(WORK, ignore_errors=True)
    WORK.mkdir(parents=True, exist_ok=True)
    worker = Worker()
    try:
        ping = worker.call("ping")
        check("ping", ping.get("ok") is True, f"tools={ping.get('tools')}")

        session = "validate-grounding"
        created = worker.call(
            "grounding/create",
            {"session_id": session, "user_message": "How did Apple close last week?"},
        )
        check("create", created.get("ok") is True, f"run_dir={created.get('run_dir')}")

        blocked = worker.call(
            "grounding/authorize",
            {"session_id": session, "name": "get_market_data", "arguments": {"codes": ["AAPL.US"]}},
        )
        check(
            "identity gate blocks before resolver",
            blocked.get("allowed") is False,
            f"code={blocked.get('error_code')}",
        )

        # Simulate the resolver result (the real tool returns this shape).
        resolver_result = json.dumps(
            {
                "ok": True,
                "market": "us",
                "source": "symbol_search",
                "data": {
                    "query": "Apple",
                    "count": 1,
                    "candidates": [
                        {"symbol": "AAPL.US", "name": "Apple Inc.", "market": "us", "type": "美股"}
                    ],
                    "sources": {"eastmoney": "ok"},
                },
            },
            ensure_ascii=False,
        )
        authorized = worker.call(
            "grounding/authorize",
            {"session_id": session, "name": "search_symbol", "arguments": {"query": "Apple"}},
        )
        check("resolver allowed", authorized.get("allowed") is True)
        ingested = worker.call(
            "grounding/ingest",
            {
                "session_id": session,
                "name": "search_symbol",
                "arguments": {"query": "Apple"},
                "result": resolver_result,
                "call_id": "call-resolver-1",
                "success": True,
            },
        )
        check("resolver ingested", ingested.get("ok") is True, f"status={ingested.get('identity_status')}")

        allowed = worker.call(
            "grounding/authorize",
            {"session_id": session, "name": "get_market_data", "arguments": {"codes": ["AAPL.US"]}},
        )
        check("identity gate allows locked symbol", allowed.get("allowed") is True, f"symbols={allowed.get('authorized_symbols')}")

        # Fabricated number, no evidence for it.
        bad_answer = "AAPL.US closed at 999.99 USD on 2026-11-03. That is a 12.34% gain."
        bad = worker.call("grounding/validate", {"session_id": session, "content": bad_answer})
        check("fabricated figure rejected", bad.get("valid") is False, f"issues={len(bad.get('issues') or [])}")
        correction = str(bad.get("correction_prompt") or "")
        check("correction prompt provided", bool(correction))
        check(
            "correction uses the report_figures channel",
            "report_figures" in correction
            and "End the answer with a ```figures``` block" not in correction
            and "not released to the user" not in correction,
            f"chars={len(correction)}",
        )
        details = bad.get("details") or []
        check(
            "validate returns footer details",
            bool(details)
            and all(isinstance(row.get("value"), str) and row.get("value") for row in details)
            and all("context" in row and "reason" in row for row in details),
            f"details={len(details)}",
        )
        check(
            "validate returns pass/suppress counts",
            isinstance(bad.get("passed_count"), int) and isinstance(bad.get("suppressed_count"), int),
            f"passed={bad.get('passed_count')} suppressed={bad.get('suppressed_count')}",
        )

        good_answer = "I could not retrieve a verified price for AAPL.US, so I will not quote one."
        good = worker.call("grounding/validate", {"session_id": session, "content": good_answer})
        check("truthful answer passes", good.get("valid") is True)

        # --- declaration channel (report_figures) ---
        bad_decl = worker.call(
            "grounding/declare",
            {"session_id": session, "figures": ["not-a-four-column-line"]},
        )
        check("declare rejects malformed line", bad_decl.get("ok") is False and bad_decl.get("issues"))

        # A chosen parameter (count) needs no evidence; a version string in the
        # same draft must be suppressed as non-financial.
        draft_ok = "折扣系数：97%。（Python 3.12.14）"
        declared = worker.call(
            "grounding/declare",
            {
                "session_id": session,
                "figures": ["97% | count | 折扣系数"],
                "draft": draft_ok,
            },
        )
        check(
            "declare validates draft",
            declared.get("validated") is True and declared.get("ok") is True,
            f"issues={declared.get('issues')} suppressed={len(declared.get('suppressed') or [])}",
        )
        suppressed_rules = {row.get("rule") for row in (declared.get("suppressed") or [])}
        check(
            "non-financial number suppressed",
            "versions" in suppressed_rules,
            f"suppressed={sorted(r for r in suppressed_rules if r)}",
        )
        check(
            "suppression summarized for the footer panel",
            any(row.get("rule") == "versions" for row in (declared.get("suppressed_rules") or [])),
            f"rules={declared.get('suppressed_rules')}",
        )

        # A narrative rewrite must stay valid: VT validates the final text against
        # the stored declarations; drift alone is informational.
        paraphrased = worker.call(
            "grounding/validate",
            {"session_id": session, "content": "折扣系数是 97%（Python 3.12.14）。"},
        )
        check(
            "paraphrased answer stays valid",
            paraphrased.get("valid") is True and paraphrased.get("draft_drift") is True,
            f"valid={paraphrased.get('valid')} drift={paraphrased.get('draft_drift')} issues={paraphrased.get('issues')}",
        )

        # A draft-only re-check (`figures: []` + draft) must reuse the stored
        # declarations: emptying the ledger used to turn every previously
        # verified figure into "no evidence" on the next round.
        reused = worker.call(
            "grounding/declare",
            {"session_id": session, "figures": [], "draft": "折扣系数是 97%（Python 3.12.14）。"},
        )
        check(
            "empty declaration reuses the stored ledger",
            reused.get("validated") is True and reused.get("reused") is True and reused.get("ok") is True,
            f"validated={reused.get('validated')} reused={reused.get('reused')} issues={reused.get('issues')}",
        )
        after_reuse = worker.call("grounding/validate", {"session_id": session, "content": "折扣系数：97%。"})
        check(
            "stored declarations survive the empty re-check",
            after_reuse.get("valid") is True and after_reuse.get("declarations") == 1,
            f"valid={after_reuse.get('valid')} declarations={after_reuse.get('declarations')}",
        )

        draft_bad = "折扣系数：98%，没有依据的 999.99。"
        bad = worker.call(
            "grounding/declare",
            {
                "session_id": session,
                "figures": ["97% | count | 折扣系数"],
                "draft": draft_bad,
            },
        )
        check("fabricated number rejected by declare", bad.get("ok") is False and bad.get("issues"))

        drift = worker.call(
            "grounding/validate",
            {"session_id": session, "content": "AAPL.US 收于 321.00。"},
        )
        codes = {row.get("code") for row in (drift.get("issues") or [])}
        check("drifted answer flagged", drift.get("valid") is False or "unvalidated_change" in codes, f"codes={sorted(c for c in codes if c)}")

        # --- backtest run-directory refs (prompt promise -> adapter rewrite) ---
        ref_session = "validate-backtest-refs"
        ref_run = WORK / "ref-run"
        ref_run.mkdir(parents=True, exist_ok=True)
        ref_created = worker.call(
            "grounding/create",
            {"session_id": ref_session, "user_message": "Backtest reference check"},
        )
        backtest_result = json.dumps(
            {
                "status": "ok",
                "exit_code": 0,
                "run_dir": str(ref_run),
                "summary": {
                    "run_id": "backtest-ref-run",
                    "initial_cash": 1000000,
                    "metrics": {
                        "final_value": 1139381.887845773,
                        "total_return": 0.1393818878457731,
                        "max_drawdown": -0.25969801936044445,
                    },
                },
                "artifacts": {},
                "warnings": [],
            },
            ensure_ascii=False,
        )
        ref_ingested = worker.call(
            "grounding/ingest",
            {
                "session_id": ref_session,
                "name": "backtest",
                "arguments": {"run_dir": str(ref_run)},
                "result": backtest_result,
                "call_id": "call-backtest-ref-1",
                "success": True,
            },
        )
        check(
            "backtest run-dir mapped to call id",
            ref_created.get("ok") is True
            and ref_ingested.get("ok") is True
            and ref_ingested.get("backtest_call_id") == "call-backtest-ref-1",
            f"call={ref_ingested.get('backtest_call_id')}",
        )
        ref_draft = "期末权益 1139381.887845773，总收益 13.94%，最大回撤 -25.97%。"
        ref_declared = worker.call(
            "grounding/declare",
            {
                "session_id": ref_session,
                "figures": [
                    f"1139381.887845773 | observed | final_value | {ref_run}::metrics.final_value",
                    f"13.94% | derived | 0.1393818878457731 * 100 = 13.93818878457731 | {ref_run}::metrics.total_return",
                    f"-25.97% | derived | -0.25969801936044445 * 100 = -25.969801936044445 | {ref_run}::metrics.max_drawdown",
                ],
                "draft": ref_draft,
            },
        )
        check(
            "backtest run-dir refs normalized",
            ref_declared.get("ok") is True
            and ref_declared.get("count") == 3
            and not ref_declared.get("issues"),
            f"count={ref_declared.get('count')} issues={len(ref_declared.get('issues') or [])}",
        )
        ref_call_declared = worker.call(
            "grounding/declare",
            {
                "session_id": ref_session,
                "figures": [
                    "1139381.887845773 | observed | final_value | call-backtest-ref-1::summary.metrics.final_value",
                ],
                "draft": "期末权益 1139381.887845773。",
            },
        )
        check(
            "backtest call-id ref fallback",
            ref_call_declared.get("ok") is True and not ref_call_declared.get("issues"),
            f"issues={len(ref_call_declared.get('issues') or [])}",
        )

        # --- backtest refs: native artifact refs vs summary fallback ---------
        # A run adopted through read_run_artifact records artifact-scoped
        # evidence (run card, risk x-ray, CSV rows). Those refs must be kept
        # verbatim; rewriting them to a bare backtest call id breaks evidence
        # the ledger can already resolve.
        work = WORK
        base_metrics = {
            "final_value": 1030200.5,
            "total_return": 0.0302,
            "max_drawdown": -0.02,
            "sharpe": 1.5,
            "annual_return": 0.42,
        }
        artifact_run = work / "rpa"
        artifact_payload = _write_backtest_run(artifact_run, run_id="rpa-run", metrics=base_metrics)
        artifact_session = "validate-artifact-refs"
        worker.call(
            "grounding/create",
            {"session_id": artifact_session, "user_message": "Backtest artifact refs"},
        )
        worker.call(
            "grounding/ingest",
            {
                "session_id": artifact_session,
                "name": "backtest",
                "arguments": {"run_dir": str(artifact_run)},
                "result": json.dumps(artifact_payload, ensure_ascii=False),
                "call_id": "call-ref-artifacts-bt",
                "success": True,
            },
        )
        read_call = worker.call(
            "tools/call",
            {"name": "read_run_artifact", "arguments": {"run_dir": str(artifact_run), "artifact": "target_positions"}},
        )
        read_payload = read_call.get("json") or {}
        read_ingest = worker.call(
            "grounding/ingest",
            {
                "session_id": artifact_session,
                "name": "read_run_artifact",
                "arguments": {"run_dir": str(artifact_run), "artifact": "target_positions"},
                "result": str(read_call.get("text") or ""),
                "call_id": "call-ref-artifacts-read",
                "success": True,
            },
        )
        check(
            "read_run_artifact adopts the fixture run",
            read_call.get("isError") is not True
            and read_payload.get("artifact") == "target_positions"
            and read_payload.get("total_rows") == 2
            and read_ingest.get("ok") is True,
            f"rows={read_payload.get('total_rows')} ingest={read_ingest.get('ok')}",
        )
        artifact_draft = "目标权重 0.75，首日权重 0.5，VaR 为 0.0234，Sharpe 为 1.5。"
        artifact_declared = worker.call(
            "grounding/declare",
            {
                "session_id": artifact_session,
                "figures": [
                    "0.75 | observed | 目标权重 | rpa/artifacts/target_positions.csv",
                    "0.5 | observed | 首日权重 | rpa::target_positions.csv",
                    "0.0234 | observed | VaR | rpa::var_95",
                    "1.5 | observed | Sharpe | rpa::sharpe",
                ],
                "draft": artifact_draft,
            },
        )
        check(
            "artifact refs stay resolvable (not flattened to a call id)",
            artifact_declared.get("ok") is True
            and artifact_declared.get("count") == 4
            and not artifact_declared.get("issues"),
            f"count={artifact_declared.get('count')} issues={artifact_declared.get('issues')}",
        )
        artifact_validated = worker.call(
            "grounding/validate", {"session_id": artifact_session, "content": artifact_draft}
        )
        check(
            "artifact refs pass final validation",
            artifact_validated.get("valid") is True,
            f"issues={artifact_validated.get('issues')}",
        )
        # A sibling run that was only backtested still needs its summary ref
        # rewritten; the already-resolvable artifact ref beside it must survive.
        mixed_run = work / "rpm"
        mixed_payload = _write_backtest_run(
            mixed_run, run_id="rpm-run", metrics=dict(base_metrics, sharpe=1.8)
        )
        worker.call(
            "grounding/ingest",
            {
                "session_id": artifact_session,
                "name": "backtest",
                "arguments": {"run_dir": str(mixed_run)},
                "result": json.dumps(mixed_payload, ensure_ascii=False),
                "call_id": "call-ref-mixed-bt",
                "success": True,
            },
        )
        mixed_draft = "目标权重 0.75，另一 run Sharpe 1.8。"
        mixed_declared = worker.call(
            "grounding/declare",
            {
                "session_id": artifact_session,
                "figures": [
                    "0.75 | observed | 目标权重 | rpa/artifacts/target_positions.csv",
                    "1.8 | observed | Sharpe | rpm::sharpe",
                ],
                "draft": mixed_draft,
            },
        )
        check(
            "fallback rewrites only the failing run-dir ref",
            mixed_declared.get("ok") is True
            and mixed_declared.get("count") == 2
            and not mixed_declared.get("issues"),
            f"issues={mixed_declared.get('issues')}",
        )
        wrong_artifact = worker.call(
            "grounding/declare",
            {
                "session_id": artifact_session,
                "figures": ["9.99 | observed | VaR | rpa::var_95"],
                "draft": "VaR 为 9.99。",
            },
        )
        check(
            "wrong artifact value still fails after fallback",
            wrong_artifact.get("ok") is False
            and any(
                str(issue.get("reason")) in {"not_in_referenced_call", "value_mismatch"}
                for issue in (wrong_artifact.get("issues") or [])
            ),
            f"issues={wrong_artifact.get('issues')}",
        )

        # A run that was only backtested (no read_run_artifact) keeps summary
        # values in generic evidence; run-directory refs fall back to the
        # backtest call id, including ./relative paths and backtest::<run>::<field>.
        summary_run = work / "rps"
        summary_payload = _write_backtest_run(summary_run, run_id="rps-run", metrics=base_metrics)
        summary_session = "validate-summary-refs"
        worker.call(
            "grounding/create",
            {"session_id": summary_session, "user_message": "Backtest summary refs"},
        )
        summary_ingest = worker.call(
            "grounding/ingest",
            {
                "session_id": summary_session,
                "name": "backtest",
                "arguments": {"run_dir": str(summary_run)},
                "result": json.dumps(summary_payload, ensure_ascii=False),
                "call_id": "call-ref-summary-bt",
                "success": True,
            },
        )
        check(
            "summary backtest ingested",
            summary_ingest.get("ok") is True
            and summary_ingest.get("backtest_call_id") == "call-ref-summary-bt",
            f"call={summary_ingest.get('backtest_call_id')}",
        )
        summary_draft = "期末权益 1030200.5，Sharpe 1.5，总收益 3.02%。"
        summary_declared = worker.call(
            "grounding/declare",
            {
                "session_id": summary_session,
                "figures": [
                    "1030200.5 | observed | 期末权益 | rps::metrics.final_value",
                    "1.5 | observed | Sharpe | rps::sharpe",
                    "3.02% | derived | 0.0302 * 100 = 3.02 | ./rps::metrics.total_return",
                ],
                "draft": summary_draft,
            },
        )
        check(
            "summary run-dir refs fall back to the backtest call id",
            summary_declared.get("ok") is True
            and summary_declared.get("count") == 3
            and not summary_declared.get("issues"),
            f"count={summary_declared.get('count')} issues={summary_declared.get('issues')}",
        )
        # A bare run-dir ref is a loose ref in VT: value pools do not include
        # non-metric amounts such as final_value, so it fails value_mismatch
        # natively and must fall back to the backtest call id too.
        bare_declared = worker.call(
            "grounding/declare",
            {
                "session_id": summary_session,
                "figures": ["1030200.5 | observed | 期末权益 | rps"],
                "draft": "期末权益 1030200.5。",
            },
        )
        check(
            "bare run-dir ref falls back to the backtest call id",
            bare_declared.get("ok") is True and not bare_declared.get("issues"),
            f"issues={bare_declared.get('issues')}",
        )
        prefix_draft = "Sharpe 1.5，年化 42%。"
        prefix_declared = worker.call(
            "grounding/declare",
            {
                "session_id": summary_session,
                "figures": [
                    "1.5 | observed | Sharpe | backtest::rps::sharpe",
                    "42% | derived | 0.42 * 100 = 42 | backtest::rps",
                ],
                "draft": prefix_draft,
            },
        )
        check(
            "backtest::<run>[::<field>] refs are supported",
            prefix_declared.get("ok") is True
            and prefix_declared.get("count") == 2
            and not prefix_declared.get("issues"),
            f"count={prefix_declared.get('count')} issues={prefix_declared.get('issues')}",
        )
        # report_figures may be called without a draft; the final-answer check
        # then gets the first chance to apply the run-dir fallback.
        no_draft_declared = worker.call(
            "grounding/declare",
            {"session_id": summary_session, "figures": ["1.5 | observed | Sharpe | rps::sharpe"]},
        )
        no_draft_validated = worker.call(
            "grounding/validate", {"session_id": summary_session, "content": "Sharpe 1.5。"}
        )
        check(
            "final validation falls back for a no-draft declaration",
            no_draft_declared.get("validated") is False
            and no_draft_validated.get("valid") is True,
            f"validated={no_draft_declared.get('validated')} valid={no_draft_validated.get('valid')} issues={no_draft_validated.get('issues')}",
        )

        # VT reports every figure conflict as numeric_claim_conflict; the cause
        # is in ``reason``. A run-dir/artifact ref failure must still trigger the
        # fallback hint, which tells summary metrics and artifact values apart.
        hint_artifact = worker.call(
            "grounding/declare",
            {
                "session_id": summary_session,
                "figures": ["0.0234 | observed | VaR | rps::var_95"],
                "draft": "VaR 为 0.0234。",
            },
        )
        hint_artifact_reasons = {str(issue.get("reason")) for issue in (hint_artifact.get("issues") or [])}
        hint_artifact_text = str(hint_artifact.get("text") or "")
        check(
            "fallback hint names read_run_artifact for artifact values",
            hint_artifact.get("ok") is False
            and "not_in_referenced_call" in hint_artifact_reasons
            and "回测 ref 提示" in hint_artifact_text
            and "read_run_artifact" in hint_artifact_text
            and "产物 ref" in hint_artifact_text,
            f"reasons={sorted(hint_artifact_reasons)}",
        )
        hint_summary = worker.call(
            "grounding/declare",
            {
                "session_id": summary_session,
                "figures": ["9.99 | observed | Sharpe | rps::sharpe"],
                "draft": "Sharpe 9.99。",
            },
        )
        hint_summary_reasons = {str(issue.get("reason")) for issue in (hint_summary.get("issues") or [])}
        hint_summary_text = str(hint_summary.get("text") or "")
        check(
            "fallback hint triggers on VT reason, not code",
            hint_summary.get("ok") is False
            and bool(hint_summary_reasons & {"unknown_call_id", "value_mismatch", "not_in_referenced_call"})
            and "回测 ref 提示" in hint_summary_text
            and "[tool_call_id: call-xxxxxxxx]" in hint_summary_text
            and "summary.metrics" in hint_summary_text,
            f"reasons={sorted(hint_summary_reasons)}",
        )

        # Two runs sharing a basename and a run_id: the short aliases are dropped
        # instead of silently mapping to whichever ran last; full paths still work.
        conflict_session = "validate-ref-conflicts"
        run_a = work / "conflict-a" / "rp"
        run_b = work / "conflict-b" / "rp"
        payload_a = _write_backtest_run(
            run_a, run_id="shared-run", metrics=dict(base_metrics, sharpe=1.5)
        )
        payload_b = _write_backtest_run(
            run_b, run_id="shared-run", metrics=dict(base_metrics, sharpe=2.5, final_value=1040200.5)
        )
        worker.call(
            "grounding/create",
            {"session_id": conflict_session, "user_message": "Backtest alias conflicts"},
        )
        for call_id, payload, run_dir in (
            ("call-conflict-a", payload_a, run_a),
            ("call-conflict-b", payload_b, run_b),
        ):
            worker.call(
                "grounding/ingest",
                {
                    "session_id": conflict_session,
                    "name": "backtest",
                    "arguments": {"run_dir": str(run_dir)},
                    "result": json.dumps(payload, ensure_ascii=False),
                    "call_id": call_id,
                    "success": True,
                },
            )
        full_a = worker.call(
            "grounding/declare",
            {
                "session_id": conflict_session,
                "figures": [f"1.5 | observed | Sharpe | {run_a}::sharpe"],
                "draft": "Sharpe 1.5。",
            },
        )
        full_b = worker.call(
            "grounding/declare",
            {
                "session_id": conflict_session,
                "figures": [f"2.5 | observed | Sharpe | {run_b}::sharpe"],
                "draft": "Sharpe 2.5。",
            },
        )
        check(
            "conflicting runs keep working full-path refs",
            full_a.get("ok") is True
            and full_b.get("ok") is True
            and not full_a.get("issues")
            and not full_b.get("issues"),
            f"a_issues={full_a.get('issues')} b_issues={full_b.get('issues')}",
        )
        ambiguous_basename = worker.call(
            "grounding/declare",
            {
                "session_id": conflict_session,
                "figures": ["2.5 | observed | Sharpe | rp::sharpe"],
                "draft": "Sharpe 2.5。",
            },
        )
        ambiguous_basename_text = str(ambiguous_basename.get("text") or "")
        check(
            "ambiguous basename is dropped instead of last-write-wins",
            ambiguous_basename.get("ok") is False
            and any(
                str(issue.get("reason")) == "unknown_call_id"
                for issue in (ambiguous_basename.get("issues") or [])
            )
            and "同名 run 目录/run_id 冲突" in ambiguous_basename_text
            and "`rp`" in ambiguous_basename_text,
            f"issues={ambiguous_basename.get('issues')}",
        )
        ambiguous_run_id = worker.call(
            "grounding/declare",
            {
                "session_id": conflict_session,
                "figures": ["2.5 | observed | Sharpe | shared-run::sharpe"],
                "draft": "Sharpe 2.5。",
            },
        )
        ambiguous_run_id_text = str(ambiguous_run_id.get("text") or "")
        check(
            "ambiguous run_id is dropped and the hint asks for a full path",
            ambiguous_run_id.get("ok") is False
            and any(
                str(issue.get("reason")) == "unknown_call_id"
                for issue in (ambiguous_run_id.get("issues") or [])
            )
            and "`shared-run`" in ambiguous_run_id_text
            and "完整 run 目录路径" in ambiguous_run_id_text,
            f"issues={ambiguous_run_id.get('issues')}",
        )

        # Pure ref-alias helpers: ~ expansion, relative paths, backtest:: prefix,
        # and the narrow field fallback (a field that happens to equal a run
        # alias must not be rewritten; artifact refs stay untouched).
        sys.path.insert(0, str(ROOT / "worker"))
        import grounding_adapter as grounding_adapter  # noqa: PLC0415

        helper_root = WORK / "ref-helpers"
        helper_index = grounding_adapter._BacktestRefIndex((helper_root,))
        home_run = Path.home() / "vibe-ref-check" / "home-run"
        helper_index.add("call-home", str(home_run), "home-run")
        helper_index.add("call-rel", str(helper_root / "nested" / "rel-run"), "rel-run")
        home_ref, home_changed = grounding_adapter._rewrite_ref(
            "~/vibe-ref-check/home-run::sharpe", helper_index
        )
        relative_ref, relative_changed = grounding_adapter._rewrite_ref(
            "nested/rel-run::sharpe", helper_index
        )
        prefix_ref, prefix_changed = grounding_adapter._rewrite_ref(
            "backtest::rel-run::metrics.final_value", helper_index
        )
        check(
            "ref aliases normalize ~, relative paths and backtest:: prefix",
            home_changed
            and home_ref == "call-home::sharpe"
            and relative_changed
            and relative_ref == "call-rel::sharpe"
            and prefix_changed
            and prefix_ref == "call-rel::metrics.final_value",
            f"home={home_ref} relative={relative_ref} prefix={prefix_ref}",
        )
        narrow_ref, narrow_changed = grounding_adapter._rewrite_ref(
            "get_market_data::rel-run", helper_index
        )
        artifact_ref, artifact_changed = grounding_adapter._rewrite_ref(
            "rel-run/artifacts/target_positions.csv", helper_index
        )
        file_ref, file_changed = grounding_adapter._rewrite_ref(
            "rel-run::target_positions.csv", helper_index
        )
        check(
            "field-only and artifact refs are not rewritten",
            not narrow_changed
            and narrow_ref == "get_market_data::rel-run"
            and not artifact_changed
            and artifact_ref == "rel-run/artifacts/target_positions.csv"
            and not file_changed
            and file_ref == "rel-run::target_positions.csv",
            f"field={narrow_ref} artifact={artifact_ref} file={file_ref}",
        )

        # --- multi-source provenance + cross-symbol derived guidance ---
        # Reproduces the failure shape of a cross-checked A/H comparison:
        # another provider's quote is in the ledger but not cited by the draft's
        # declarations, so it must not poison every report_figures attempt.
        prov_session = "validate-provenance"
        worker.call(
            "grounding/create",
            {"session_id": prov_session, "user_message": "600941.SH 与 00941.HK 价差为什么这么大？"},
        )
        price_a = [
            {
                "trade_date": "2026-12-17T00:00:00",
                "open": 103.16,
                "high": 104.0,
                "low": 102.15,
                "close": 103.14,
                "volume": 102102.0,
            }
        ]
        price_h = [
            {
                "trade_date": "2026-12-17T00:00:00",
                "open": 77.55,
                "high": 77.7,
                "low": 77.2,
                "close": 77.35,
                "volume": 12244673.0,
            }
        ]
        price_fx = [
            {
                "trade_date": "2026-12-17T00:00:00",
                "open": 0.8565,
                "high": 0.8568,
                "low": 0.8563,
                "close": 0.856618,
                "volume": 0.0,
            }
        ]
        ingest_cases = [
            (
                "call-prov-a1",
                "get_market_data",
                {"codes": ["600941.SH", "00941.HK"], "source": "auto"},
                {
                    "600941.SH": price_a,
                    "00941.HK": price_h,
                    "_provenance": {
                        "600941.SH": {"source": "tencent", "quote_currency": "CNY"},
                        "00941.HK": {"source": "yahoo", "quote_currency": "HKD"},
                    },
                },
            ),
            (
                "call-prov-a2",
                "get_market_data",
                {"codes": ["600941.SH", "00941.HK"], "source": "eastmoney"},
                {
                    "600941.SH": price_a,
                    "00941.HK": price_h,
                    "_provenance": {
                        "600941.SH": {"source": "eastmoney", "quote_currency": "CNY"},
                        "00941.HK": {"source": "eastmoney", "quote_currency": "HKD"},
                    },
                },
            ),
            (
                "call-prov-a3",
                "get_market_data",
                {"codes": ["HKDCNY=X"], "source": "auto"},
                {
                    "HKDCNY=X": price_fx,
                    "_provenance": {"HKDCNY=X": {"source": "yahoo", "quote_currency": "CNY"}},
                },
            ),
            (
                "call-prov-a4",
                "financial_rigor",
                {"command": "calc", "expr": "(103.14/(77.35*0.856618)-1)*100"},
                {
                    "status": "ok",
                    "command": "calc",
                    "expr": "(103.14/(77.35*0.856618)-1)*100",
                    "result": 55.66092723417157,
                },
            ),
        ]
        for call_id, tool_name, arguments, payload in ingest_cases:
            worker.call(
                "grounding/ingest",
                {
                    "session_id": prov_session,
                    "name": tool_name,
                    "arguments": arguments,
                    "result": json.dumps(payload, ensure_ascii=False),
                    "call_id": call_id,
                    "success": True,
                },
            )
        missing_draft = (
            "中国移动A股（600941.SH）2026-12-17收盘价103.14元，"
            "H股（00941.HK）收报77.35港元。"
        )
        missing_figures = [
            "103.14 | observed | 600941.SH 2026-12-17 收盘，人民币 | call-prov-a1",
            "77.35 | observed | 00941.HK 2026-12-17 收盘，港元 | call-prov-a1",
        ]
        missing_sources = worker.call(
            "grounding/declare",
            {"session_id": prov_session, "figures": missing_figures, "draft": missing_draft},
        )
        missing_issue_list = missing_sources.get("issues") or []
        missing_sources_text = str(missing_sources.get("text") or "")
        check(
            "provenance names every missing referenced source (and drops unreferenced cross-check sources)",
            missing_sources.get("ok") is False
            and len(missing_issue_list) == 1
            and missing_issue_list[0].get("code") == "data_source_not_surfaced"
            and missing_issue_list[0].get("sources") == ["tencent", "yahoo"]
            and "data_source_not_surfaced" in missing_sources_text
            and "tencent（腾讯）" in missing_sources_text
            and "yahoo（雅虎）" in missing_sources_text
            and "eastmoney" not in missing_sources_text,
            f"issues={missing_issue_list} text={missing_sources_text[:300]}",
        )
        repeated = worker.call(
            "grounding/declare",
            {"session_id": prov_session, "figures": missing_figures, "draft": missing_draft},
        )
        repeated_text = str(repeated.get("text") or "")
        check(
            "repeated identical rejection triggers the retry guard",
            repeated.get("ok") is False
            and repeated.get("repeat") == 2
            and repeated.get("retry_guard") == "same_rejection_repeated"
            and "同一组校验问题已连续出现第 2 次" in repeated_text,
            f"repeat={repeated.get('repeat')} guard={repeated.get('retry_guard')}",
        )
        source_named_draft = (
            "中国移动A股（600941.SH）2026-12-17收盘价103.14元人民币（腾讯行情），"
            "H股（00941.HK）收报77.35港元（雅虎财经）。"
        )
        source_named = worker.call(
            "grounding/declare",
            {"session_id": prov_session, "figures": missing_figures, "draft": source_named_draft},
        )
        check(
            "unreferenced cross-check source no longer blocks an observed-price draft",
            source_named.get("ok") is True and not source_named.get("issues"),
            f"issues={source_named.get('issues')}",
        )
        eastmoney_figures = [
            "103.14 | observed | 600941.SH 2026-12-17 收盘，人民币 | call-prov-a2",
            "77.35 | observed | 00941.HK 2026-12-17 收盘，港元 | call-prov-a2",
        ]
        eastmoney_missing = worker.call(
            "grounding/declare",
            {"session_id": prov_session, "figures": eastmoney_figures, "draft": source_named_draft},
        )
        eastmoney_issues = eastmoney_missing.get("issues") or []
        eastmoney_text = str(eastmoney_missing.get("text") or "")
        check(
            "a source that backs a referenced declaration is still required",
            eastmoney_missing.get("ok") is False
            and len(eastmoney_issues) == 1
            and eastmoney_issues[0].get("sources") == ["eastmoney"]
            and "eastmoney（东方财富/东财）" in eastmoney_text,
            f"issues={eastmoney_issues}",
        )

        calc_base_figures = [
            "103.14 | observed | 600941.SH 2026-12-17 收盘，人民币 | call-prov-a1",
            "77.35 | observed | 00941.HK 2026-12-17 收盘，港元 | call-prov-a1",
            "0.856618 | observed | HKDCNY=X 2026-12-17 收盘，港元兑人民币 | call-prov-a3",
        ]
        cross_draft = (
            "中国移动A股（600941.SH）2026-12-17收盘价103.14元人民币（腾讯行情），"
            "H股（00941.HK）收报77.35港元（雅虎财经），当日港元兑人民币汇率0.856618"
            "（雅虎财经），A/H溢价55.66%。"
        )
        cross_derived = worker.call(
            "grounding/declare",
            {
                "session_id": prov_session,
                "figures": calc_base_figures
                + ["55.66% | derived | (103.14/(77.35*0.856618)-1)*100 | call-prov-a1, call-prov-a3"],
                "draft": cross_draft,
            },
        )
        cross_derived_issues = cross_derived.get("issues") or []
        cross_derived_text = str(cross_derived.get("text") or "")
        check(
            "cross-symbol derived failure carries the financial_rigor workaround hint",
            cross_derived.get("ok") is False
            and any(
                issue.get("reason") == "no_symbol" and issue.get("value") == "55.66%"
                for issue in cross_derived_issues
            )
            and "financial_rigor" in cross_derived_text
            and "call-id::result" in cross_derived_text,
            f"issues={cross_derived_issues}",
        )
        cross_fixed = worker.call(
            "grounding/declare",
            {
                "session_id": prov_session,
                "figures": calc_base_figures
                + ["55.66% | observed | financial_rigor calc 输出的 A/H 溢价 | call-prov-a4::result"],
                "draft": cross_draft,
            },
        )
        check(
            "calculated cross-symbol result declared observed from the calc call passes",
            cross_fixed.get("ok") is True and not cross_fixed.get("issues"),
            f"issues={cross_fixed.get('issues')}",
        )
        final_cross = worker.call(
            "grounding/validate",
            {"session_id": prov_session, "content": cross_draft},
        )
        check(
            "final validate keeps the narrowed provenance check",
            final_cross.get("valid") is True,
            f"issues={final_cross.get('issues')}",
        )
        feedback_lines = grounding_adapter._feedback_lines(
            [
                {
                    "code": "numeric_claim_conflict",
                    "value": f"{index}.00",
                    "reason": "no_evidence",
                    "message": f"{index}.00 has no evidence.",
                }
                for index in range(1, 31)
            ]
            + [
                {
                    "code": "data_source_not_surfaced",
                    "value": None,
                    "reason": "source_not_surfaced",
                    "sources": ["eastmoney"],
                    "message": "Price claims must name the actual data source: eastmoney.",
                }
            ]
        )
        check(
            "whole-draft provenance finding is listed before figure issues and survives truncation",
            len(feedback_lines) == 25
            and feedback_lines[0].startswith("- data_source_not_surfaced")
            and "eastmoney（东方财富/东财）" in feedback_lines[0]
            and "另有 7 处未展开" in feedback_lines[-1],
            f"first={feedback_lines[0]} last={feedback_lines[-1]}",
        )

        status = worker.call("grounding/status", {"session_id": session})
        check("status", status.get("ok") is True, f"tools={status.get('tool_results')}")

        reset = worker.call("grounding/reset", {"session_id": session})
        for extra_session in (
            ref_session,
            artifact_session,
            summary_session,
            conflict_session,
            prov_session,
        ):
            worker.call("grounding/reset", {"session_id": extra_session})
        check("reset", reset.get("existed") is True)
    finally:
        worker.close()
        shutil.rmtree(WORK, ignore_errors=True)

    passed = sum(1 for _, ok, _ in checks if ok)
    total = len(checks)
    print(f"\nRESULT: {'PASS' if passed == total else 'FAIL'} ({passed}/{total} checks, {time.time() - started:.1f}s)")
    return 0 if passed == total else 1


if __name__ == "__main__":
    sys.exit(main())
