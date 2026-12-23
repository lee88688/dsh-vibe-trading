#!/usr/bin/env python3
"""Validate the worker's grounding endpoints end to end.

Spawns the worker, creates a grounding session, feeds it a fabricated evidence
set and checks that:

1. a tool call with a symbol is blocked before ``search_symbol`` ran;
2. after ingesting a resolver result the symbol is locked;
3. a normal ``get_market_data`` call is then allowed;
4. an answer quoting a number with no evidence is rejected with a correction;
5. a truthful answer passes.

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

sys.path.insert(0, str(ROOT / "worker"))
import grounding_adapter  # noqa: E402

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



def _ingest_quote(
    worker: Worker,
    session_id: str,
    call_id: str,
    symbol: str,
    close: float,
    source: str,
    currency: str,
    *,
    open_: float | None = None,
    high: float | None = None,
    low: float | None = None,
) -> dict:
    """Ingest one synthetic observed quote into a grounding session."""
    bar_open = close if open_ is None else open_
    bar_high = max(close, bar_open) if high is None else high
    bar_low = min(close, bar_open) if low is None else low
    payload = {
        symbol: [
            {
                "trade_date": "2026-12-17T00:00:00",
                "open": bar_open,
                "high": bar_high,
                "low": bar_low,
                "close": close,
                "volume": 1000,
            }
        ],
        "_provenance": {symbol: {"source": source, "quote_currency": currency}},
    }
    return worker.call(
        "grounding/ingest",
        {
            "session_id": session_id,
            "name": "get_market_data",
            "arguments": {"codes": [symbol], "source": source},
            "result": json.dumps(payload, ensure_ascii=False),
            "call_id": call_id,
            "success": True,
        },
    )


def _issue_mentions(response: dict, needle: str) -> bool:
    return needle in json.dumps(response.get("issues") or [], ensure_ascii=False)


def _diagnostic_kinds(response: dict) -> list[str]:
    return [
        str(item.get("kind") or "")
        for item in (response.get("diagnostics") or [])
        if isinstance(item, dict)
    ]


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
            "fail-closed provenance names every observed price source",
            missing_sources.get("ok") is False
            and len(missing_issue_list) == 1
            and missing_issue_list[0].get("code") == "data_source_not_surfaced"
            and missing_issue_list[0].get("sources") == ["eastmoney", "tencent", "yahoo"]
            and "data_source_not_surfaced" in missing_sources_text
            and "tencent（腾讯）" in missing_sources_text
            and "yahoo（雅虎）" in missing_sources_text
            and "eastmoney（东方财富/东财）" in missing_sources_text,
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
        guard_text = repeated_text.split("同一组校验问题已连续出现", 1)[-1]
        check(
            "retry guard stops recommending calc results as observed",
            repeated.get("ok") is False
            and "financial_rigor" not in guard_text
            and "quantlib_call" not in guard_text
            and "call-id::result" not in guard_text
            and ("定性" in guard_text or "qualitative" in guard_text.lower())
            and ("不要" in guard_text or "不得" in guard_text or "do not" in guard_text.lower()),
            f"guard_text={guard_text[:500]}",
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
            "source_named_draft cannot hide the unreferenced eastmoney source (fail-closed)",
            source_named.get("ok") is False
            and any(
                issue.get("code") == "data_source_not_surfaced"
                and issue.get("sources") == ["eastmoney"]
                for issue in (source_named.get("issues") or [])
            )
            and "eastmoney（东方财富/东财）" in str(source_named.get("text") or ""),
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
            "cross-symbol derived failure refuses the calc-as-observed workaround",
            cross_derived.get("ok") is False
            and any(
                issue.get("reason") == "no_symbol" and issue.get("value") == "55.66%"
                for issue in cross_derived_issues
            )
            and "financial_rigor" not in cross_derived_text
            and "quantlib_call" not in cross_derived_text
            and "call-id::result" not in cross_derived_text
            and ("qualitative" in cross_derived_text.lower() or "定性" in cross_derived_text),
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
            "arithmetic calc result cannot be declared observed",
            cross_fixed.get("ok") is False
            and _issue_mentions(cross_fixed, "55.66")
            and "数字声明校验通过" not in str(cross_fixed.get("text") or ""),
            f"issues={cross_fixed.get('issues')}",
        )
        final_cross = worker.call(
            "grounding/validate",
            {"session_id": prov_session, "content": cross_draft},
        )
        check(
            "final validate rejects an arithmetic calc result declared observed",
            final_cross.get("valid") is False,
            f"valid={final_cross.get('valid')} issues={final_cross.get('issues')}",
        )

        # --- test-first regressions: arithmetic results & fail-closed provenance ---
        calc_session = "validate-arithmetic"
        worker.call(
            "grounding/create",
            {"session_id": calc_session, "user_message": "这个策略的预期回报率是多少？"},
        )
        worker.call(
            "grounding/ingest",
            {
                "session_id": calc_session,
                "name": "financial_rigor",
                "arguments": {"command": "calc", "expr": "4 * 100"},
                "result": json.dumps(
                    {"status": "ok", "command": "calc", "expr": "4 * 100", "result": 400},
                    ensure_ascii=False,
                ),
                "call_id": "call-calc-arb",
                "success": True,
            },
        )
        calc_decl = worker.call(
            "grounding/declare",
            {
                "session_id": calc_session,
                "figures": ["400% | observed | 计算结果 | call-calc-arb::result"],
                "draft": "预期回报率 400%。",
            },
        )
        check(
            "calc arithmetic result rejected as observed without evidence",
            calc_decl.get("ok") is False
            and _issue_mentions(calc_decl, "400")
            and "数字声明校验通过" not in str(calc_decl.get("text") or ""),
            f"issues={calc_decl.get('issues')}",
        )
        calc_final = worker.call(
            "grounding/validate", {"session_id": calc_session, "content": "预期回报率 400%。"}
        )
        check(
            "final validate rejects calc arithmetic result observed without evidence",
            calc_final.get("valid") is False and _issue_mentions(calc_final, "400"),
            f"valid={calc_final.get('valid')} issues={calc_final.get('issues')}",
        )

        calc_market_session = "validate-arithmetic-market"
        worker.call(
            "grounding/create",
            {"session_id": calc_market_session, "user_message": "600941.SH 与 00941.HK 比价"},
        )
        _ingest_quote(worker, calc_market_session, "call-calc-mkt-a", "600941.SH", 103.14, "tencent", "CNY")
        _ingest_quote(worker, calc_market_session, "call-calc-mkt-h", "00941.HK", 77.35, "yahoo", "HKD")
        calc_expr = "123.45 * 5.669"
        calc_result = 123.45 * 5.669
        worker.call(
            "grounding/ingest",
            {
                "session_id": calc_market_session,
                "name": "financial_rigor",
                "arguments": {"command": "calc", "expr": calc_expr},
                "result": json.dumps(
                    {"status": "ok", "command": "calc", "expr": calc_expr, "result": calc_result},
                    ensure_ascii=False,
                ),
                "call_id": "call-calc-arb-market",
                "success": True,
            },
        )
        calc_market_draft = (
            "600941.SH 收 103.14 元人民币（腾讯行情），00941.HK 收 77.35 港元（雅虎财经），"
            "H 股相当于 699.84 元人民币。"
        )
        calc_market_figures = [
            "103.14 | observed | A股收盘人民币 | call-calc-mkt-a",
            "77.35 | observed | H股收盘港元 | call-calc-mkt-h",
            "699.84 | observed | H股折算人民币：123.45 × 5.669 | call-calc-arb-market::result",
        ]
        calc_market_decl = worker.call(
            "grounding/declare",
            {
                "session_id": calc_market_session,
                "figures": calc_market_figures,
                "draft": calc_market_draft,
            },
        )
        check(
            "calc arithmetic result rejected as observed even with price evidence",
            calc_market_decl.get("ok") is False
            and _issue_mentions(calc_market_decl, "699")
            and "数字声明校验通过" not in str(calc_market_decl.get("text") or ""),
            f"issues={calc_market_decl.get('issues')}",
        )
        calc_market_final = worker.call(
            "grounding/validate",
            {"session_id": calc_market_session, "content": calc_market_draft},
        )
        check(
            "final validate rejects calc arithmetic observed with provenance satisfied",
            calc_market_final.get("valid") is False and _issue_mentions(calc_market_final, "699"),
            f"valid={calc_market_final.get('valid')} issues={calc_market_final.get('issues')}",
        )

        quantlib_session = "validate-quantlib-arithmetic"
        worker.call(
            "grounding/create",
            {"session_id": quantlib_session, "user_message": "组合 VaR 是多少？"},
        )
        worker.call(
            "grounding/ingest",
            {
                "session_id": quantlib_session,
                "name": "quantlib_call",
                "arguments": {
                    "action": "call",
                    "module": "risk",
                    "function": "historical_var",
                    "kwargs": {"returns": [0.01, -0.02, 0.005, -0.03, 0.015], "confidence": 0.95},
                },
                "result": json.dumps(
                    {"ok": True, "module": "risk", "function": "historical_var", "result": 0.03},
                    ensure_ascii=False,
                ),
                "call_id": "call-quantlib-arb",
                "success": True,
            },
        )
        quantlib_decl = worker.call(
            "grounding/declare",
            {
                "session_id": quantlib_session,
                "figures": ["3.00% | observed | VaR 工具输出 | call-quantlib-arb::result"],
                "draft": "组合 VaR 为 3.00%。",
            },
        )
        check(
            "quantlib arithmetic result rejected as observed",
            quantlib_decl.get("ok") is False
            and _issue_mentions(quantlib_decl, "3.00")
            and "数字声明校验通过" not in str(quantlib_decl.get("text") or ""),
            f"issues={quantlib_decl.get('issues')}",
        )
        quantlib_final = worker.call(
            "grounding/validate",
            {"session_id": quantlib_session, "content": "组合 VaR 为 3.00%。"},
        )
        check(
            "final validate rejects quantlib arithmetic result observed",
            quantlib_final.get("valid") is False and _issue_mentions(quantlib_final, "3.00"),
            f"valid={quantlib_final.get('valid')} issues={quantlib_final.get('issues')}",
        )

        undeclared_session = "validate-provenance-undeclared"
        worker.call(
            "grounding/create",
            {"session_id": undeclared_session, "user_message": "600941.SH 与 00941.HK 报价"},
        )
        _ingest_quote(worker, undeclared_session, "call-undec-a", "600941.SH", 103.14, "tencent", "CNY")
        _ingest_quote(worker, undeclared_session, "call-undec-h", "00941.HK", 77.35, "yahoo", "HKD")
        undeclared_figures = ["77.35 | observed | 00941.HK 收盘港元 | call-undec-h"]
        undeclared_draft = "600941.SH 收于 103.14。00941.HK 收于 77.35 港元（雅虎财经）。"
        undeclared = worker.call(
            "grounding/declare",
            {
                "session_id": undeclared_session,
                "figures": undeclared_figures,
                "draft": undeclared_draft,
            },
        )
        undeclared_issues = undeclared.get("issues") or []
        check(
            "undeclared second price keeps source and currency obligations",
            undeclared.get("ok") is False
            and any(
                issue.get("code") == "data_source_not_surfaced"
                and "tencent" in (issue.get("sources") or [])
                for issue in undeclared_issues
            )
            and any(
                issue.get("code") == "currency_not_surfaced"
                and "CNY" in (issue.get("currencies") or [])
                for issue in undeclared_issues
            ),
            f"issues={undeclared_issues}",
        )
        undeclared_final = worker.call(
            "grounding/validate",
            {"session_id": undeclared_session, "content": undeclared_draft},
        )
        undeclared_final_issues = undeclared_final.get("issues") or []
        check(
            "final validate keeps undeclared price source and currency obligations",
            undeclared_final.get("valid") is False
            and any(
                issue.get("code") == "data_source_not_surfaced"
                and "tencent" in (issue.get("sources") or [])
                for issue in undeclared_final_issues
            )
            and any(
                issue.get("code") == "currency_not_surfaced"
                and "CNY" in (issue.get("currencies") or [])
                for issue in undeclared_final_issues
            ),
            f"valid={undeclared_final.get('valid')} issues={undeclared_final_issues}",
        )
        currency_missing = worker.call(
            "grounding/declare",
            {
                "session_id": undeclared_session,
                "figures": undeclared_figures,
                "draft": "600941.SH 收于 103.14（腾讯行情）。00941.HK 收于 77.35 港元（雅虎财经）。",
            },
        )
        check(
            "undeclared price currency obligation survives when its source is named",
            currency_missing.get("ok") is False
            and any(
                issue.get("code") == "currency_not_surfaced"
                and "CNY" in (issue.get("currencies") or [])
                for issue in (currency_missing.get("issues") or [])
            ),
            f"issues={currency_missing.get('issues')}",
        )

        misattributed_session = "validate-provenance-misattributed"
        worker.call(
            "grounding/create",
            {"session_id": misattributed_session, "user_message": "600941.SH 最新价"},
        )
        _ingest_quote(worker, misattributed_session, "call-mis-t", "600941.SH", 103.14, "tencent", "CNY")
        _ingest_quote(worker, misattributed_session, "call-mis-e", "600941.SH", 103.0, "eastmoney", "CNY")
        misattributed_draft = "600941.SH 收于 103.14 元人民币（东方财富）。"
        misattributed = worker.call(
            "grounding/declare",
            {
                "session_id": misattributed_session,
                "figures": ["103.0 | observed | A股收盘另一笔 | call-mis-e"],
                "draft": misattributed_draft,
            },
        )
        check(
            "misattributed undeclared price keeps the actual provider requirement",
            misattributed.get("ok") is False
            and any(
                issue.get("code") == "data_source_not_surfaced"
                and "tencent" in (issue.get("sources") or [])
                for issue in (misattributed.get("issues") or [])
            ),
            f"issues={misattributed.get('issues')}",
        )
        misattributed_final = worker.call(
            "grounding/validate",
            {"session_id": misattributed_session, "content": misattributed_draft},
        )
        check(
            "final validate keeps misattributed price provider requirement",
            misattributed_final.get("valid") is False
            and any(
                issue.get("code") == "data_source_not_surfaced"
                and "tencent" in (issue.get("sources") or [])
                for issue in (misattributed_final.get("issues") or [])
            ),
            f"valid={misattributed_final.get('valid')} issues={misattributed_final.get('issues')}",
        )

        mixed_session = "validate-provenance-mixed-url"
        worker.call(
            "grounding/create",
            {"session_id": mixed_session, "user_message": "600941.SH 最新价"},
        )
        _ingest_quote(worker, mixed_session, "call-mix-t", "600941.SH", 103.14, "tencent", "CNY")
        _ingest_quote(worker, mixed_session, "call-mix-e", "600941.SH", 103.0, "eastmoney", "CNY")
        mixed_draft = "600941.SH 收于 103.14 元人民币（腾讯行情）。"
        mixed_figures = [
            "103.14 | observed | A股收盘 | call-mix-t",
            "103.0 | observed | 另一笔 | https://example.invalid/grounding-data",
        ]
        mixed_url = worker.call(
            "grounding/declare",
            {"session_id": mixed_session, "figures": mixed_figures, "draft": mixed_draft},
        )
        check(
            "mixed unresolvable URL ref does not drop eastmoney provenance",
            mixed_url.get("ok") is False
            and any(
                issue.get("code") == "data_source_not_surfaced"
                and "eastmoney" in (issue.get("sources") or [])
                for issue in (mixed_url.get("issues") or [])
            ),
            f"issues={mixed_url.get('issues')}",
        )
        mixed_url_final = worker.call(
            "grounding/validate", {"session_id": mixed_session, "content": mixed_draft}
        )
        check(
            "final validate keeps provenance for mixed unresolvable URL ref",
            mixed_url_final.get("valid") is False
            and any(
                issue.get("code") == "data_source_not_surfaced"
                and "eastmoney" in (issue.get("sources") or [])
                for issue in (mixed_url_final.get("issues") or [])
            ),
            f"valid={mixed_url_final.get('valid')} issues={mixed_url_final.get('issues')}",
        )

        mixed_field_session = "validate-provenance-mixed-field"
        worker.call(
            "grounding/create",
            {"session_id": mixed_field_session, "user_message": "600941.SH 与 AAPL.US"},
        )
        _ingest_quote(worker, mixed_field_session, "call-mixf-t", "600941.SH", 103.14, "tencent", "CNY")
        _ingest_quote(worker, mixed_field_session, "call-mixf-e", "600941.SH", 103.0, "eastmoney", "CNY")
        _ingest_quote(worker, mixed_field_session, "call-mixf-aapl", "AAPL.US", 200.0, "yahoo", "USD")
        mixed_field = worker.call(
            "grounding/declare",
            {
                "session_id": mixed_field_session,
                "figures": [
                    "200.00 | observed | 苹果收盘美元 | call-mixf-aapl",
                    "103.14 | observed | A股收盘 | call-mixf-t::volume",
                ],
                "draft": "AAPL.US 收于 200.00 美元（雅虎财经）。600941.SH 收于 103.14 元人民币（腾讯行情）。",
            },
        )
        check(
            "mixed non-price field ref keeps whole-draft provenance issue",
            any(
                issue.get("code") == "data_source_not_surfaced"
                and "eastmoney" in (issue.get("sources") or [])
                for issue in (mixed_field.get("issues") or [])
            ),
            f"issues={mixed_field.get('issues')}",
        )

        derived_approx_session = "validate-derived-approximate"
        worker.call(
            "grounding/create",
            {"session_id": derived_approx_session, "user_message": "600941.SH 两源价差"},
        )
        _ingest_quote(worker, derived_approx_session, "call-der-t", "600941.SH", 103.14, "tencent", "CNY")
        _ingest_quote(worker, derived_approx_session, "call-der-e", "600941.SH", 103.0, "eastmoney", "CNY")
        derived_approx_draft = "600941.SH 收于 103.0 元人民币（东方财富），两源价差 0.136%。"
        derived_approx = worker.call(
            "grounding/declare",
            {
                "session_id": derived_approx_session,
                "figures": [
                    "103.0 | observed | A股收盘东方财富 | call-der-e",
                    "0.136% | derived | (103.14/103.0-1)*100 | call-der-e",
                ],
                "draft": derived_approx_draft,
            },
        )
        check(
            "derived approximate operand cannot borrow only eastmoney provenance",
            derived_approx.get("ok") is False
            and any(
                issue.get("code") == "data_source_not_surfaced"
                and "tencent" in (issue.get("sources") or [])
                for issue in (derived_approx.get("issues") or [])
            ),
            f"issues={derived_approx.get('issues')}",
        )
        derived_approx_final = worker.call(
            "grounding/validate",
            {"session_id": derived_approx_session, "content": derived_approx_draft},
        )
        check(
            "final validate rejects derived approximate operand missing tencent",
            derived_approx_final.get("valid") is False
            and any(
                issue.get("code") == "data_source_not_surfaced"
                and "tencent" in (issue.get("sources") or [])
                for issue in (derived_approx_final.get("issues") or [])
            ),
            f"valid={derived_approx_final.get('valid')} issues={derived_approx_final.get('issues')}",
        )

        derived_broad_session = "validate-derived-broad-ref"
        worker.call(
            "grounding/create",
            {"session_id": derived_broad_session, "user_message": "600941.SH 两源价差"},
        )
        _ingest_quote(
            worker,
            derived_broad_session,
            "call-broad-t",
            "600941.SH",
            103.14,
            "tencent",
            "CNY",
            open_=100.0,
        )
        _ingest_quote(worker, derived_broad_session, "call-broad-e", "600941.SH", 103.0, "eastmoney", "CNY")
        derived_broad_draft = "600941.SH 腾讯行情收于 103.14 元人民币，另一源报 103.0 元，日内涨幅 3.14%。"
        derived_broad = worker.call(
            "grounding/declare",
            {
                "session_id": derived_broad_session,
                "figures": [
                    "100.00 | observed | 腾讯open | call-broad-t",
                    "103.14 | observed | 腾讯close | call-broad-t",
                    "3.14% | derived | (103.14/100-1)*100 | 600941.SH",
                ],
                "draft": derived_broad_draft,
            },
        )
        check(
            "derived broad symbol ref keeps non-declared provider provenance",
            derived_broad.get("ok") is False
            and any(
                issue.get("code") == "data_source_not_surfaced"
                and "eastmoney" in (issue.get("sources") or [])
                for issue in (derived_broad.get("issues") or [])
            ),
            f"issues={derived_broad.get('issues')}",
        )
        derived_broad_final = worker.call(
            "grounding/validate",
            {"session_id": derived_broad_session, "content": derived_broad_draft},
        )
        check(
            "final validate keeps derived broad-ref provider provenance",
            derived_broad_final.get("valid") is False
            and any(
                issue.get("code") == "data_source_not_surfaced"
                and "eastmoney" in (issue.get("sources") or [])
                for issue in (derived_broad_final.get("issues") or [])
            ),
            f"valid={derived_broad_final.get('valid')} issues={derived_broad_final.get('issues')}",
        )

        normal_session = "validate-normal-paths"
        worker.call(
            "grounding/create",
            {"session_id": normal_session, "user_message": "600941.SH 最新价"},
        )
        _ingest_quote(worker, normal_session, "call-normal-t", "600941.SH", 103.14, "tencent", "CNY")
        normal_draft = "600941.SH 收于 103.14 元人民币（腾讯行情）。"
        normal_decl = worker.call(
            "grounding/declare",
            {
                "session_id": normal_session,
                "figures": ["103.14 | observed | 600941.SH 收盘，人民币 | call-normal-t"],
                "draft": normal_draft,
            },
        )
        normal_final = worker.call(
            "grounding/validate", {"session_id": normal_session, "content": normal_draft}
        )
        check(
            "observed price with named source and currency still passes",
            normal_decl.get("ok") is True
            and not (normal_decl.get("issues") or [])
            and normal_final.get("valid") is True,
            f"declare={normal_decl.get('issues')} final={normal_final.get('issues')}",
        )

        derived_ok_session = "validate-derived-normal"
        worker.call(
            "grounding/create",
            {"session_id": derived_ok_session, "user_message": "600941.SH 两源价差"},
        )
        _ingest_quote(worker, derived_ok_session, "call-ok-t", "600941.SH", 103.14, "tencent", "CNY")
        _ingest_quote(worker, derived_ok_session, "call-ok-e", "600941.SH", 103.0, "eastmoney", "CNY")
        derived_ok_draft = "600941.SH 腾讯行情 103.14 元人民币，东方财富行情 103.0 元人民币，价差 0.136%。"
        derived_ok = worker.call(
            "grounding/declare",
            {
                "session_id": derived_ok_session,
                "figures": [
                    "103.14 | observed | A股收盘腾讯 | call-ok-t",
                    "103.0 | observed | A股收盘东方财富 | call-ok-e",
                    "0.136% | derived | (103.14/103.0-1)*100 | call-ok-t, call-ok-e",
                ],
                "draft": derived_ok_draft,
            },
        )
        derived_ok_final = worker.call(
            "grounding/validate", {"session_id": derived_ok_session, "content": derived_ok_draft}
        )
        check(
            "same-symbol derived over exact observed operands still passes",
            derived_ok.get("ok") is True
            and not (derived_ok.get("issues") or [])
            and derived_ok_final.get("valid") is True,
            f"declare={derived_ok.get('issues')} final={derived_ok_final.get('issues')}",
        )

        # --- a calculator can return four-digit decimals too: the dates
        # suppression rule must not hide a numeric-claim issue just because the
        # value looks like "1999.98" / "1296.29". This also blocks the original
        # red-team repro from sneaking through after calc evidence is removed.
        calc_date_session = "validate-arithmetic-date"
        worker.call(
            "grounding/create",
            {"session_id": calc_date_session, "user_message": "请给出一个目标价。"},
        )
        worker.call(
            "grounding/ingest",
            {
                "session_id": calc_date_session,
                "name": "financial_rigor",
                "arguments": {"command": "calc", "expr": "(1000 + 234.56) * 1.05"},
                "result": json.dumps(
                    {
                        "status": "ok",
                        "command": "calc",
                        "expr": "(1000 + 234.56) * 1.05",
                        "result": 1296.288,
                    },
                    ensure_ascii=False,
                ),
                "call_id": "call-calc-date",
                "success": True,
            },
        )
        date_draft = "该公司的目标价为 1296.29。"
        date_decl = worker.call(
            "grounding/declare",
            {
                "session_id": calc_date_session,
                "figures": ["1296.29 | observed | financial_rigor calc 输出 | call-calc-date::result"],
                "draft": date_draft,
            },
        )
        check(
            "date-shaped arithmetic result rejected as observed without a dates suppression",
            date_decl.get("ok") is False
            and _issue_mentions(date_decl, "1296.29")
            and not any(
                item.get("rule") == "dates" and item.get("value") == "1296.29"
                for item in (date_decl.get("suppressed") or [])
            ),
            f"declare={date_decl.get('issues')} suppressed={date_decl.get('suppressed')}",
        )
        date_final = worker.call(
            "grounding/validate", {"session_id": calc_date_session, "content": date_draft}
        )
        check(
            "final validate does not suppress a date-shaped arithmetic result",
            date_final.get("valid") is False and _issue_mentions(date_final, "1296.29"),
            f"valid={date_final.get('valid')} issues={date_final.get('issues')} suppressed={date_final.get('suppressed')}",
        )

        suppression_session = "validate-date-lookalike"
        worker.call(
            "grounding/create",
            {"session_id": suppression_session, "user_message": "请分析 600941.SH。"},
        )
        date_like = worker.call(
            "grounding/validate",
            {"session_id": suppression_session, "content": "600941.SH 目标价 1999.98 元人民币。"},
        )
        check(
            "date-like price is not suppressed by the non-financial dates rule",
            date_like.get("valid") is False and _issue_mentions(date_like, "1999.98"),
            f"valid={date_like.get('valid')} issues={date_like.get('issues')} suppressed={date_like.get('suppressed')}",
        )

        inline_code_session = "validate-inline-code-number"
        worker.call(
            "grounding/create",
            {"session_id": inline_code_session, "user_message": "请分析 AAPL.US 的最新价。"},
        )
        inline_code_draft = "AAPL.US 最新价为 `999.99` 美元。"
        inline_code_decl = worker.call(
            "grounding/declare",
            {
                "session_id": inline_code_session,
                "figures": ["999.99 | observed | AAPL.US 最新价 | call-missing-999::close"],
                "draft": inline_code_draft,
            },
        )
        check(
            "inline-code numeric claim is not suppressed by the code rule",
            inline_code_decl.get("ok") is False
            and _issue_mentions(inline_code_decl, "999.99")
            and not any(
                item.get("rule") == "code" and item.get("value") == "999.99"
                for item in (inline_code_decl.get("suppressed") or [])
            ),
            f"declare={inline_code_decl.get('issues')} suppressed={inline_code_decl.get('suppressed')}",
        )

        # An actually undeclared figure is reported as ``figure_undeclared``
        # (not numeric_claim_conflict). With another valid declaration present,
        # backticks must not hide that distinct finding either.
        inline_undeclared_session = "validate-inline-code-undeclared"
        worker.call(
            "grounding/create",
            {"session_id": inline_undeclared_session, "user_message": "请分析 AAPL.US 的最新价。"},
        )
        _ingest_quote(
            worker,
            inline_undeclared_session,
            "call-inline-code-quote",
            "AAPL.US",
            100.0,
            "yahoo",
            "USD",
        )
        inline_undeclared_draft = "AAPL.US 收盘价 100.00 美元（雅虎），另外是 `123.45` 美元。"
        inline_undeclared = worker.call(
            "grounding/declare",
            {
                "session_id": inline_undeclared_session,
                "figures": [
                    "100.00 | observed | AAPL.US 收盘价，雅虎，美元 | call-inline-code-quote",
                ],
                "draft": inline_undeclared_draft,
            },
        )
        inline_undeclared_issues = inline_undeclared.get("issues") or []
        check(
            "inline-code undeclared figure is not suppressed by the code rule",
            inline_undeclared.get("ok") is False
            and any(
                issue.get("code") == "figure_undeclared" and issue.get("value") == "123.45"
                for issue in inline_undeclared_issues
            )
            and not any(
                item.get("rule") == "code" and item.get("value") == "123.45"
                for item in (inline_undeclared.get("suppressed") or [])
            ),
            f"declare={inline_undeclared_issues} suppressed={inline_undeclared.get('suppressed')}",
        )
        # Symbol attribution is another numeric finding whose issue span can be
        # the whole line. Wrapping that whole line in backticks must not hide it.
        symbol_attr_session = "validate-inline-code-symbol-attr"
        worker.call(
            "grounding/create",
            {"session_id": symbol_attr_session, "user_message": "请分析 AAPL.US 的最新价。"},
        )
        _ingest_quote(
            worker,
            symbol_attr_session,
            "call-symbol-attr-quote",
            "AAPL.US",
            100.0,
            "yahoo",
            "USD",
            open_=101.0,
        )
        symbol_attr = worker.call(
            "grounding/declare",
            {
                "session_id": symbol_attr_session,
                "figures": [
                    "100.00 | observed | AAPL.US 收盘 | call-symbol-attr-quote",
                    "1% | derived | (101 - 100) / 100 | call-symbol-attr-quote",
                ],
                "draft": "AAPL.US 收盘 100.00 美元（雅虎）。\n`XYZ.US 1%`",
            },
        )
        symbol_attr_issues = symbol_attr.get("issues") or []
        check(
            "inline-code whole-line symbol attribution is not suppressed by the code rule",
            symbol_attr.get("ok") is False
            and any(issue.get("code") == "unsourced_symbol_figures" for issue in symbol_attr_issues)
            and not any(
                item.get("rule") == "code"
                for item in (symbol_attr.get("suppressed") or [])
            ),
            f"declare={symbol_attr_issues} suppressed={symbol_attr.get('suppressed')}",
        )
        fenced_session = "validate-fenced-code-exempt"
        worker.call(
            "grounding/create",
            {"session_id": fenced_session, "user_message": "请分析 AAPL.US 的最新价。"},
        )
        _ingest_quote(worker, fenced_session, "call-fenced-quote", "AAPL.US", 100.0, "yahoo", "USD")
        fenced_draft = "AAPL.US 收盘价 100.00 美元（雅虎）。\n```text\n123.45\n```"
        fenced = worker.call(
            "grounding/declare",
            {
                "session_id": fenced_session,
                "figures": ["100.00 | observed | AAPL.US 收盘价，雅虎，美元 | call-fenced-quote"],
                "draft": fenced_draft,
            },
        )
        fenced_start = fenced_draft.index("123.45")
        fenced_kept, fenced_suppressed = grounding_adapter._filter_issues(
            [
                {
                    "code": "figure_undeclared",
                    "value": "123.45",
                    "span": [fenced_start, fenced_start + len("123.45")],
                }
            ],
            fenced_draft,
            grounding_adapter.DEFAULT_IGNORE_RULES,
        )
        check(
            "fenced code still exempts non-financial numbers",
            fenced.get("ok") is True
            and not any(
                issue.get("value") == "123.45" for issue in (fenced.get("issues") or [])
            )
            and not fenced_kept
            and any(item.get("rule") == "code" for item in fenced_suppressed),
            f"declare={fenced.get('issues')} direct_kept={fenced_kept} direct_suppressed={fenced_suppressed}",
        )

        # A valid-month decimal is still a price, not a date. Only a dot-date
        # with a day is unambiguous enough to exempt; hyphen/slash year-month
        # forms remain dates.
        month_like_results = []
        for value in ("1999.12", "1500.10", "1000.05"):
            result = worker.call(
                "grounding/validate",
                {"session_id": suppression_session, "content": f"600941.SH 目标价 {value} 元人民币。"},
            )
            month_like_results.append((value, result))
        check(
            "valid-month decimal prices are not suppressed as dates",
            all(
                result.get("valid") is False
                and _issue_mentions(result, value)
                and not any(
                    item.get("rule") == "dates" and item.get("value") == value
                    for item in (result.get("suppressed") or [])
                )
                for value, result in month_like_results
            ),
            "; ".join(
                f"{value}: valid={result.get('valid')} issues={result.get('issues')} "
                f"suppressed={result.get('suppressed')}"
                for value, result in month_like_results
            ),
        )
        real_dates = "报告日期 2025-12-31，另一个日期 2024.10.15，报告期 2025-12。"
        real_date_rules = []
        for token in ("2025-12-31", "2024.10.15", "2025-12"):
            start = real_dates.index(token)
            real_date_rules.append(
                grounding_adapter._suppression_rule(
                    real_dates,
                    token,
                    start,
                    start + len(token),
                    grounding_adapter.DEFAULT_IGNORE_RULES,
                )
            )
        real_date_draft = "报告日期：2025-12-31，另一个日期 2024.10.15，报告期 2025-12。"
        real_date_result = worker.call(
            "grounding/validate", {"session_id": suppression_session, "content": real_date_draft}
        )
        check(
            "real calendar dates remain exempt from numeric claims",
            # Dotted year.month.day is also a version-shaped token; both rules
            # are non-financial exemptions and neither hides a price.
            all(rule in ("dates", "versions") for rule in real_date_rules)
            and real_date_result.get("valid") is True,
            f"rules={real_date_rules} valid={real_date_result.get('valid')} "
            f"issues={real_date_result.get('issues')} suppressed={real_date_result.get('suppressed')}",
        )
        mixed_complaint = worker.call(
            "grounding/validate",
            {
                "session_id": suppression_session,
                "content": "600941.SH 目标价 1999.98 元人民币，1999.12 元人民币。报告日期 2025-12-31。版本 v1.2.3，详见 https://example.com/reports/123.45。",
            },
        )
        mixed_correction = str(mixed_complaint.get("correction_prompt") or "")
        check(
            "correction prompt includes kept findings and omits suppressed dates/versions/URLs",
            "1999.98" in mixed_correction
            and "1999.12" in mixed_correction
            and "2025-12-31" not in mixed_correction
            and "1.2.3" not in mixed_correction
            and "123.45" not in mixed_correction,
            f"correction={mixed_correction[:500]}",
        )

        # financial_rigor is not only a calculator: its other commands also
        # echo caller-supplied numbers. Blocking only `calc` would leave this
        # path to observed price evidence open.
        rig_echo_session = "validate-financial-rigor-echo"
        worker.call(
            "grounding/create",
            {"session_id": rig_echo_session, "user_message": "Analyze AAPL.US."},
        )
        _ingest_quote(worker, rig_echo_session, "call-rig-quote", "AAPL.US", 100.0, "yahoo", "USD")
        worker.call(
            "grounding/ingest",
            {
                "session_id": rig_echo_session,
                "name": "financial_rigor",
                "arguments": {"command": "verify_valuation", "price": 123.45, "eps": 4.56},
                "result": json.dumps(
                    {
                        "status": "ok",
                        "command": "verify_valuation",
                        "price": 123.45,
                        "metrics": {"PE": 27.0714},
                    },
                    ensure_ascii=False,
                ),
                "call_id": "call-rig-echo",
                "success": True,
            },
        )
        rig_echo_draft = (
            "AAPL.US latest price is 123.45, sources yahoo and financial_rigor; quote currency USD."
        )
        rig_echo_decl = worker.call(
            "grounding/declare",
            {
                "session_id": rig_echo_session,
                "figures": ["123.45 | observed | latest price | call-rig-echo::price"],
                "draft": rig_echo_draft,
            },
        )
        check(
            "financial_rigor non-calc echo result rejected as observed",
            rig_echo_decl.get("ok") is False and _issue_mentions(rig_echo_decl, "123.45"),
            f"issues={rig_echo_decl.get('issues')}",
        )
        rig_echo_final = worker.call(
            "grounding/validate", {"session_id": rig_echo_session, "content": rig_echo_draft}
        )
        check(
            "final validate rejects financial_rigor non-calc echo result as observed",
            rig_echo_final.get("valid") is False and _issue_mentions(rig_echo_final, "123.45"),
            f"valid={rig_echo_final.get('valid')} issues={rig_echo_final.get('issues')}",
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

        # --- P0: rejection diagnostics + per-cluster retry guard -----------
        # These checks replay the failure shapes from session-44e00bf0 with
        # synthetic evidence. Diagnostics explain only; issue codes/reasons and
        # validity must stay exactly what upstream returned.
        diag_session = "validate-p0-diagnostics"
        worker.call(
            "grounding/create",
            {
                "session_id": diag_session,
                "user_message": "00696.HK 中国民航信息网络按14倍估值算股价",
            },
        )
        worker.call(
            "grounding/ingest",
            {
                "session_id": diag_session,
                "name": "get_stock_profile",
                "arguments": {"ticker": "00696.HK", "sections": ["key_stats"]},
                "result": json.dumps(
                    {
                        "ok": True,
                        "source": "yahoo",
                        "data": {
                            "ticker": "00696.HK",
                            "sections": {
                                "key_stats": {"trailingEps": 0.94, "forwardEps": 0.84}
                            },
                        },
                    },
                    ensure_ascii=False,
                ),
                "call_id": "call-diag-profile",
                "success": True,
            },
        )
        _ingest_quote(worker, diag_session, "call-diag-quote", "00696.HK", 9.165, "yahoo", "HKD")
        _ingest_quote(worker, diag_session, "call-diag-fx", "CNYHKD=X", 1.1684, "yahoo", "HKD")
        worker.call(
            "grounding/ingest",
            {
                "session_id": diag_session,
                "name": "get_market_data",
                "arguments": {"codes": ["00696.HK", "CNYHKD=X"], "source": "yahoo"},
                "result": json.dumps(
                    {
                        "00696.HK": [
                            {
                                "trade_date": "2026-12-23T00:00:00",
                                "open": 9.165,
                                "high": 9.185,
                                "low": 9.16,
                                "close": 9.185,
                                "volume": 1000,
                            }
                        ],
                        "CNYHKD=X": [
                            {
                                "trade_date": "2026-12-23T00:00:00",
                                "open": 1.1684,
                                "high": 1.1684,
                                "low": 1.1684,
                                "close": 1.1684,
                                "volume": 0,
                            }
                        ],
                        "_provenance": {
                            "00696.HK": {"source": "yahoo", "quote_currency": "HKD"},
                            "CNYHKD=X": {"source": "yahoo", "quote_currency": "HKD"},
                        },
                    },
                    ensure_ascii=False,
                ),
                "call_id": "call-diag-both",
                "success": True,
            },
        )

        observed_currency_draft = "00696.HK 的 trailingEps 为 0.94 港元计（雅虎财经）。"
        observed_currency = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": [
                    "0.94 | observed | trailingEps | call-diag-profile::data.sections.key_stats.trailingEps"
                ],
                "draft": observed_currency_draft,
            },
        )
        observed_currency_text = str(observed_currency.get("text") or "")
        check(
            "diagnostic explains non-price observed metric with adjacent currency without changing issue",
            observed_currency.get("ok") is False
            and _diagnostic_kinds(observed_currency) == ["non_price_metric_with_currency"]
            and any(
                issue.get("code") == "numeric_claim_conflict"
                and issue.get("reason") == "not_in_referenced_call"
                and str(issue.get("value")) == "0.94"
                for issue in (observed_currency.get("issues") or [])
            )
            and "trailingEps" in observed_currency_text
            and "确实存在" in observed_currency_text
            and "非价格财务指标" in observed_currency_text
            and "不要换 ref" in observed_currency_text,
            f"kinds={_diagnostic_kinds(observed_currency)} issues={observed_currency.get('issues')}",
        )

        derived_figures = [
            "14 | count | 目标市盈率倍数",
            "0.94 | observed | 雅虎财经 key_stats trailingEps（港元口径） | call-diag-profile::data.sections.key_stats.trailingEps",
            "13.16 | derived | 14 * 0.94 | call-diag-profile::data.sections.key_stats.trailingEps",
        ]
        derived_with_extra_issue_draft = (
            "目标市盈率倍数：14 倍。00696.HK 对应股价约 13.16 港元；参考数字 7.1234。"
        )
        derived_first = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": derived_figures,
                "draft": derived_with_extra_issue_draft,
            },
        )
        derived_draft = "目标市盈率倍数：14 倍。00696.HK 对应股价约 13.16 港元（雅虎财经）。"
        derived_second = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": derived_figures,
                "draft": derived_draft,
            },
        )
        derived_second_text = str(derived_second.get("text") or "")
        check(
            "diagnostic explains formula anchored only to non-price metrics and keeps upstream reason",
            derived_first.get("ok") is False
            and _diagnostic_kinds(derived_first) == ["derived_from_non_price_metric"]
            and any(
                issue.get("code") == "numeric_claim_conflict"
                and issue.get("reason") == "formula_not_anchored"
                and str(issue.get("value")) == "13.16"
                for issue in (derived_first.get("issues") or [])
            )
            and any(
                str(issue.get("value")) == "7.1234"
                for issue in (derived_first.get("issues") or [])
            )
            and "trailingEps" in str(derived_first.get("text") or "")
            and "非价格财务指标" in str(derived_first.get("text") or ""),
            f"kinds={_diagnostic_kinds(derived_first)} issues={derived_first.get('issues')}",
        )
        check(
            "retry guard keeps counting root cluster after unrelated provenance issue is fixed",
            derived_second.get("ok") is False
            and not any(
                str(issue.get("value")) == "7.1234"
                for issue in (derived_second.get("issues") or [])
            )
            and derived_second.get("repeat") == 2
            and derived_second.get("retry_guard") == "same_rejection_repeated"
            and derived_second.get("retry_guard_stage") == "stop_retrying"
            and "仍未修复的根因" in derived_second_text
            and "删除该带币种的派生目标价/每股金额" in derived_second_text
            and "不要改写成无币种数字" in derived_second_text
            and "必须删除或改定性的未通过数字：13.16" in derived_second_text,
            f"repeat={derived_second.get('repeat')} stage={derived_second.get('retry_guard_stage')} "
            f"issues={derived_second.get('issues')}",
        )

        derived_plain_ref_figures = [
            "14 | count | 目标市盈率倍数",
            "0.94 | observed | 雅虎财经 key_stats trailingEps（港元口径） | call-diag-profile",
            "13.16 | derived | 14 * 0.94 | call-diag-profile",
        ]
        derived_third = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": derived_plain_ref_figures,
                "draft": derived_draft,
            },
        )
        derived_third_text = str(derived_third.get("text") or "")
        check(
            "retry guard cluster survives ref-form changes and escalates on third failure",
            derived_third.get("ok") is False
            and derived_third.get("repeat") == 3
            and derived_third.get("retry_guard_stage") == "remove_or_qualify"
            and "停止继续试探" in derived_third_text
            and "删除仍未通过的数字" in derived_third_text,
            f"repeat={derived_third.get('repeat')} stage={derived_third.get('retry_guard_stage')} "
            f"text={derived_third_text[-400:]}",
        )

        derived_final = worker.call(
            "grounding/validate",
            {"session_id": diag_session, "content": derived_draft},
        )
        derived_final_correction = str(derived_final.get("correction_prompt") or "")
        check(
            "final validate carries diagnostic text into correction prompt without changing validity",
            derived_final.get("valid") is False
            and _diagnostic_kinds(derived_final) == ["derived_from_non_price_metric"]
            and any(
                issue.get("reason") == "formula_not_anchored"
                for issue in (derived_final.get("issues") or [])
            )
            and "补充诊断" in derived_final_correction
            and "非价格财务指标" in derived_final_correction
            and "删除该带币种的派生目标价" in derived_final_correction
            and "不要把它改写成无币种数字" in derived_final_correction,
            f"valid={derived_final.get('valid')} kinds={_diagnostic_kinds(derived_final)} "
            f"issues={[i.get('reason') for i in (derived_final.get('issues') or [])]} "
            f"correction_tail={derived_final_correction[-700:]}",
        )

        recovered = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": [
                    "0.94 | observed | trailingEps | call-diag-profile::data.sections.key_stats.trailingEps"
                ],
                "draft": "00696.HK 的 trailingEps 为 0.94（港元口径，雅虎财经）。",
            },
        )
        derived_again = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": derived_figures,
                "draft": derived_draft,
            },
        )
        check(
            "valid declaration clears root-cluster retry state",
            recovered.get("ok") is True
            and derived_again.get("ok") is False
            and derived_again.get("repeat", 1) == 1
            and "retry_guard" not in derived_again,
            f"recovered={recovered.get('ok')} repeat={derived_again.get('repeat')} "
            f"guard={derived_again.get('retry_guard')}",
        )

        other_symbol_draft = "00696.HK 同日汇率为 1.1684（雅虎财经）。"
        other_symbol = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": ["1.1684 | observed | CNYHKD 收盘 | call-diag-both"],
                "draft": other_symbol_draft,
            },
        )
        other_symbol_text = str(other_symbol.get("text") or "")
        check(
            "diagnostic explains observed value attributed to the wrong symbol",
            other_symbol.get("ok") is False
            and _diagnostic_kinds(other_symbol) == ["value_belongs_to_other_symbol"]
            and any(
                issue.get("reason") == "not_in_referenced_call"
                and str(issue.get("value")) == "1.1684"
                for issue in (other_symbol.get("issues") or [])
            )
            and "CNYHKD=X" in other_symbol_text
            and "不属于当前被归到的 `00696.HK`" in other_symbol_text
            and "不要重新取数" in other_symbol_text,
            f"kinds={_diagnostic_kinds(other_symbol)} issues={other_symbol.get('issues')}",
        )

        cross_draft = "目标市盈率倍数：14 倍。00696.HK 目标价约 13.74 港元（雅虎财经）。"
        cross_currency = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": [
                    "14 | count | 目标市盈率倍数",
                    "13.74 | proposed | 14 * 0.84 * 1.1684 | call-diag-profile::data.sections.key_stats.forwardEps, call-diag-fx::close",
                ],
                "draft": cross_draft,
            },
        )
        cross_text = str(cross_currency.get("text") or "")
        check(
            "diagnostic explains cross-currency proposed target and refuses role workaround",
            cross_currency.get("ok") is False
            and _diagnostic_kinds(cross_currency) == ["cross_currency_target"]
            and any(
                issue.get("reason") == "outside_observed_range"
                and str(issue.get("value")) == "13.74"
                for issue in (cross_currency.get("issues") or [])
            )
            and "CNYHKD=X" in cross_text
            and "改标 `proposed` 也不能绕过" in cross_text
            and "不要重取数据" in cross_text,
            f"kinds={_diagnostic_kinds(cross_currency)} issues={cross_currency.get('issues')}",
        )

        cross_derived = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": [
                    "14 | count | 目标市盈率倍数",
                    "13.74 | derived | 14 * 0.84 * 1.1684 | call-diag-profile::data.sections.key_stats.forwardEps, call-diag-fx::close",
                ],
                "draft": cross_draft,
            },
        )
        cross_derived_text = str(cross_derived.get("text") or "")
        check(
            "cross-currency derived formula is diagnosed as cross-currency, not as a missing ref",
            cross_derived.get("ok") is False
            and _diagnostic_kinds(cross_derived) == ["cross_currency_target"]
            and "CNYHKD=X" in cross_derived_text
            and "跨币种" in cross_derived_text
            and "只保留" not in cross_derived_text
            and "不要改写成无币种数字" not in cross_derived_text,
            f"kinds={_diagnostic_kinds(cross_derived)} issues={cross_derived.get('issues')}",
        )

        path_draft = "00696.HK 收盘价为 9.165 港元（雅虎财经）。"
        quote_path = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": [
                    "9.165 | observed | 00696.HK 收盘 | call-diag-quote::00696.HK.data[8].close"
                ],
                "draft": path_draft,
            },
        )
        quote_path_text = str(quote_path.get("text") or "")
        check(
            "diagnostic explains unsupported get_market_data row-level ref",
            quote_path.get("ok") is False
            and _diagnostic_kinds(quote_path) == ["unsupported_quote_path_ref"]
            and any(
                issue.get("reason") == "not_in_referenced_call"
                and str(issue.get("value")) == "9.165"
                for issue in (quote_path.get("issues") or [])
            )
            and "get_market_data" in quote_path_text
            and "call-diag-quote::close" in quote_path_text
            and "不支持" in quote_path_text,
            f"kinds={_diagnostic_kinds(quote_path)} issues={quote_path.get('issues')}",
        )

        mismatch_draft = (
            "目标市盈率倍数：14 倍。00696.HK 对应每股价值约 13.50（港元口径，雅虎财经）。"
        )
        arithmetic_mismatch = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": [
                    "14 | count | 目标市盈率倍数",
                    "0.94 | observed | 雅虎财经 key_stats trailingEps（港元口径） | call-diag-profile::data.sections.key_stats.trailingEps",
                    "13.50 | derived | 14 * 0.94 | call-diag-profile::data.sections.key_stats.trailingEps",
                ],
                "draft": mismatch_draft,
            },
        )
        check(
            "diagnostics stay silent on genuine arithmetic mismatch",
            arithmetic_mismatch.get("ok") is False
            and not _diagnostic_kinds(arithmetic_mismatch)
            and any(
                issue.get("reason") == "derivation_result_mismatch"
                and str(issue.get("value")) == "13.50"
                for issue in (arithmetic_mismatch.get("issues") or [])
            ),
            f"kinds={_diagnostic_kinds(arithmetic_mismatch)} issues={arithmetic_mismatch.get('issues')}",
        )

        precision = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": [
                    "0.941 | observed | trailingEps | call-diag-profile::data.sections.key_stats.trailingEps"
                ],
                "draft": "00696.HK 的 trailingEps 为 0.941 港元计（雅虎财经）。",
            },
        )
        check(
            "diagnostic does not claim an observed metric exists when precision differs",
            precision.get("ok") is False
            and not _diagnostic_kinds(precision)
            and any(
                issue.get("reason") == "not_in_referenced_call"
                and str(issue.get("value")) == "0.941"
                for issue in (precision.get("issues") or [])
            ),
            f"kinds={_diagnostic_kinds(precision)} issues={precision.get('issues')}",
        )

        mixed_formula = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": [
                    "8.62 | derived | 9.165 * 0.94 | call-diag-quote, call-diag-profile::data.sections.key_stats.trailingEps"
                ],
                "draft": "00696.HK 估值 8.62 港元（雅虎财经）。",
            },
        )
        additive_formula = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": [
                    "10.11 | derived | 9.165 + 0.94 | call-diag-quote, call-diag-profile::data.sections.key_stats.trailingEps"
                ],
                "draft": "00696.HK 合计 10.11 港元（雅虎财经）。",
            },
        )
        check(
            "diagnostic fires for mixed price×EPS and price+EPS rejection reasons",
            mixed_formula.get("ok") is False
            and additive_formula.get("ok") is False
            and _diagnostic_kinds(mixed_formula) == ["derived_from_non_price_metric"]
            and _diagnostic_kinds(additive_formula) == ["derived_from_non_price_metric"]
            and any(
                issue.get("reason") == "operand_not_observed"
                for issue in (mixed_formula.get("issues") or [])
            )
            and any(
                issue.get("reason") == "additive_operand_not_observed"
                for issue in (additive_formula.get("issues") or [])
            ),
            f"mixed={_diagnostic_kinds(mixed_formula)}/{mixed_formula.get('issues')} "
            f"additive={_diagnostic_kinds(additive_formula)}/{additive_formula.get('issues')}",
        )

        partial_formula = worker.call(
            "grounding/declare",
            {
                "session_id": diag_session,
                "figures": [
                    "14 | count | 目标市盈率倍数",
                    "15.37 | derived | 14 * 0.94 * 1.1683 | call-diag-profile::data.sections.key_stats.trailingEps",
                ],
                "draft": "目标市盈率倍数：14 倍。00696.HK 对应目标价约 15.37 港元（雅虎财经）。",
            },
        )
        partial_text = str(partial_formula.get("text") or "")
        check(
            "mixed formula with an unobserved operand is diagnosed as partial, not exclusive",
            partial_formula.get("ok") is False
            and _diagnostic_kinds(partial_formula) == ["derived_from_non_price_metric"]
            and "至少一个阻塞原因" in partial_text
            and "1.1683" in partial_text
            and "已确认原因" not in partial_text
            and "修正提示" in partial_text,
            f"kinds={_diagnostic_kinds(partial_formula)} text={partial_text[-600:]}",
        )

        no_quote_session = "validate-p0-no-quote"
        worker.call(
            "grounding/create",
            {
                "session_id": no_quote_session,
                "user_message": "00696.HK 按14倍估值算每股价值",
            },
        )
        worker.call(
            "grounding/ingest",
            {
                "session_id": no_quote_session,
                "name": "get_stock_profile",
                "arguments": {"ticker": "00696.HK", "sections": ["key_stats"]},
                "result": json.dumps(
                    {
                        "ok": True,
                        "source": "yahoo",
                        "data": {
                            "ticker": "00696.HK",
                            "sections": {"key_stats": {"trailingEps": 0.94}},
                        },
                    },
                    ensure_ascii=False,
                ),
                "call_id": "call-no-quote-profile",
                "success": True,
            },
        )
        no_quote = worker.call(
            "grounding/declare",
            {
                "session_id": no_quote_session,
                "figures": [
                    "14 | count | 目标市盈率倍数",
                    "13.16 | derived | 14 * 0.94 | call-no-quote-profile::data.sections.key_stats.trailingEps",
                ],
                "draft": "目标市盈率倍数：14 倍。00696.HK 对应目标价约 13.16 港元。",
            },
        )
        check(
            "non-price anchor diagnostic also fires for no_evidence when no quote exists",
            no_quote.get("ok") is False
            and _diagnostic_kinds(no_quote) == ["derived_from_non_price_metric"]
            and any(
                issue.get("reason") == "no_evidence"
                and str(issue.get("value")) == "13.16"
                for issue in (no_quote.get("issues") or [])
            )
            and "不是 ref 写错" in str(no_quote.get("text") or ""),
            f"kinds={_diagnostic_kinds(no_quote)} issues={no_quote.get('issues')}",
        )

        alias_session = "validate-p0-tool-ref"
        worker.call(
            "grounding/create",
            {
                "session_id": alias_session,
                "user_message": "00696.HK 按14倍估值算股价",
            },
        )
        worker.call(
            "grounding/ingest",
            {
                "session_id": alias_session,
                "name": "get_stock_profile",
                "arguments": {"ticker": "00696.HK", "sections": ["key_stats"]},
                "result": json.dumps(
                    {
                        "ok": True,
                        "source": "yahoo",
                        "data": {
                            "ticker": "00696.HK",
                            "sections": {"key_stats": {"trailingEps": 0.94}},
                        },
                    },
                    ensure_ascii=False,
                ),
                "call_id": "call-alias-profile",
                "success": True,
            },
        )
        _ingest_quote(worker, alias_session, "call-alias-quote", "00696.HK", 9.165, "yahoo", "HKD")
        alias_call_figures = [
            "14 | count | 目标市盈率倍数",
            "0.94 | observed | trailingEps | call-alias-profile::data.sections.key_stats.trailingEps",
            "13.16 | derived | 14 * 0.94 | call-alias-profile::data.sections.key_stats.trailingEps",
        ]
        alias_draft = "目标市盈率倍数：14 倍。00696.HK 对应股价约 13.16 港元（雅虎财经）。"
        alias_first = worker.call(
            "grounding/declare",
            {"session_id": alias_session, "figures": alias_call_figures, "draft": alias_draft},
        )
        alias_second = worker.call(
            "grounding/declare",
            {"session_id": alias_session, "figures": alias_call_figures, "draft": alias_draft},
        )
        alias_tool_figures = [
            "14 | count | 目标市盈率倍数",
            "0.94 | observed | trailingEps | get_stock_profile",
            "13.16 | derived | 14 * 0.94 | get_stock_profile",
        ]
        alias_third = worker.call(
            "grounding/declare",
            {"session_id": alias_session, "figures": alias_tool_figures, "draft": alias_draft},
        )
        check(
            "diagnostic and cluster survive switching ref from call id to tool name",
            alias_first.get("ok") is False
            and _diagnostic_kinds(alias_first) == ["derived_from_non_price_metric"]
            and alias_second.get("repeat") == 2
            and alias_third.get("ok") is False
            and _diagnostic_kinds(alias_third) == ["derived_from_non_price_metric"]
            and alias_third.get("repeat") == 3
            and alias_third.get("retry_guard_stage") == "remove_or_qualify"
            and "补充诊断" in str(alias_third.get("text") or ""),
            f"first={_diagnostic_kinds(alias_first)} second={alias_second.get('repeat')} "
            f"third={_diagnostic_kinds(alias_third)}/{alias_third.get('repeat')}/"
            f"{alias_third.get('retry_guard_stage')}",
        )

        symbol_ref_session = "validate-p0-symbol-ref"
        worker.call(
            "grounding/create",
            {
                "session_id": symbol_ref_session,
                "user_message": "00696.HK 按14倍估值算股价",
            },
        )
        worker.call(
            "grounding/ingest",
            {
                "session_id": symbol_ref_session,
                "name": "get_stock_profile",
                "arguments": {"ticker": "00696.HK", "sections": ["key_stats"]},
                "result": json.dumps(
                    {
                        "ok": True,
                        "source": "yahoo",
                        "data": {
                            "ticker": "00696.HK",
                            "sections": {"key_stats": {"trailingEps": 0.94}},
                        },
                    },
                    ensure_ascii=False,
                ),
                "call_id": "call-symbol-profile",
                "success": True,
            },
        )
        _ingest_quote(worker, symbol_ref_session, "call-symbol-fx", "CNYHKD=X", 1.1684, "yahoo", "HKD")
        symbol_ref = worker.call(
            "grounding/declare",
            {
                "session_id": symbol_ref_session,
                "figures": [
                    "14 | count | 目标市盈率倍数",
                    "0.94 | observed | trailingEps | call-symbol-profile::data.sections.key_stats.trailingEps",
                    "13.16 | derived | 14 * 0.94 | 00696.HK",
                ],
                "draft": "数据来源：雅虎财经（港元）。00696.HK 的 2025 年 EPS 为 0.94，14 倍对应每股价值约 13.16。",
            },
        )
        symbol_ref_text = str(symbol_ref.get("text") or "")
        check(
            "using a ticker symbol as ref is diagnosed as an invalid reference",
            symbol_ref.get("ok") is False
            and _diagnostic_kinds(symbol_ref) == ["symbol_used_as_ref"]
            and "不是本会话工具的 call id" in symbol_ref_text
            and "删除该目标/合并金额" in symbol_ref_text,
            f"kinds={_diagnostic_kinds(symbol_ref)} issues={symbol_ref.get('issues')}",
        )

        from types import SimpleNamespace

        unattributed_ledger = SimpleNamespace(
            _evidence=[
                SimpleNamespace(
                    call_id="call-aapl-quote",
                    tool="get_market_data",
                    symbol="AAPL.US",
                    field="close",
                    value=200.0,
                    status="observed",
                    currency="USD",
                    source="yahoo",
                ),
                SimpleNamespace(
                    call_id="call-msft-quote",
                    tool="get_market_data",
                    symbol="MSFT.US",
                    field="close",
                    value=180.0,
                    status="observed",
                    currency="USD",
                    source="yahoo",
                ),
            ]
        )
        unattributed_diags = grounding_adapter._rejection_diagnostics(
            unattributed_ledger,
            ["14 | count | 目标市盈率倍数", "13.16 | derived | 14 * 0.94 | call-aapl-quote"],
            "AAPL.US 与 MSFT.US 对照。\n\n| 口径 | EPS | 14倍对应每股价值 |\n|---|---|---|\n| 2025年报 | 0.94 | 13.16 |",
            [
                {
                    "code": "numeric_claim_conflict",
                    "value": "13.16",
                    "role": "derived",
                    "symbol": None,
                    "reason": "no_symbol",
                }
            ],
        )
        check(
            "unattributed table target in a multi-symbol session is diagnosed safely",
            [item.get("kind") for item in unattributed_diags] == ["unattributed_multi_symbol"]
            and "AAPL.US" in str(unattributed_diags[0].get("message") or "")
            and "MSFT.US" in str(unattributed_diags[0].get("message") or "")
            and "删除该派生/合并结果" in str(unattributed_diags[0].get("message") or ""),
            f"diags={unattributed_diags}",
        )

        multi_session = "validate-p0-multi-symbol"
        worker.call(
            "grounding/create",
            {
                "session_id": multi_session,
                "user_message": "AAPL.US 与 MSFT.US 比价",
            },
        )
        _ingest_quote(worker, multi_session, "call-multi-aapl", "AAPL.US", 100.0, "yahoo", "USD")
        _ingest_quote(worker, multi_session, "call-multi-msft", "MSFT.US", 98.8, "yahoo", "USD")
        multi_symbol = worker.call(
            "grounding/declare",
            {
                "session_id": multi_session,
                "figures": [
                    "1.20 | derived | 100 - 98.8 | call-multi-aapl, call-multi-msft"
                ],
                "draft": "AAPL.US 与可比公司价差约 1.20 美元（雅虎财经）。",
            },
        )
        multi_symbol_text = str(multi_symbol.get("text") or "")
        check(
            "same-currency multi-symbol formula is diagnosed as multi-symbol, not cross-currency",
            multi_symbol.get("ok") is False
            and _diagnostic_kinds(multi_symbol) == ["multi_symbol_derived"]
            and "跨标的" in multi_symbol_text
            and "跨币种" not in multi_symbol_text
            and "港元/外币目标价" not in multi_symbol_text,
            f"kinds={_diagnostic_kinds(multi_symbol)} issues={multi_symbol.get('issues')}",
        )

        original_diagnostics = grounding_adapter._rejection_diagnostics
        try:
            def _boom(*_args, **_kwargs):
                raise RuntimeError("private helper drift")

            grounding_adapter._rejection_diagnostics = _boom
            safe_diags = grounding_adapter._safe_rejection_diagnostics(
                None, [], "", [{"code": "numeric_claim_conflict"}]
            )
        finally:
            grounding_adapter._rejection_diagnostics = original_diagnostics
        eight_diags = [
            {
                "kind": "k",
                "value": str(index),
                "cluster": f"c{index}",
                "message": f"message-{index}",
                "action": "act",
            }
            for index in range(8)
        ]
        check(
            "diagnostics are fail-safe and display truncation reports hidden clusters",
            safe_diags == []
            and len(grounding_adapter._diagnostic_payload(eight_diags)) == 6
            and "另有 2 类根因未展开"
            in grounding_adapter._diagnostic_text(eight_diags),
            f"safe={safe_diags} payload={len(grounding_adapter._diagnostic_payload(eight_diags))}",
        )

        status = worker.call("grounding/status", {"session_id": session})
        check("status", status.get("ok") is True, f"tools={status.get('tool_results')}")

        reset = worker.call("grounding/reset", {"session_id": session})
        check("reset", reset.get("existed") is True)
        for extra_session in (
            ref_session,
            artifact_session,
            summary_session,
            conflict_session,
            prov_session,
            diag_session,
            multi_session,
            no_quote_session,
            alias_session,
            symbol_ref_session,
        ):
            worker.call("grounding/reset", {"session_id": extra_session})
    finally:
        worker.close()
        shutil.rmtree(WORK, ignore_errors=True)

    passed = sum(1 for _, ok, _ in checks if ok)
    total = len(checks)
    print(f"\nRESULT: {'PASS' if passed == total else 'FAIL'} ({passed}/{total} checks, {time.time() - started:.1f}s)")
    return 0 if passed == total else 1


if __name__ == "__main__":
    sys.exit(main())
