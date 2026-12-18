"""Adapter exposing Vibe-Trading's grounding gate over the worker's JSON-RPC.

Vibe-Trading's number discipline lives in ``src.agent.grounding``: a run-scoped
evidence ledger, an identity state machine, a ``figures`` declaration protocol
and a final-answer validator. That package is pure stdlib and deliberately free
of provider/tool-registry dependencies, so the worker can import it directly.

DSH cannot rewrite an assistant message once it is committed, so the plugin
moves the ``figures`` declaration out of the answer text and into a tool call
(``report_figures``). This adapter owns both halves of that contract:

* ``grounding/declare``  — validate + store declarations, and (when a draft is
  supplied) run the full VT validator against ``draft + synthesized block`` so
  the model learns about problems before it emits the answer.
* ``grounding/validate`` — re-run the validator on the final answer with the
  stored declarations appended, and reject a final answer that drifted from the
  validated draft.

Issues that clearly concern non-financial numbers (URLs, paths, code, version
strings, dates, section numbers, ids) are suppressed according to configurable
rules and reported back as ``suppressed`` entries for the audit trail.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any, Mapping, Sequence

ROLES = ("observed", "derived", "proposed", "cited", "count")

DEFAULT_BLOCK_LANGUAGE = "figures"

# Mirrors ``src.agent.grounding.evidence._PRICE_FIELDS`` in the pinned
# vibe-trading-ai release. Only these observed fields feed VT's price
# provenance checks; keeping our narrowing in the same scope avoids demanding
# provider names for financial-statement or other non-price evidence.
_PRICE_FIELDS = frozenset({"open", "high", "low", "close", "adj_close", "price"})
_PROVENANCE_CODES = frozenset({"data_source_not_surfaced", "currency_not_surfaced"})
_FEEDBACK_ISSUE_LIMIT = 24
_DECLARED_CLOSE_TOLERANCE = 0.005

DEFAULT_IGNORE_RULES: dict[str, Any] = {
    "urls": True,
    "paths": True,
    "code": True,
    "versions": True,
    "dates": True,
    "sections": True,
    "ids": True,
    "extra": [],
}

_URL_RE = re.compile(r"(?:https?|ftp|file)://[^\s\"'）)】]+")
_WIN_PATH_RE = re.compile(r"[A-Za-z]:\\[^\s\"'）)】]+")
_POSIX_PATH_RE = re.compile(r"(?:(?<=^)|(?<=[\s(\"'`]))(?:/[A-Za-z0-9._-]+){2,}")
_FENCE_RE = re.compile(r"(```|~~~).*?\1", re.DOTALL)
_INLINE_CODE_RE = re.compile(r"`[^`\n]+`")
_VERSION_RE = re.compile(r"^v?\d+(?:\.\d+){2,}(?:[-+][0-9A-Za-z.-]+)?$")
_DATE_RE = re.compile(r"^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$")
_TIME_RE = re.compile(r"^\d{1,2}:\d{2}(?::\d{2})?$")
_UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_HEX_RE = re.compile(r"^[0-9a-fA-F]{8,}$")
_VERSION_TOKEN_RE = re.compile(r"v?\d+(?:\.\d+){2,}(?:[-+][0-9A-Za-z.-]+)?")
_DATE_TOKEN_RE = re.compile(r"\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?")
_SECTION_TOKEN_RE = re.compile(r"(?:第|§)\s*\d+(?:\.\d+)*(?:\s*[条章节])?")


def _default_runs_root() -> Path:
    """Directory holding VT run artifacts (grounding evidence lives under it).

    The DSH plugin sets ``VIBE_TRADING_HOME`` to its own data root and pins
    ``VIBE_TRADING_ALLOWED_RUN_ROOTS`` to ``<that root>/runs``, so the explicit
    allowed root wins. The fallbacks keep vanilla VT (``~/.vibe-trading/runs``)
    and older plugin layouts (``<vibeHome>/dsh/work/runs``) working.
    """
    for item in os.environ.get("VIBE_TRADING_ALLOWED_RUN_ROOTS", "").split(","):
        item = item.strip()
        if item:
            return Path(item).expanduser()
    home = os.environ.get("VIBE_TRADING_HOME")
    base = Path(home) if home else Path.home() / ".vibe-trading"
    if (base / "dsh").is_dir():
        return base / "dsh" / "work" / "runs"
    return base / "runs"


_QUOTE_MAP = {
    "\u201c": '"',
    "\u201d": '"',
    "\u201e": '"',
    "\u201f": '"',
    "\u300c": '"',
    "\u300d": '"',
    "\u300e": '"',
    "\u300f": '"',
    "\u2018": "'",
    "\u2019": "'",
    "\u2013": "-",
    "\u2014": "-",
    "\u2026": "...",
    "\u00a0": " ",
}
_QUOTE_RE = re.compile("|".join(re.escape(key) for key in _QUOTE_MAP))


def _normalize_text(text: str) -> str:
    """Normalize whitespace and typographic punctuation for draft comparison."""
    value = (text or "").strip()
    value = _QUOTE_RE.sub(lambda match: _QUOTE_MAP[match.group(0)], value)
    return re.sub(r"\s+", " ", value)


def _sha256(text: str) -> str:
    return hashlib.sha256(_normalize_text(text).encode("utf-8")).hexdigest()


def _normalize_declaration(line: str) -> tuple[str | None, list[str]]:
    """Return ``(normalized_line, problems)`` for one ``value | role | note | ref`` row."""
    problems: list[str] = []
    raw = (line or "").strip()
    if not raw:
        return None, ["empty declaration line"]
    parts = [part.strip() for part in re.split(r"[|｜]", raw)]
    # VT's parser is lenient about the trailing ref for a chosen parameter
    # (97% | count | discount factor); the declaration channel mirrors that.
    if len(parts) == 3:
        value, role, note = parts
        ref = ""
    elif len(parts) == 4:
        value, role, note, ref = parts
    else:
        return None, [f"expected 3 columns (count) or 4 columns (value | role | note | ref), got {len(parts)}: {raw[:120]}"]
    if not value:
        problems.append("empty value")
    if role.lower() not in ROLES:
        problems.append(f"unknown role {role!r}; use one of {', '.join(ROLES)}")
    if not ref and role.lower() != "count":
        problems.append("empty ref")
    columns = [value, role.lower(), note] + ([ref] if ref else [])
    return " | ".join(columns), problems


def _build_block(lines: list[str]) -> str:
    return f"\n\n```{DEFAULT_BLOCK_LANGUAGE}\n" + "\n".join(lines) + f"\n```"


# The upstream correction prompt is written for Vibe-Trading's own loop: it says
# the rejected draft "was not released to the user" and asks for a fenced
# ``figures`` block in the answer. In DSH the rejected draft is already visible
# and declarations go through the ``report_figures`` tool, so the text must be
# re-pointed at this deployment's channel before it is steered to the model.
_DSH_CORRECTION_HEADER = (
    "[GROUNDING GATE] The previous draft was rejected. It is already visible to the user "
    "in this conversation; do not repeat the rejected figures and do not claim they were "
    "never shown."
)
_DSH_FIGURES_INSTRUCTION = (
    "Before the final answer, call `report_figures({figures, draft})` declaring every number "
    "that carries a decimal point, a percent sign, a currency mark or a table cell, one line per "
    "figure as `value | role | note | ref`, where role is one of observed / derived / proposed / "
    "cited / count and `draft` is the exact answer text you will output. Keep the answer body free "
    "of any ```figures``` block: the gate reads the declaration from the tool call, not from the "
    "prose. Reuse the exact locked symbol and venue; do not attach a figure to a symbol no tool "
    "call in this session handled - report it as not retrieved instead."
)


def _adapt_correction_prompt(text: str) -> str:
    """Re-point the upstream correction prompt at the DSH declaration channel."""
    if not text:
        return text
    adapted = text.replace(
        "[GROUNDING GATE] The previous draft was rejected and was not released to the user.",
        _DSH_CORRECTION_HEADER,
    ).replace("in the figures block", "in the report_figures declaration")
    start = adapted.find("End the answer with a ```figures``` block")
    if start >= 0:
        end_marker = "report it as not retrieved instead."
        end = adapted.find(end_marker, start)
        end = end + len(end_marker) if end >= 0 else len(adapted)
        adapted = adapted[:start] + _DSH_FIGURES_INSTRUCTION + adapted[end:]
    return adapted


# -- backtest run-directory refs -------------------------------------------

# Artifact files a run directory may hold. A ref that names one of them (or a
# path below the run directory) is artifact-scoped in VT's ledger; flattening it
# into a bare backtest call id destroys evidence it can already resolve.
_REF_ARTIFACT_SUFFIXES = (
    ".csv",
    ".json",
    ".md",
    ".txt",
    ".log",
    ".parquet",
    ".xlsx",
    ".html",
    ".png",
    ".svg",
)
_REF_ARTIFACT_STEMS = frozenset(
    {
        "equity",
        "trades",
        "metrics",
        "positions",
        "target_positions",
        "ohlcv",
        "run_card",
        "risk_xray",
        "validation",
        "rebalance_notes",
    }
)

# VT reports every figure conflict with code ``numeric_claim_conflict``; the
# actionable cause is in ``reason`` (``unknown_call_id``, ``not_in_referenced_call``,
# ``value_mismatch``, ...). The fallback hint keys off these reasons.
_REF_HINT_REASONS = frozenset(
    {
        "unknown_call_id",
        "not_in_referenced_call",
        "value_mismatch",
        "no_evidence",
        "field_ref_needs_call_id",
        "ambiguous_field_ref",
        "tail_risk_needs_field_ref",
    }
)


def _clean_ref_token(value: Any) -> str:
    return str(value or "").strip().strip("`'\"")


def _norm_path(value: str) -> str:
    return os.path.normcase(os.path.normpath(value))


def _alias_key(value: Any) -> str:
    raw = _clean_ref_token(value)
    return _norm_path(raw.rstrip("/\\")) if raw else ""


def _is_short_alias(raw: str) -> bool:
    """Whether a ref token names a run by short alias (basename or run id)."""
    text = raw.rstrip("/\\")
    if not text or text in (".", ".."):
        return False
    return "/" not in text and "\\" not in text and not text.startswith("~") and not os.path.isabs(text)


def _candidate_path_keys(value: Any, bases: Sequence[Path]) -> list[str]:
    """Absolute-path keys a run-directory or path-shaped ref token may name."""
    raw = _clean_ref_token(value)
    if not raw:
        return []
    expanded = os.path.expanduser(raw)
    keys: list[str] = []

    def add(text: str) -> None:
        key = _norm_path(text)
        if key and key not in keys:
            keys.append(key)

    if os.path.isabs(expanded):
        add(expanded)
    else:
        for base in bases:
            add(os.path.join(os.path.abspath(str(base)), expanded))
    return keys


def _is_file_like(field: str) -> bool:
    """Whether a ``scope::field`` field names an artifact file, not a scalar."""
    text = _clean_ref_token(field)
    if not text:
        return False
    if "/" in text or "\\" in text:
        return True
    lowered = text.casefold()
    return lowered.endswith(_REF_ARTIFACT_SUFFIXES) or lowered in _REF_ARTIFACT_STEMS


class _BacktestRefIndex:
    """Unambiguous mapping of run-directory refs to backtest call ids.

    Full run-directory paths always resolve. A short alias (the directory
    basename or ``summary.run_id``) is kept only while it names exactly one run:
    when two runs share it, the alias is dropped rather than silently pointing
    at whichever ran last, so the model has to write the full run path.
    """

    def __init__(self, bases: Sequence[Path]) -> None:
        self._bases = tuple(bases)
        self._runs: dict[str, str] = {}
        self._full: dict[str, str] = {}
        self._short: dict[str, str] = {}
        self._conflicts: dict[str, list[str]] = {}

    def __bool__(self) -> bool:
        return bool(self._runs)

    @property
    def conflicts(self) -> list[str]:
        """Short aliases claimed by more than one run directory."""
        return sorted(self._conflicts)

    def add(self, call_id: str, run_dir: str, run_id: str = "") -> None:
        """Record one successful backtest's run directory and aliases."""
        raw = _clean_ref_token(run_dir)
        if not raw:
            return
        full_keys = _candidate_path_keys(raw, self._bases)
        if not full_keys:
            return
        # A relative run_dir may resolve against the worker cwd or the runs
        # root; prefer whichever candidate actually exists on disk.
        run_key = next((key for key in full_keys if os.path.isdir(key)), full_keys[0])
        self._runs[run_key] = call_id
        for key in full_keys:
            self._full[key] = run_key
        short_candidates = [os.path.basename(os.path.normpath(os.path.expanduser(raw)))]
        if run_id:
            short_candidates.append(run_id)
        for candidate in short_candidates:
            if not _is_short_alias(candidate):
                continue
            key = _alias_key(candidate)
            if not key:
                continue
            if key in self._conflicts:
                if run_key not in self._conflicts[key]:
                    self._conflicts[key].append(run_key)
                continue
            owner = self._short.get(key)
            if owner is None:
                self._short[key] = run_key
            elif owner != run_key:
                self._short.pop(key, None)
                self._conflicts[key] = [owner, run_key]

    def resolve(self, token: Any) -> str | None:
        """Call id for a run-directory alias/path token, or None if unknown/ambiguous."""
        raw = _clean_ref_token(token)
        if not raw:
            return None
        if _is_short_alias(raw):
            key = _alias_key(raw)
            if key in self._conflicts:
                return None
            run_key = self._short.get(key)
            return self._runs.get(run_key) if run_key else None
        matches: list[str] = []
        for key in _candidate_path_keys(raw, self._bases):
            run_key = self._full.get(key)
            if run_key and run_key not in matches:
                matches.append(run_key)
        if len(matches) == 1:
            return self._runs.get(matches[0])
        return None


def _rewrite_one_ref(ref: str, index: _BacktestRefIndex) -> tuple[str, bool]:
    """Rewrite one run-directory ref to backtest call id(s); see ``_rewrite_ref``."""
    raw = ref.strip()
    prefix = re.match(r"^backtest\s*::\s*(.+)$", raw, re.IGNORECASE)
    if prefix is not None:
        run_token, sep, field = prefix.group(1).partition("::")
        field = field.strip()
        if sep and _is_file_like(field):
            return raw, False
        call_id = index.resolve(run_token.strip())
        if call_id:
            return (f"{call_id}::{field}" if sep and field else call_id), True
        return raw, False
    scope, sep, field = raw.partition("::")
    if sep:
        field = field.strip()
        if not field or _is_file_like(field):
            return raw, False
        call_id = index.resolve(scope.strip())
        if call_id:
            return f"{call_id}::{field}", True
        return raw, False
    # A bare ref names the run directory itself; a path below it names an
    # artifact and is left alone.
    call_id = index.resolve(raw)
    if call_id:
        return call_id, True
    return raw, False


def _rewrite_ref(ref: str, index: _BacktestRefIndex) -> tuple[str, bool]:
    """Rewrite run-directory refs to the exact backtest call ids the ledger resolves.

    Returns ``(rewritten, changed)``. Recognized shapes are ``<run>``,
    ``<run>::<summary field>`` and ``backtest::<run>[::<field>]``; comparisons
    split on ``,``/``;`` and are rewritten member by member. ``<run>`` may be a
    full/relative/``~`` path or an unambiguous basename/run_id. Artifact refs
    (paths under a run, file fields, ``<run>::<file>``) are deliberately kept as
    written so native artifact-scoped evidence stays resolvable.
    """
    original = (ref or "").strip()
    if not original or not index:
        return original, False
    comma_parts = [part.strip() for part in re.split(r"\s*[,;]\s*", original) if part.strip()]
    if len(comma_parts) > 1:
        rewritten = [_rewrite_one_ref(part, index) for part in comma_parts]
        text = ", ".join(part for part, _ in rewritten)
        return text, any(changed for _, changed in rewritten)
    return _rewrite_one_ref(original, index)


def _declaration_columns(line: str) -> list[str]:
    """The four ``value | role | note | ref`` cells of one normalized line."""
    parts = [part.strip() for part in re.split(r"[|｜]", line)]
    return parts if len(parts) == 4 else []


def _value_key(value: Any) -> str:
    raw = str(value or "").strip().replace("％", "%").replace("，", ",")
    return re.sub(r"[\s,]", "", raw).casefold()


def _issue_source_refs(issue: Mapping[str, Any]) -> list[str]:
    """Refs an issue names as its source (the failing declaration's ref)."""
    sources = issue.get("source_tool_call_ids")
    if not isinstance(sources, (list, tuple)):
        return []
    return [str(item).strip() for item in sources if str(item or "").strip()]


def _fallback_line_indexes(
    declarations: Sequence[str],
    issues: Sequence[Mapping[str, Any]],
    index: _BacktestRefIndex,
) -> set[int]:
    """Declaration rows whose run-directory refs should be tried as call ids."""
    targets: set[int] = set()
    if not issues:
        return targets
    source_refs = {ref for issue in issues for ref in _issue_source_refs(issue)}
    issue_values = {
        _value_key(issue.get("value"))
        for issue in issues
        if issue.get("value") is not None
    }
    for position, line in enumerate(declarations):
        columns = _declaration_columns(line)
        if not columns:
            continue
        ref = columns[3].strip()
        if not ref:
            continue
        if ref in source_refs or _value_key(columns[0]) in issue_values:
            if _rewrite_ref(ref, index)[1]:
                targets.add(position)
    if not targets:
        # No per-row match (e.g. a composite derived issue or differently
        # formatted value): try every rewritable row; the candidate still has to
        # validate strictly better before it is adopted.
        for position, line in enumerate(declarations):
            columns = _declaration_columns(line)
            if columns and columns[3].strip() and _rewrite_ref(columns[3], index)[1]:
                targets.add(position)
    return targets


def _apply_rewrites(
    declarations: Sequence[str],
    positions: Sequence[int],
    index: _BacktestRefIndex,
) -> tuple[list[str], bool]:
    candidate = list(declarations)
    changed = False
    for position in sorted(set(positions)):
        if not 0 <= position < len(candidate):
            continue
        columns = _declaration_columns(candidate[position])
        if not columns:
            continue
        rewritten, did_change = _rewrite_ref(columns[3], index)
        if not did_change:
            continue
        columns[3] = rewritten
        candidate[position] = " | ".join(columns)
        changed = True
    return candidate, changed


def _failure_keys(issues: Sequence[Mapping[str, Any]]) -> set[tuple[str, str]]:
    """The failing figures (written value, role) an issue list reports."""
    return {
        (str(issue.get("value")), str(issue.get("role") or ""))
        for issue in issues
        if issue.get("value") is not None
    }


def _is_improvement(original: Sequence[Mapping[str, Any]], candidate: Sequence[Mapping[str, Any]]) -> bool:
    """Whether rewritten declarations strictly improve validation.

    A rewrite is adopted only when it removes at least one issue and never turns
    a previously passing figure into a failing one.
    """
    if not candidate:
        return bool(original)
    if len(candidate) > len(original):
        return False
    before = _failure_keys(original)
    after = _failure_keys(candidate)
    if not after <= before:
        return False
    return len(candidate) < len(original) or after < before


def _draft_content(draft: str, declarations: Sequence[str]) -> str:
    block = _build_block(list(declarations)) if declarations else ""
    return draft.rstrip() + block if block else draft


def _validate_declarations(
    ledger: Any,
    declarations: Sequence[str],
    draft: str,
    ignore: Any,
    index: _BacktestRefIndex | None,
) -> tuple[Any, list[dict[str, Any]], list[dict[str, Any]], str, list[str]]:
    """Validate ``draft`` with ``declarations``, retrying with call-id refs.

    Native run-directory refs are tried first, so artifact-scoped refs resolve
    exactly as VT's ledger expects. Only when the original refs fail is a
    rewritten copy tried, and the rewrite is kept only if it strictly improves
    the validation (see :func:`_is_improvement`).
    """
    current = list(declarations)
    content = _draft_content(draft, current)
    validation = ledger.validate_final_answer(content)
    issues, suppressed = _filter_issues(
        validation.issues,
        content,
        ignore,
        ledger=ledger,
        declarations=current,
    )
    if index and current and issues:
        targets = _fallback_line_indexes(current, issues, index)
        candidate, changed = _apply_rewrites(current, targets, index)
        if changed:
            candidate_content = _draft_content(draft, candidate)
            candidate_validation = ledger.validate_final_answer(candidate_content)
            candidate_issues, candidate_suppressed = _filter_issues(
                candidate_validation.issues,
                candidate_content,
                ignore,
                ledger=ledger,
                declarations=candidate,
            )
            if _is_improvement(issues, candidate_issues):
                return (
                    candidate_validation,
                    candidate_issues,
                    candidate_suppressed,
                    candidate_content,
                    candidate,
                )
    return validation, issues, suppressed, content, current


def _backtest_ref_hint(
    issues: Sequence[Mapping[str, Any]],
    index: _BacktestRefIndex | None,
) -> str:
    """One bounded hint when a figure failed on a run-directory/artifact ref."""
    if not index:
        return ""
    if not any(str(issue.get("reason") or "") in _REF_HINT_REASONS for issue in issues):
        return ""
    hint = (
        "\n回测 ref 提示：backtest 结果 summary 里的指标用 backtest 结果末尾的 "
        "`[tool_call_id: call-xxxxxxxx]` 作 ref（如 `call-xxxxxxxx::summary.metrics.final_value`，"
        "或 `call-xxxxxxxx::final_value`）；从 run 产物文件读到的值，先 `read_run_artifact` 读该 run，"
        "再用产物 ref（如 `rp/artifacts/target_positions.csv`、`rp::target_positions.csv`、`rp::var_95`）"
        "（`risk_xray` 等 JSON 字段也可用 `read_run_artifact` 结果末尾的 call id 加字段名）。"
    )
    if index.conflicts:
        aliases = "、".join(f"`{alias}`" for alias in index.conflicts[:3])
        hint += (
            f"当前会话有同名 run 目录/run_id 冲突（{aliases}），短名无法唯一确定 run，"
            "请改用完整 run 目录路径。"
        )
    return hint


class GroundingAdapter:
    """One ``GroundingLedger`` per DSH session, created on demand."""

    def __init__(self, runs_root: Path | None = None) -> None:
        self._runs_root = runs_root or _default_runs_root()
        self._ledgers: dict[str, Any] = {}
        self._meta: dict[str, dict[str, Any]] = {}
        self._declarations: dict[str, list[str]] = {}
        self._last_validated: dict[str, str] = {}
        self._suppressions: dict[str, list[dict[str, Any]]] = {}
        self._declare_failures: dict[str, dict[str, Any]] = {}
        # Backtest run directories are the model-facing refs in the VT prompt.
        # Keep an index of the runs this session ran so run-directory refs can
        # fall back to the exact backtest call id when the ledger cannot resolve
        # them natively (artifact-scoped refs are left as written).
        self._backtest_refs: dict[str, _BacktestRefIndex] = {}

    def _backtest_ref_index(self) -> _BacktestRefIndex:
        """Bases a relative run-directory ref may be written against."""
        return _BacktestRefIndex((Path.cwd(), self._runs_root, self._runs_root.parent))

    # -- lifecycle ---------------------------------------------------------

    def create(self, params: Mapping[str, Any]) -> dict[str, Any]:
        session_id = str(params.get("session_id") or "").strip()
        if not session_id:
            raise ValueError("session_id is required")
        user_message = str(params.get("user_message") or "")
        history = params.get("history") or None
        run_dir = params.get("run_dir")

        if run_dir:
            target = Path(str(run_dir))
        else:
            stamp = time.strftime("%Y%m%d-%H%M%S")
            safe = "".join(ch if ch.isalnum() or ch in "-_" else "-" for ch in session_id)[:40]
            target = self._runs_root / f"{safe}-{stamp}-{uuid.uuid4().hex[:6]}"
        target.mkdir(parents=True, exist_ok=True)

        from src.agent.grounding import GroundingLedger

        ledger = GroundingLedger(run_dir=target, user_message=user_message, history=history)
        self._ledgers[session_id] = ledger
        self._declarations[session_id] = []
        self._last_validated.pop(session_id, None)
        self._suppressions[session_id] = []
        self._declare_failures.pop(session_id, None)
        self._backtest_refs.pop(session_id, None)
        self._meta[session_id] = {
            "run_dir": str(target),
            "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "tool_results": 0,
        }
        return {"ok": True, "session_id": session_id, "run_dir": str(target), "identity_status": ledger.identity_status}

    def reset(self, params: Mapping[str, Any]) -> dict[str, Any]:
        session_id = str(params.get("session_id") or "").strip()
        existed = self._ledgers.pop(session_id, None) is not None
        self._meta.pop(session_id, None)
        self._declarations.pop(session_id, None)
        self._last_validated.pop(session_id, None)
        self._suppressions.pop(session_id, None)
        self._declare_failures.pop(session_id, None)
        self._backtest_refs.pop(session_id, None)
        return {"ok": True, "session_id": session_id, "existed": existed}

    def status(self, params: Mapping[str, Any]) -> dict[str, Any]:
        session_id = str(params.get("session_id") or "").strip()
        ledger = self._ledgers.get(session_id)
        if ledger is None:
            return {"ok": False, "session_id": session_id, "error": "no grounding session"}
        meta = self._meta.get(session_id, {})
        return {
            "ok": True,
            "session_id": session_id,
            "run_dir": meta.get("run_dir"),
            "created_at": meta.get("created_at"),
            "tool_results": meta.get("tool_results", 0),
            "identity_status": ledger.identity_status,
            "identity_summary": ledger.identity_summary(),
            "authorized_symbols": sorted(ledger.authorized_symbols),
            "declarations": len(self._declarations.get(session_id, [])),
            "draft_validated": session_id in self._last_validated,
            "suppressed": len(self._suppressions.get(session_id, [])),
        }

    # -- gate --------------------------------------------------------------

    def _ledger(self, session_id: str) -> Any:
        ledger = self._ledgers.get(session_id)
        if ledger is None:
            raise ValueError(f"no grounding session for {session_id!r}; call grounding/create first")
        return ledger

    def authorize(self, params: Mapping[str, Any]) -> dict[str, Any]:
        session_id = str(params.get("session_id") or "").strip()
        ledger = self._ledger(session_id)
        tool_name = str(params.get("name") or "")
        arguments = params.get("arguments") or {}
        if not isinstance(arguments, Mapping):
            raise ValueError("arguments must be an object")
        call_id = str(params.get("call_id") or f"call-{uuid.uuid4().hex[:8]}")
        decision = ledger.authorize_tool_call(
            tool_name,
            arguments,
            batch_authorized_symbols=ledger.authorized_symbols,
            call_id=call_id,
            batch_identity_status=ledger.identity_status,
        )
        payload: dict[str, Any] = {
            "ok": True,
            "allowed": bool(decision.allowed),
            "identity_status": ledger.identity_status,
            "authorized_symbols": sorted(ledger.authorized_symbols),
        }
        if not decision.allowed:
            payload["error_code"] = decision.error_code
            payload["message"] = decision.message
            payload["symbols"] = list(decision.symbols or ())
            payload["required_action"] = (
                "Call search_symbol with the instrument name or ticker first, then retry "
                "this call with the returned canonical symbol. If search_symbol returned "
                "several candidates, pick one canonical symbol (or ask the user) before "
                "calling market-data tools."
            )
        return payload

    def ingest(self, params: Mapping[str, Any]) -> dict[str, Any]:
        session_id = str(params.get("session_id") or "").strip()
        ledger = self._ledger(session_id)
        tool_name = str(params.get("name") or "")
        arguments = params.get("arguments") or {}
        result = params.get("result")
        if not isinstance(result, str):
            result = json.dumps(result, ensure_ascii=False)
        call_id = str(params.get("call_id") or f"call-{uuid.uuid4().hex[:8]}")
        success = bool(params.get("success", True))
        try:
            ledger.ingest_tool_result(
                tool_name=tool_name,
                arguments=arguments if isinstance(arguments, Mapping) else {},
                result=result,
                call_id=call_id,
                success=success,
            )
        except Exception as error:  # evidence is best-effort: never break a tool call
            return {"ok": False, "error": f"{type(error).__name__}: {error}"}
        # The VT prompt tells the model to reference a backtest by its run
        # directory. Remember which call produced each run so a run-directory
        # ref can fall back to that call id when the ledger cannot resolve it.
        backtest_call = None
        if success and tool_name == "backtest":
            run_id = ""
            try:
                payload = json.loads(result)
                run_dir = payload.get("run_dir") if isinstance(payload, dict) else None
                summary = payload.get("summary") if isinstance(payload, dict) else None
                if isinstance(summary, dict):
                    run_id = str(summary.get("run_id") or "")
            except Exception:  # noqa: BLE001 - malformed output has no run dir
                run_dir = None
            if isinstance(run_dir, str) and run_dir.strip():
                index = self._backtest_refs.setdefault(session_id, self._backtest_ref_index())
                index.add(call_id, run_dir, run_id)
                backtest_call = call_id
        meta = self._meta.setdefault(session_id, {})
        meta["tool_results"] = int(meta.get("tool_results", 0)) + 1
        if backtest_call is not None:
            meta["backtest_refs"] = int(meta.get("backtest_refs", 0)) + 1
        return {
            "ok": True,
            "session_id": session_id,
            "identity_status": ledger.identity_status,
            "evidence_chars": len(result),
            "tool_results": meta["tool_results"],
            **({"backtest_call_id": backtest_call} if backtest_call is not None else {}),
        }
# -- declarations ------------------------------------------------------

    def declare(self, params: Mapping[str, Any]) -> dict[str, Any]:
        session_id = str(params.get("session_id") or "").strip()
        ledger = self._ledger(session_id)
        raw_figures = params.get("figures")
        if isinstance(raw_figures, str):
            raw_figures = [line for line in raw_figures.splitlines() if line.strip()]
        if not isinstance(raw_figures, list):
            raw_figures = []

        problems: list[dict[str, Any]] = []
        normalized: list[str] = []
        for index, line in enumerate(raw_figures, start=1):
            fixed, line_problems = _normalize_declaration(str(line))
            for problem in line_problems:
                problems.append({"index": index, "code": "declaration_format", "reason": problem})
            if fixed is not None:
                normalized.append(fixed)
        # A derived figure must carry a formula the validator can evaluate.
        if not problems:
            try:
                from src.agent.grounding.policies import _formula_in_note
            except Exception:  # pragma: no cover - import drift
                _formula_in_note = None
            if _formula_in_note is not None:
                for index, line in enumerate(normalized, start=1):
                    parts = [part.strip() for part in re.split(r"[|｜]", line)]
                    value, role, note = parts[0], parts[1], parts[2] if len(parts) > 2 else ""
                    if role == "derived" and _formula_in_note(note) is None:
                        problems.append(
                            {
                                "index": index,
                                "code": "derived_formula",
                                "reason": f"derived figure {value!r} needs an arithmetic formula in 'note'",
                            }
                        )
        if problems:
            text = "数字声明格式有误，请修正后重试：\n" + "\n".join(
                f"- 第{row['index']}行：{row['reason']}" for row in problems
            )
            return {"ok": False, "count": 0, "issues": problems, "text": text}

        submitted = bool(normalized)
        stored = list(self._declarations.get(session_id) or [])
        if not submitted and stored:
            # A draft-only check (`figures: []` + `draft`) must not drop the
            # declarations the answer was built on: the final-answer validation
            # reuses the ledger, and emptying it turns every previously
            # verified figure into "no evidence" on the next round.
            normalized = stored
        validate = bool(params.get("validate", True)) and bool(normalized)
        draft = params.get("draft")
        if not validate or not isinstance(draft, str) or not draft.strip():
            if submitted:
                self._declarations[session_id] = normalized
            if not normalized:
                text = "本次未提交数字声明，且本会话还没有已记录的声明。"
            elif not submitted:
                text = f"沿用已记录的 {len(normalized)} 条数字声明（本次未提交新的声明；没有 draft，不校验）。"
            elif not params.get("validate", True):
                text = f"已记录 {len(normalized)} 条数字声明。（数字核实门禁未启用，仅记录，不校验。）"
            else:
                text = f"已记录 {len(normalized)} 条数字声明。（没有提供 draft，仅记录，不校验。）"
            return {
                "ok": True,
                "recorded": submitted,
                "reused": bool(normalized) and not submitted,
                "validated": False,
                "count": len(normalized),
                "text": text,
            }

        # VT's run-directory refs are validated natively first; a rewrite to
        # backtest call ids happens only when the native form fails and the
        # rewrite strictly improves the result. Store whichever form won so the
        # final-answer check validates the same declarations.
        ref_index = self._backtest_refs.get(session_id)
        validation, issues, suppressed, content, normalized = _validate_declarations(
            ledger, normalized, draft, params.get("ignore"), ref_index
        )
        if submitted or normalized != stored:
            self._declarations[session_id] = normalized
        self._last_validated[session_id] = _sha256(draft)
        self._suppressions.setdefault(session_id, []).extend(suppressed)
        ok = len(issues) == 0
        repeat = 0
        if ok:
            self._declare_failures.pop(session_id, None)
        else:
            repeat = self._record_declare_failure(session_id, issues)
        payload: dict[str, Any] = {
            "ok": ok,
            "recorded": submitted,
            "reused": bool(normalized) and not submitted,
            "validated": True,
            "count": len(normalized),
            "draft_sha256": self._last_validated[session_id],
            "issues": issues,
            "suppressed": suppressed,
            **_gate_details(validation, issues, suppressed, content),
        }
        if ok:
            payload["text"] = (
                f"数字声明校验通过（{len(normalized)} 条）"
                + (f"，已忽略 {len(suppressed)} 处非财务数字。" if suppressed else "。")
                + " 现在把 draft 原文作为最终回答输出，不要输出 figures 代码块。"
            )
        else:
            payload["text"] = (
                f"数字声明校验未通过（{len(issues)} 处问题）：\n"
                + "\n".join(_feedback_lines(issues))
                + (
                    "\n修正提示：\n"
                    + "\n".join(
                        "- " + hint
                        for hint in list(dict.fromkeys(_fix_hint(issue) for issue in issues))[:5]
                        if hint
                    )
                    if any(_fix_hint(issue) for issue in issues)
                    else ""
                )
                + _backtest_ref_hint(issues, ref_index)
                + "\n修正数字或补充 observed/derived 依据后重新调用 report_figures；不要向用户输出这些数字的版本。"
            )
            if repeat >= 2:
                payload["repeat"] = repeat
                payload["retry_guard"] = "same_rejection_repeated"
                payload["text"] += (
                    f"\n同一组校验问题已连续出现第 {repeat} 次：不要继续提交同一组声明或只改措辞。"
                    "请按上面的缺失来源/币种补齐正文；跨标的或跨币种计算用 financial_rigor calc "
                    "等工具求出后，按其 call-id::result 声明 observed；无法核实就删除对应数字或改成定性表述。"
                )
        return payload

    def _record_declare_failure(self, session_id: str, issues: Sequence[Mapping[str, Any]]) -> int:
        signature = json.dumps(
            sorted(
                (
                    {
                        "code": issue.get("code"),
                        "value": issue.get("value"),
                        "reason": issue.get("reason"),
                        "sources": sorted(str(item) for item in (issue.get("sources") or [])),
                        "currencies": sorted(str(item) for item in (issue.get("currencies") or [])),
                    }
                    for issue in issues
                ),
                key=lambda item: json.dumps(item, ensure_ascii=False, sort_keys=True),
            ),
            ensure_ascii=False,
            sort_keys=True,
        )
        previous = self._declare_failures.get(session_id)
        repeat = int(previous.get("count") or 1) + 1 if previous and previous.get("signature") == signature else 1
        self._declare_failures[session_id] = {"signature": signature, "count": repeat}
        return repeat

    def validate(self, params: Mapping[str, Any]) -> dict[str, Any]:
        session_id = str(params.get("session_id") or "").strip()
        ledger = self._ledger(session_id)
        content = str(params.get("content") or "")
        declarations = list(self._declarations.get(session_id) or [])
        ref_index = self._backtest_refs.get(session_id)
        validation, issues, suppressed, combined, resolved = _validate_declarations(
            ledger, declarations, content, params.get("ignore"), ref_index
        )
        if resolved != declarations:
            # The final-answer check may be the first time a run-directory ref is
            # validated (e.g. report_figures was called without a draft): keep
            # the rewritten refs so later checks resolve consistently.
            self._declarations[session_id] = resolved
        self._suppressions.setdefault(session_id, []).extend(suppressed)

        # A narrative rewrite is not itself a number problem: VT validates the
        # final text against the stored declarations below. Drift only matters
        # when that validation still finds issues, where reusing the validated
        # draft is the quickest fix.
        expected = self._last_validated.get(session_id)
        drift = expected is not None and _sha256(content) != expected
        correction = None
        if issues:
            try:
                # ``_filter_issues`` may have narrowed or dropped adapter-level
                # provenance findings (for example a missing provider that only
                # came from an unreferenced cross-check). Keep the correction
                # prompt consistent with the issues actually returned.
                if list(issues) != list(validation.issues):
                    try:
                        from dataclasses import replace

                        validation = replace(validation, issues=list(issues))
                    except Exception:
                        pass
                correction = _adapt_correction_prompt(ledger.correction_prompt(validation))
            except Exception:  # pragma: no cover - defensive
                correction = "回答未通过数字核实，请修正后重新提交。"
            if drift:
                correction = (
                    correction.rstrip()
                    + "\n你交给 report_figures 的草稿已经通过校验，但与当前正文不一致；"
                    "最简单的是改回草稿原文（只改文字措辞时也请先重新调用 report_figures）。"
                )

        ok = len(issues) == 0
        return {
            "ok": True,
            "valid": ok,
            "issues": issues,
            "suppressed": suppressed,
            **_gate_details(validation, issues, suppressed, combined),
            "released_text": validation.released_text,
            "passed_figures": list(validation.passed_figures),
            "identity_status": ledger.identity_status,
            "declarations": len(resolved),
            "draft_validated": expected is not None,
            "draft_drift": drift,
            **({"correction_prompt": correction} if correction else {}),
        }


# -- issue filtering -------------------------------------------------------


def _context(content: str, start: int, end: int, radius: int = 12) -> tuple[str, str]:
    return content[max(0, start - radius) : start], content[end : end + radius]


def _suppression_rule(content: str, span_text: str, start: int, end: int, rules: Mapping[str, Any]) -> str | None:
    before, after = _context(content, start, end)
    if rules.get("urls", True):
        for match in _URL_RE.finditer(content):
            if match.start() <= start and end <= match.end():
                return "urls"
    if rules.get("paths", True):
        for pattern in (_WIN_PATH_RE, _POSIX_PATH_RE):
            for match in pattern.finditer(content):
                if match.start() <= start and end <= match.end():
                    return "paths"
    if rules.get("code", True):
        for pattern in (_FENCE_RE, _INLINE_CODE_RE):
            for match in pattern.finditer(content):
                if match.start() <= start and end <= match.end():
                    return "code"
    # A scanned token is often only a fragment of a longer token: VT's number
    # regex reads "Python 3.12.14" as "3.12" and "14". Suppression therefore
    # checks the enclosing token as well.
    if rules.get("versions", True):
        for match in _VERSION_TOKEN_RE.finditer(content):
            if match.start() <= start and end <= match.end():
                return "versions"
        if _VERSION_RE.match(span_text):
            return "versions"
        if re.search(r"(?:^|[\s(（\[【])v$", before, re.IGNORECASE) and re.match(r"^\d", span_text):
            return "versions"
        if before.endswith(("版本", "version ", "Version ")) and re.match(r"^\d", span_text):
            return "versions"
    if rules.get("dates", True):
        for match in _DATE_TOKEN_RE.finditer(content):
            if match.start() <= start and end <= match.end():
                return "dates"
        if _TIME_RE.match(span_text):
            return "dates"
        if before.endswith(("年", "月", "日")) and span_text.isdigit():
            return "dates"
    if rules.get("sections", True):
        for match in _SECTION_TOKEN_RE.finditer(content):
            if match.start() <= start and end <= match.end():
                return "sections"
        if before.endswith(("（", "(")) and after.startswith(("）", ")")):
            return "sections"
        if re.match(r"^[一二三四五六七八九十]+$", span_text) and after.startswith(("、", "，", "。")):
            return "sections"
    if rules.get("ids", True):
        if _UUID_RE.match(span_text) or (_HEX_RE.match(span_text) and len(span_text) >= 12):
            return "ids"
    for extra in rules.get("extra") or []:
        try:
            if re.search(str(extra), span_text) or re.search(str(extra), before + span_text + after):
                return f"extra:{extra}"
        except re.error:
            continue
    return None


def _clean(text: Any, limit: int) -> str:
    """Single-line, length-bounded text for the client-facing gate panel."""
    return " ".join(str(text or "").split())[:limit]


def _issue_detail(issue: Mapping[str, Any], content: str) -> dict[str, Any]:
    """One issue as the footer panel shows it: value, nearby context, reason."""
    value = _clean(issue.get("value") or issue.get("figure") or "", 40)
    context = ""
    span = issue.get("span")
    if isinstance(span, (list, tuple)) and len(span) == 2:
        try:
            start, end = int(span[0]), int(span[1])
            if 0 <= start <= end <= len(content):
                if not value:
                    value = _clean(content[start:end], 40)
                context = _clean(content[max(0, start - 30) : min(len(content), end + 30)], 60)
        except (TypeError, ValueError):
            pass
    if not context:
        context = _clean(issue.get("message") or issue.get("snippet") or "", 60)
    # VT reports every figure conflict under the same code; the specific cause
    # (unknown_call_id, value_mismatch, ...) lives in ``reason``.
    reason = _clean(issue.get("reason") or issue.get("code") or "unverified", 40)
    return {"value": value or "?", "context": context, "reason": reason}


def _gate_details(validation: Any, issues: list[dict[str, Any]], suppressed: list[dict[str, Any]], content: str) -> dict[str, Any]:
    """Bounded machine-readable summary attached to a disclosure message.

    The footer panel groups three things: figures that failed/never got declared,
    declarations that passed, and numbers the ignore rules exempted (no report
    needed). Counts stay exact; lists are capped so the steered message stays
    small.
    """
    details = [_issue_detail(issue, content) for issue in issues[:5]]
    passed = [str(line) for line in (getattr(validation, "passed_figures", None) or [])]
    passed_values = []
    for line in passed[:8]:
        value = line.split("|", 1)[0].strip()
        if value:
            passed_values.append(_clean(value, 24))
    rules: dict[str, int] = {}
    for entry in suppressed:
        rule = str(entry.get("rule") or "extra")
        rules[rule] = rules.get(rule, 0) + 1
    rule_summary = [
        {"rule": rule, "count": count}
        for rule, count in sorted(rules.items(), key=lambda item: (-item[1], item[0]))[:4]
    ]
    return {
        "details": details,
        "details_truncated": max(0, len(issues) - len(details)),
        "passed_count": len(passed),
        "passed_values": passed_values,
        "suppressed_count": len(suppressed),
        "suppressed_rules": rule_summary,
    }


def _declared_number(value: Any) -> float | None:
    """Parse one declared value cell into a finite number for operand lookup."""
    raw = str(value or "").strip().replace(",", "").replace("，", "").replace("％", "%")
    raw = raw.replace("−", "-").replace("—", "-")
    if raw.endswith("%"):
        raw = raw[:-1].strip()
    try:
        number = float(raw)
    except ValueError:
        return None
    return number if math.isfinite(number) else None


def _observed_price_records(ledger: Any) -> list[Any]:
    records = getattr(ledger, "_evidence", None)
    if not isinstance(records, list):
        return []
    return [
        record
        for record in records
        if getattr(record, "status", None) == "observed"
        and getattr(record, "field", None) in _PRICE_FIELDS
        and getattr(record, "value", None) is not None
    ]


def _resolve_declaration_token(
    token: str,
    price_records: Sequence[Any],
    by_call: Mapping[str, Sequence[Any]],
    symbols: set[str],
    tools: set[str],
) -> tuple[list[Any], str]:
    """Resolve one ref token to observed price records.

    Returns ``(records, kind)`` where kind is one of ``call``, ``symbol``,
    ``tool`` or ``ignore``. Unknown tokens (URLs, artifact paths, free-form
    aliases) are ignored for provenance narrowing rather than poisoning the
    requirement; the normal numeric checks still validate the declaration.
    """
    token = token.strip().strip("`'\"")
    if not token:
        return [], "ignore"
    lower = token.casefold()
    if (
        lower.startswith(("http://", "https://", "ftp://", "mailto:"))
        or "/" in token
        or "\\" in token
        or token.startswith("~")
    ):
        return [], "ignore"
    if "::" in token:
        base, field = (part.strip() for part in token.split("::", 1))
    else:
        base, field = token, ""
    if base in by_call:
        if field:
            leaf = field.rstrip("[]").rsplit(".", 1)[-1]
            if leaf not in _PRICE_FIELDS and field not in _PRICE_FIELDS:
                return [], "ignore"
        return list(by_call[base]), "call"
    if base in symbols:
        return [record for record in price_records if getattr(record, "symbol", None) == base], "symbol"
    if base in tools:
        return [record for record in price_records if getattr(record, "tool", None) == base], "tool"
    return [], "ignore"


def _ref_tokens(ref: str) -> list[str]:
    return [part.strip() for part in re.split(r"\s*[,;，；]\s*", ref or "") if part.strip()]


def _relevant_price_records(ledger: Any, declarations: Sequence[str]) -> list[Any]:
    """Observed price evidence the submitted declarations actually rely on.

    VT's provenance check pools every observed price source for any symbol
    mentioned in the draft — including calls the model made only as a
    cross-check or diagnostic probe. The adapter keeps that rule for the
    evidence the draft cites, but does not require a source that merely sits
    in the session ledger unreferenced.
    """
    price_records = _observed_price_records(ledger)
    if not price_records or not declarations:
        return []
    by_call: dict[str, list[Any]] = {}
    symbols: set[str] = set()
    tools: set[str] = set()
    for record in price_records:
        call_id = getattr(record, "call_id", None)
        if call_id:
            by_call.setdefault(str(call_id), []).append(record)
        symbol = getattr(record, "symbol", None)
        if symbol:
            symbols.add(str(symbol))
        tool = getattr(record, "tool", None)
        if tool:
            tools.add(str(tool))

    parsed: list[tuple[str, str, str, str, str]] = []
    for line in declarations:
        columns = _declaration_columns(line)
        if not columns:
            continue
        value, role, note, ref = columns
        parsed.append((value, role.strip().lower(), note, ref, line))

    def resolve_tokens(ref: str) -> tuple[list[Any], list[Any]]:
        calls: list[Any] = []
        symbols_or_tools: list[Any] = []
        for token in _ref_tokens(ref):
            records, kind = _resolve_declaration_token(token, price_records, by_call, symbols, tools)
            if kind == "call":
                calls.extend(records)
            elif kind in ("symbol", "tool"):
                symbols_or_tools.extend(records)
        return calls, symbols_or_tools

    relevant: list[Any] = []
    seen_ids: set[int] = set()

    def add(records: Sequence[Any]) -> None:
        for record in records:
            identity = id(record)
            if identity not in seen_ids:
                seen_ids.add(identity)
                relevant.append(record)

    observed_entries: list[tuple[float | None, list[Any]]] = []
    for value, role, _note, ref, _line in parsed:
        if role != "observed":
            continue
        calls, broad = resolve_tokens(ref)
        records = calls + broad
        number = _declared_number(value)
        observed_entries.append((abs(number) if number is not None else None, records))
        add(records)

    for value, role, note, ref, _line in parsed:
        if role == "derived":
            operands: list[float] = []
            try:
                from src.agent.grounding.policies import _formula_in_note

                evaluated = _formula_in_note(note)
                if evaluated is not None:
                    operands = [abs(float(operand)) for operand in evaluated[1]]
            except Exception:
                operands = []
            operand_records: list[Any] = []
            if operands:
                for observed_value, records in observed_entries:
                    if observed_value is None or not records:
                        continue
                    if any(
                        abs(observed_value - operand)
                        <= max(abs(operand) * _DECLARED_CLOSE_TOLERANCE, 1e-9)
                        for operand in operands
                    ):
                        operand_records.extend(records)
            calls, broad = resolve_tokens(ref)
            if operand_records:
                add(operand_records)
                # Explicit call-id refs on a derivation can only narrow the
                # scope further; symbol/tool refs are too broad to add sources
                # when the operands already point at declared observations.
                add(calls)
            else:
                add(calls or broad)
        elif role == "proposed":
            calls, broad = resolve_tokens(ref)
            add(calls + broad)
    return relevant


def _narrow_provenance_issues(
    ledger: Any,
    declarations: Sequence[str],
    issues: Sequence[Mapping[str, Any]],
) -> list[Mapping[str, Any]]:
    """Restrict provenance findings to sources/currencies the draft references."""
    if not any(issue.get("code") in _PROVENANCE_CODES for issue in issues):
        return list(issues)
    relevant = _relevant_price_records(ledger, declarations)
    if not relevant:
        return list(issues)
    considered_sources = {
        str(getattr(record, "source"))
        for record in relevant
        if getattr(record, "source", None)
    }
    considered_currencies = {
        str(getattr(record, "currency"))
        for record in relevant
        if getattr(record, "currency", None)
    }
    narrowed: list[Mapping[str, Any]] = []
    for issue in issues:
        code = issue.get("code")
        if code == "data_source_not_surfaced":
            missing = [str(item) for item in (issue.get("sources") or [])]
            remaining = [source for source in missing if source in considered_sources]
            if not remaining:
                continue
            if remaining != missing:
                issue = dict(issue)
                issue["sources"] = remaining
                issue["message"] = "Price claims must name the actual data source: " + ", ".join(remaining) + "."
            narrowed.append(issue)
        elif code == "currency_not_surfaced":
            missing = [str(item) for item in (issue.get("currencies") or [])]
            remaining = [currency for currency in missing if currency in considered_currencies]
            if not remaining:
                continue
            if remaining != missing:
                issue = dict(issue)
                issue["currencies"] = remaining
                issue["message"] = "Price claims must name their quote currency: " + ", ".join(remaining) + "."
            narrowed.append(issue)
        else:
            narrowed.append(issue)
    return narrowed


def _filter_issues(
    issues: list[dict[str, Any]],
    content: str,
    rules: Mapping[str, Any] | None,
    *,
    ledger: Any = None,
    declarations: Sequence[str] = (),
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    merged = dict(DEFAULT_IGNORE_RULES)
    if isinstance(rules, Mapping):
        merged.update(rules)
    kept: list[dict[str, Any]] = []
    suppressed: list[dict[str, Any]] = []
    for issue in issues:
        span = issue.get("span")
        text = ""
        start = end = 0
        if isinstance(span, (list, tuple)) and len(span) == 2:
            try:
                start, end = int(span[0]), int(span[1])
                if 0 <= start <= end <= len(content):
                    text = content[start:end]
            except (TypeError, ValueError):
                pass
        rule = _suppression_rule(content, text or str(issue.get("value") or ""), start, end, merged) if text else None
        if rule:
            suppressed.append(
                {
                    "rule": rule,
                    "code": issue.get("code"),
                    "value": text or issue.get("value"),
                    "span": [start, end] if text else None,
                    "snippet": content[max(0, start - 24) : end + 24],
                }
            )
            continue
        kept.append(issue)
    if ledger is not None and declarations:
        kept = list(_narrow_provenance_issues(ledger, declarations, kept))
    return kept, suppressed


_FIX_HINTS = {
    "citation_not_visible": "cited/derived figures: write the source name in the SAME sentence as the number",
    "not_in_referenced_call": "the ref must name the exact tool call (call_id), tool or backtest output that contains the value; artifact values need read_run_artifact / an artifact ref",
    "unknown_call_id": "the ref's left side names no call, tool or run of this session; copy an exact call id or use the run directory (full path when short names collide)",
    "ambiguous_field_ref": "several calls returned that field with different values; name the exact call_id::field",
    "field_ref_needs_call_id": "the ref names a tool, not one call; use call_id::field",
    "tail_risk_needs_field_ref": "name the tail-risk field (e.g. call_id::data.tail_risk.var_95) so the value cannot be confused with another measurement",
    "operand_not_observed": "every operand of a derived formula must be an observed value declared in the list",
    "additive_operand_not_observed": "added/subtracted terms must each be observed; do not mix a cited number into arithmetic",
    "data_source_not_surfaced": "name every missing data source in the draft prose (all were observed for a symbol you priced)",
    "source_not_surfaced": "name every data source listed in the issue in the draft prose (aliases such as 腾讯/东方财富/雅虎 are accepted)",
    "currency_not_surfaced": "name every quote currency listed in the issue in the draft prose (e.g. 人民币/元, 港元, USD)",
    "figure_undeclared": "declare every non-price figure (signed %, ratio, amount, count) that appears in the draft",
    "value_mismatch": "the declared value differs from the tool value; quote the tool value or fix the formula",
    "formula_not_anchored": "derived notes must contain an arithmetic formula, not a description",
    "no_symbol": "a derived formula must stay within one symbol; for cross-symbol or cross-currency math (A/H premium, FX conversion), compute it with financial_rigor calc / quantlib_call and declare that tool's returned result as observed with its call-id::result ref, or state it qualitatively",
    "operand_not_observed": "every derived operand must be an observed value declared in the list; for cross-symbol/cross-currency math use financial_rigor calc and declare the tool result as observed with call-id::result",
    "unparseable_declaration": "use value | role | note | ref on one line; no markdown table cells inside a line",
    "no_evidence": "this figure has no matching tool result in this session; fetch it or remove the claim",
}


def _fix_hint(issue: Mapping[str, Any]) -> str:
    for key in (issue.get("reason"), issue.get("code")):
        if isinstance(key, str) and key in _FIX_HINTS:
            return _FIX_HINTS[key]
    return ""


def _source_label(source: Any) -> str:
    key = str(source or "").strip()
    if not key:
        return key
    try:
        from src.agent.grounding.policies import _SOURCE_ALIASES

        aliases = [
            str(alias)
            for alias in _SOURCE_ALIASES.get(key.casefold(), ())
            if str(alias) and str(alias).casefold() != key.casefold()
        ]
    except Exception:
        aliases = []
    aliases = list(dict.fromkeys(aliases))
    return f"{key}（{'/'.join(aliases)}）" if aliases else key


def _currency_label(currency: Any) -> str:
    key = str(currency or "").strip()
    if not key:
        return key
    try:
        from src.agent.grounding.policies import _CURRENCY_ALIASES

        aliases = [
            str(alias)
            for alias in _CURRENCY_ALIASES.get(key.upper(), ())
            if str(alias)
            and str(alias).casefold() != key.casefold()
            and not (str(alias).isascii() and len(str(alias)) <= 3)
        ]
    except Exception:
        aliases = []
    aliases = list(dict.fromkeys(aliases))
    return f"{key}（{'/'.join(aliases)}）" if aliases else key


def _provenance_detail(issue: Mapping[str, Any]) -> str:
    code = issue.get("code")
    if code == "data_source_not_surfaced":
        missing = [str(item) for item in (issue.get("sources") or []) if str(item or "").strip()]
        if missing:
            return (
                "missing data source(s) in the draft: "
                + ", ".join(_source_label(item) for item in missing)
                + " — name each one in the prose (any alias shown is accepted)"
            )
    if code == "currency_not_surfaced":
        missing = [str(item) for item in (issue.get("currencies") or []) if str(item or "").strip()]
        if missing:
            return (
                "missing quote currency in the draft: "
                + ", ".join(_currency_label(item) for item in missing)
                + " — name each one in the prose"
            )
    return ""


def _issue_line(issue: Mapping[str, Any]) -> str:
    code = issue.get("code") or "issue"
    value = issue.get("value")
    reason = issue.get("reason") or issue.get("message") or ""
    head = f"- {code}"
    if value:
        head += f" [{value}]"
    line = f"{head}: {reason}"
    detail = _provenance_detail(issue)
    if detail:
        return f"{line} — {detail}"
    message = _clean(issue.get("message") or "", 300)
    if message and message.casefold() not in line.casefold():
        line += f" — {message}"
    return line


def _feedback_lines(issues: Sequence[Mapping[str, Any]]) -> list[str]:
    """Whole-draft findings first so provenance never hides behind 12 figures."""
    ordered = sorted(issues, key=lambda issue: 0 if issue.get("value") is None else 1)
    shown = ordered[:_FEEDBACK_ISSUE_LIMIT]
    lines = [_issue_line(issue) for issue in shown]
    omitted = len(ordered) - len(shown)
    if omitted > 0:
        lines.append(f"- ... 另有 {omitted} 处未展开；请先修复上面列出的问题")
    return lines
