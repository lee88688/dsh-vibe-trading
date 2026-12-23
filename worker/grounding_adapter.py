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

_FEEDBACK_ISSUE_LIMIT = 24

# These tools only evaluate caller-supplied literals or return echoes of
# caller-supplied numbers. Their results are useful scratchpad values, but they
# are not data observed by this session: accepting them as evidence lets a
# model turn an invented number into an "observed" declaration. Keep them out
# of the ledger entirely; matching on the whole tool (not only a command such
# as financial_rigor.calc) also covers verify_valuation's price echo and
# quantlib_call's arbitrary numeric inputs.
_NON_EVIDENCE_TOOLS = frozenset({"financial_rigor", "quantlib_call"})
_NUMERIC_CLAIM_CODES = frozenset(
    {
        "figure_undeclared",
        "numeric_claim_conflict",
        "numeric_claim_unavailable",
        "unsourced_symbol_figures",
    }
)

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
# Dot-separated dates need a day: "2024.10" is also a valid four-digit decimal
# price, and suppressing it as a date hides a numeric-claim failure. Hyphen/slash
# year-month forms stay recognised.
_DATE_TOKEN_RE = re.compile(
    r"(?<!\d)\d{4}(?:"
    r"[-/](?:0?[1-9]|1[0-2])(?:[-/](?:0?[1-9]|[12]\d|3[01]))?"
    r"|\.(?:0?[1-9]|1[0-2])\.(?:0?[1-9]|[12]\d|3[01])"
    r")(?!\d)"
)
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
        meta = self._meta.setdefault(session_id, {})
        if tool_name in _NON_EVIDENCE_TOOLS:
            # Pure calculators / literal echoes stay visible to the model as
            # scratchpad output, but must not enter the evidence ledger. A
            # caller-supplied literal is not an observation just because a
            # tool multiplied it or repeated it under a named field.
            meta["tool_results"] = int(meta.get("tool_results", 0)) + 1
            return {
                "ok": True,
                "session_id": session_id,
                "identity_status": ledger.identity_status,
                "evidence_chars": len(result),
                "tool_results": meta["tool_results"],
                "evidence_recorded": False,
                "evidence_skipped": "pure_computation",
            }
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
        diagnostics: list[dict[str, Any]] = []
        counts: dict[str, int] = {}
        if ok:
            self._declare_failures.pop(session_id, None)
        else:
            diagnostics = _safe_rejection_diagnostics(
                ledger, normalized, content, issues
            )
            counts = self._record_declare_failure(
                session_id, _rejection_cluster_keys(issues, diagnostics)
            )
            repeat = max(counts.values(), default=1)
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
        if diagnostics:
            payload["diagnostics"] = _diagnostic_payload(diagnostics)
        if ok:
            payload["text"] = (
                f"数字声明校验通过（{len(normalized)} 条）"
                + (f"，已忽略 {len(suppressed)} 处非财务数字。" if suppressed else "。")
                + " 现在把 draft 原文作为最终回答输出，不要输出 figures 代码块。"
            )
        else:
            parts = [
                f"数字声明校验未通过（{len(issues)} 处问题）：\n"
                + "\n".join(_feedback_lines(issues))
            ]
            diagnostic_text = _diagnostic_text(diagnostics)
            if diagnostic_text:
                parts.append(diagnostic_text)
            diagnosed = {
                int(index)
                for item in diagnostics
                if item.get("exclusive", True)
                for index in item.get("issue_indexes", [])
                if isinstance(index, int)
            }
            hints = list(
                dict.fromkeys(
                    hint
                    for index, issue in enumerate(issues)
                    if index not in diagnosed
                    for hint in [_fix_hint(issue)]
                    if hint
                )
            )[:5]
            if hints:
                parts.append("修正提示：\n" + "\n".join("- " + hint for hint in hints))
            backtest_hint = _backtest_ref_hint(issues, ref_index)
            if backtest_hint:
                parts.append(backtest_hint.lstrip("\n"))
            parts.append(
                "修正数字或补充 observed/derived 依据后重新调用 report_figures；不要向用户输出这些数字的版本。"
            )
            payload["text"] = "\n".join(parts)
            if repeat >= 2:
                payload["repeat"] = repeat
                payload["retry_guard"] = "same_rejection_repeated"
                payload["retry_guard_stage"] = (
                    "stop_retrying" if repeat == 2 else "remove_or_qualify"
                )
                payload["text"] += (
                    f"\n同一组校验问题已连续出现第 {repeat} 次：不要继续提交同一组声明或只改措辞。"
                    "请按上面的缺失来源/币种/操作数原因补齐正文；不能由本会话 observed 操作数核实的数字，"
                    "请删除或改成定性表述，不得用计算器输出冒充 observed。"
                )
                diag_by_cluster = {item["cluster"]: item for item in diagnostics}
                stalled_actions: list[str] = []
                for key, count in sorted(
                    counts.items(), key=lambda item: (-item[1], item[0])
                ):
                    if count < 2:
                        continue
                    item = diag_by_cluster.get(key)
                    if item is not None:
                        stalled_actions.append(f"- [{item['value']}] {item['action']}")
                if stalled_actions:
                    payload["text"] += (
                        "\n仍未修复的根因（必须按下列动作修改，不能只换 ref/重取数据/改措辞）：\n"
                        + "\n".join(stalled_actions)
                    )
                stalled_values = sorted(
                    {
                        str(item["value"])
                        for item in diagnostics
                        if counts.get(str(item.get("cluster") or ""), 0) >= 2
                        and str(item.get("value") or "").strip()
                    }
                )
                if stalled_values:
                    payload["text"] += (
                        "\n必须删除或改定性的未通过数字："
                        + "、".join(stalled_values)
                    )
                if repeat >= 3:
                    keep_figures = [
                        str(item)
                        for item in (getattr(validation, "passed_figures", ()) or ())
                    ][:12]
                    payload["text"] += (
                        "\n该根因簇已连续失败，停止继续试探：删除仍未通过的数字或改成定性说明，"
                        "只保留不依赖这些数字且已通过校验的内容；不要换 ref、重取数据、"
                        "改运算顺序或改标角色。"
                    )
                    if keep_figures:
                        payload["text"] += (
                            "\n可保留的已通过数字：" + "、".join(keep_figures)
                        )
        return payload

    def _record_declare_failure(
        self, session_id: str, cluster_keys: Sequence[str]
    ) -> dict[str, int]:
        """Count consecutive occurrences of each root-cause cluster.

        The old key was the whole issue list, so fixing an unrelated figure or
        changing a ref/call id reset the counter even while the same blocker
        remained. Per-cluster counts keep that blocker in view until it is
        actually removed or the declaration passes.
        """
        previous = self._declare_failures.get(session_id)
        previous_clusters = (
            previous.get("clusters")
            if isinstance(previous, Mapping)
            and isinstance(previous.get("clusters"), Mapping)
            else {}
        )
        keys = sorted({str(key) for key in cluster_keys if str(key or "").strip()})
        if not keys:
            keys = ["issue:unspecified"]
        counts: dict[str, int] = {}
        for key in keys:
            counts[key] = int(previous_clusters.get(key) or 0) + 1
        self._declare_failures[session_id] = {"clusters": counts}
        return counts

    def validate(self, params: Mapping[str, Any]) -> dict[str, Any]:
        session_id = str(params.get("session_id") or "").strip()
        ledger = self._ledger(session_id)
        content = str(params.get("content") or "")
        declarations = list(self._declarations.get(session_id) or [])
        ref_index = self._backtest_refs.get(session_id)
        validation, issues, suppressed, combined, resolved = _validate_declarations(
            ledger, declarations, content, params.get("ignore"), ref_index
        )
        diagnostics = (
            _safe_rejection_diagnostics(ledger, resolved, combined, issues)
            if issues
            else []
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
                # ``_filter_issues`` may have suppressed non-financial numbers.
                # Keep the correction prompt consistent with the issues actually
                # returned.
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
            diagnostic_text = _diagnostic_text(diagnostics)
            if diagnostic_text:
                correction = (correction or "").rstrip() + "\n" + diagnostic_text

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
            **(
                {"diagnostics": _diagnostic_payload(diagnostics)}
                if diagnostics
                else {}
            ),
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


def _filter_issues(
    issues: list[dict[str, Any]],
    content: str,
    rules: Mapping[str, Any] | None,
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
        if rule == "code" and issue.get("code") in _NUMERIC_CLAIM_CODES:
            # Backticks are formatting, not proof that a number is
            # non-financial. Only a fenced code block keeps this exemption;
            # inline-code prices still get checked. Other non-financial
            # rules (versions, dates, URLs) may still apply to the token.
            fenced = any(match.start() <= start and end <= match.end() for match in _FENCE_RE.finditer(content))
            if not fenced:
                rule = _suppression_rule(
                    content,
                    text or str(issue.get("value") or ""),
                    start,
                    end,
                    {**merged, "code": False},
                )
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
    return kept, suppressed


_FIX_HINTS = {
    "citation_not_visible": "cited/derived figures: write the source name in the SAME sentence as the number",
    "not_in_referenced_call": (
        "the ref must name the exact tool call (call_id), tool or backtest output that contains the value; "
        "artifact values need read_run_artifact / an artifact ref. If the value exists in the referenced result, "
        "check the role and presentation before retrying the ref: non-price financial-statement amounts "
        "(EPS, revenue, etc.) are not quotes and follow the non-price amount rule (raw value, no currency suffix); "
        "a price/target must not be disguised as a non-price metric"
    ),
    "unknown_call_id": "the ref's left side names no call, tool or run of this session; copy an exact call id or use the run directory (full path when short names collide)",
    "ambiguous_field_ref": "several calls returned that field with different values; name the exact call_id::field",
    "field_ref_needs_call_id": "the ref names a tool, not one call; use call_id::field",
    "tail_risk_needs_field_ref": "name the tail-risk field (e.g. call_id::data.tail_risk.var_95) so the value cannot be confused with another measurement",
    "additive_operand_not_observed": "added/subtracted terms must each be observed; do not mix a cited number into arithmetic",
    "data_source_not_surfaced": "name every missing data source in the draft prose (all were observed for a symbol you priced)",
    "source_not_surfaced": "name every data source listed in the issue in the draft prose (aliases such as 腾讯/东方财富/雅虎 are accepted)",
    "currency_not_surfaced": "name every quote currency listed in the issue in the draft prose (e.g. 人民币/元, 港元, USD)",
    "figure_undeclared": "declare every non-price figure (signed %, ratio, amount, count) that appears in the draft",
    "value_mismatch": "the declared value differs from the tool value; quote the tool value or fix the formula",
    "formula_not_anchored": (
        "check the derived formula's operands and units: every data operand must be observed, "
        "a chosen multiplier must be a visible count, and non-price fields (EPS/BPS/revenue) are not "
        "anchors for a currency-marked derived value - remove that target/per-share derived amount "
        "and state it qualitatively; do not disguise it as an unmarked amount or another role to evade validation"
    ),
    "no_symbol": "a derived formula must stay within one symbol; for cross-symbol or cross-currency math (A/H premium, FX conversion), report the observed components separately or state the comparison qualitatively — do not relabel a calculator result as observed",
    "operand_not_observed": "every derived operand must be an observed value declared in the list; if data is missing, fetch it, remove the calculation, or state it qualitatively — calculator output is not evidence",
    "outside_observed_range": "a proposed level must stay inside the same instrument's observed price range or use a same-instrument formula; do not relabel a cross-currency conversion as proposed",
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


# -- rejection diagnostics ------------------------------------------------
#
# These helpers only explain *why* upstream rejected a declaration. They are
# read-only: validation, issue code/reason, suppression, and retry accounting
# for generic issues are not changed. The model-facing text names only the
# active figure and evidence already implicated by this validation.

_DIAGNOSTIC_LIMIT = 6
_DIAGNOSTIC_TOLERANCE = 0.005
_BRACKET_QUOTE_REF_RE = re.compile(
    r"(?P<call>[A-Za-z0-9_-]+)\s*::\s*(?P<path>[^,;|\s]*\[\d+\][^,;|]*)"
)
_DOTTED_INDEX_RE = re.compile(r"(?<=\w)\.(\d+)(?=\.|\[|$)")
_PLAIN_CALL_RE = re.compile(r"(?<![A-Za-z0-9_-])call-[A-Za-z0-9_-]+")
# Used only when a plain call-id ref does not name a field. Explicit field
# refs are matched exactly first; this list just keeps the diagnostic from
# listing unrelated metrics that happen to carry the same numeric value.
_NON_PRICE_METRIC_LEAVES = frozenset(
    {
        "basic_eps",
        "diluted_eps",
        "trailingeps",
        "forwardeps",
        "eps_avg",
        "eps_high",
        "eps_low",
        "eps_trend_current",
        "eps_trend_7d_ago",
        "eps_trend_30d_ago",
        "eps_trend_90d_ago",
        "bps",
        "dps",
        "dps_hkd",
        "dividendpershare",
    }
)


def _finite_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def _issue_number(issue: Mapping[str, Any]) -> float | None:
    raw = str(issue.get("value") or "").strip()
    if not raw or raw.endswith(("%", "％")):
        return None
    raw = raw.replace(",", "").replace("，", "")
    try:
        number = float(raw)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _numbers_close(left: float, right: float) -> bool:
    return abs(left - right) <= max(abs(right) * _DIAGNOSTIC_TOLERANCE, 1e-9)


def _numbers_match_claim(written: Any, number: float, candidate: float) -> bool:
    """Match an observed/derived claim with its written precision.

    Diagnostics must not say a value "exists" when only a looser relative band
    happens to match: ``0.941`` is not the observed ``0.94``.
    """
    text = str(written or "").strip()
    if "." in text:
        decimals = len(text.split(".", 1)[1])
        tolerance = 0.5 * 10.0 ** (-decimals) + 1e-9
    else:
        tolerance = max(abs(number) * _DIAGNOSTIC_TOLERANCE, 1e-9)
    return abs(number - candidate) <= tolerance


def _record_is_price_kind(record: Any) -> bool | None:
    """Upstream price-kind verdict, or None when unavailable (fail closed)."""
    try:
        from src.agent.grounding.evidence import _is_price_kind

        return bool(_is_price_kind(record))
    except Exception:
        return None


def _ledger_records(ledger: Any) -> list[Any]:
    try:
        return list(getattr(ledger, "_evidence", ()) or ())
    except Exception:
        return []


def _ref_mentions_call(ref: Any, call_id: str) -> bool:
    if not call_id:
        return False
    return (
        re.search(
            r"(?<![A-Za-z0-9_-])" + re.escape(call_id) + r"(?![A-Za-z0-9_-])",
            str(ref or ""),
        )
        is not None
    )


def _normalize_field_path(field: str) -> str:
    return _DOTTED_INDEX_RE.sub(r"[\1]", str(field or "").strip())


def _ref_targets(ref: Any) -> tuple[set[str], dict[str, set[str]]]:
    """Parse ``call::field, call`` refs into calls and optional field scopes."""
    calls: set[str] = set()
    fields: dict[str, set[str]] = {}
    for part in re.split(r"\s*[,;]\s*", str(ref or "")):
        part = part.strip()
        if not part:
            continue
        if "::" in part:
            call_id, field = (piece.strip() for piece in part.split("::", 1))
            if call_id:
                calls.add(call_id)
            if call_id and field:
                fields.setdefault(call_id, set()).add(_normalize_field_path(field))
            continue
        calls.add(part)
    return calls, fields


def _record_matches_ref(
    record: Any, calls: set[str], fields: Mapping[str, set[str]]
) -> bool:
    call_id = str(getattr(record, "call_id", "") or "")
    tool = str(getattr(record, "tool", "") or "")
    key = call_id if call_id in calls else tool if tool in calls else ""
    if not key:
        return False
    wanted = fields.get(key) or fields.get(tool) or fields.get(call_id)
    if not wanted:
        return True
    record_field = _normalize_field_path(str(getattr(record, "field", "") or ""))
    return any(
        record_field == field or record_field.endswith("." + field)
        for field in wanted
    )


def _referenced_records(records: Sequence[Any], ref: str) -> list[Any]:
    calls, fields = _ref_targets(ref)
    if not calls:
        return []
    return [
        record
        for record in records
        if str(getattr(record, "status", "") or "") == "observed"
        and _record_matches_ref(record, calls, fields)
    ]


def _call_records(records: Sequence[Any], ref: str) -> list[Any]:
    """Observed records of the cited calls, ignoring per-field ref scoping."""
    calls, _fields = _ref_targets(ref)
    if not calls:
        return []
    return [
        record
        for record in records
        if str(getattr(record, "status", "") or "") == "observed"
        and (
            str(getattr(record, "call_id", "") or "") in calls
            or str(getattr(record, "tool", "") or "") in calls
        )
    ]


def _field_leaf(field: Any) -> str:
    return str(field or "").rsplit(".", 1)[-1]


def _find_declaration(
    declarations: Sequence[str], issue: Mapping[str, Any]
) -> dict[str, Any] | None:
    wanted = _value_key(issue.get("value"))
    wanted_role = str(issue.get("role") or "").strip().casefold()
    source_refs = _issue_source_refs(issue)
    candidates: list[tuple[int, dict[str, Any]]] = []
    for line in declarations:
        columns = _declaration_columns(line)
        if not columns or _value_key(columns[0]) != wanted:
            continue
        role = columns[1].strip().casefold()
        if wanted_role and role != wanted_role:
            continue
        ref = columns[3].strip()
        score = sum(
            1
            for source in source_refs
            if source and ref and (source in ref or ref in source)
        )
        candidates.append(
            (
                score,
                {
                    "line": line,
                    "value": columns[0],
                    "role": role,
                    "note": columns[2],
                    "ref": ref,
                },
            )
        )
    if not candidates:
        return None
    candidates.sort(key=lambda item: (-item[0], item[1]["line"]))
    return candidates[0][1]


def _parse_content_figures(content: str) -> list[Any]:
    try:
        from src.agent.grounding.figures import parse_figures_block, scan_figures

        block = parse_figures_block(content)
        return list(scan_figures(content, block))
    except Exception:
        return []


def _match_issue_figure(
    figures: Sequence[Any],
    issue: Mapping[str, Any],
    number: float | None,
    *,
    by_span: Mapping[tuple[int, int], Any] | None = None,
) -> Any | None:
    if number is None:
        return None
    span = issue.get("span")
    if not isinstance(span, (list, tuple)) or len(span) != 2:
        return None
    try:
        start, end = int(span[0]), int(span[1])
    except (TypeError, ValueError):
        return None
    if by_span is not None:
        exact = by_span.get((start, end))
    else:
        exact = next(
            (
                figure
                for figure in figures
                if figure.start == start and figure.end == end
            ),
            None,
        )
    if exact is not None:
        return exact
    overlaps = []
    for figure in figures:
        overlap = min(end, figure.end) - max(start, figure.start)
        if overlap > 0 and _numbers_close(float(figure.value), number):
            overlaps.append((overlap, figure))
    if not overlaps:
        return None
    overlaps.sort(key=lambda item: (-item[0], item[1].start))
    return overlaps[0][1]


def _parse_note_formula(note: str) -> tuple[float, list[float]] | None:
    try:
        from src.agent.grounding.policies import _formula_in_note

        evaluated = _formula_in_note(note)
        if evaluated is None:
            return None
        result, operands, _tree = evaluated
        return float(result), [float(operand) for operand in operands]
    except Exception:
        return None


def _safe_rejection_diagnostics(
    ledger: Any,
    declarations: Sequence[str],
    content: str,
    issues: Sequence[Mapping[str, Any]],
) -> list[dict[str, Any]]:
    """Diagnostics are optional feedback; never let them break validation."""
    try:
        return _rejection_diagnostics(ledger, declarations, content, issues)
    except Exception:
        return []


def _declared_count_numbers(declarations: Sequence[str]) -> list[float]:
    numbers: list[float] = []
    for line in declarations:
        columns = [part.strip() for part in re.split(r"[|｜]", line)]
        if len(columns) < 3 or columns[1].casefold() != "count":
            continue
        raw = columns[0].strip().replace(",", "").replace("，", "")
        percent = raw.endswith(("%", "％"))
        raw = raw.rstrip("%％").strip()
        try:
            number = float(raw)
        except ValueError:
            continue
        if percent:
            number /= 100.0
        if math.isfinite(number):
            numbers.append(number)
    return numbers


def _unmatched_formula_operands(
    operands: Sequence[float],
    records: Sequence[Any],
    symbol: str,
    declarations: Sequence[str],
) -> list[float]:
    """Operands with no same-symbol observed value or declared count value."""
    if not symbol:
        return list(operands)
    observed = [
        abs(value)
        for record in records
        if str(getattr(record, "status", "") or "") == "observed"
        and str(getattr(record, "symbol", "") or "") == symbol
        for value in [_finite_number(getattr(record, "value", None))]
        if value is not None
    ]
    counts = _declared_count_numbers(declarations)
    unmatched: list[float] = []
    for operand in operands:
        value = abs(float(operand))
        if value in (0.0, 1.0):
            continue
        if any(_numbers_close(value, target) for target in observed):
            continue
        if any(_numbers_close(value, target) for target in counts):
            continue
        unmatched.append(float(operand))
    return unmatched


def _find_bracket_quote_ref(
    refs: str, tools_by_call: Mapping[str, set[str]]
) -> tuple[str, str] | None:
    for match in _BRACKET_QUOTE_REF_RE.finditer(refs or ""):
        call_id = match.group("call").strip()
        path = match.group("path").strip()
        if "get_market_data" in tools_by_call.get(call_id, set()):
            return call_id, path
    return None


def _add_diagnostic(
    found: list[dict[str, Any]],
    seen: dict[str, dict[str, Any]],
    *,
    kind: str,
    value: Any,
    cluster: str,
    message: str,
    action: str,
    issue_index: int,
    exclusive: bool = True,
) -> None:
    existing = seen.get(cluster)
    if existing is not None:
        existing["issue_indexes"].append(issue_index)
        return
    item = {
        "kind": kind,
        "value": str(value),
        "cluster": cluster,
        "message": message,
        "action": action,
        "issue_indexes": [issue_index],
        "exclusive": bool(exclusive),
    }
    seen[cluster] = item
    found.append(item)


def _rejection_diagnostics(
    ledger: Any,
    declarations: Sequence[str],
    content: str,
    issues: Sequence[Mapping[str, Any]],
) -> list[dict[str, Any]]:
    """Explain actionable non-standard rejection causes without changing them.

    The upstream validator reports a single ``numeric_claim_conflict`` for
    several causes. In particular, a value written beside a currency word is
    checked against price-kind evidence; an EPS/trailingEps observation then
    disappears from that scope and the upstream text only says the result
    "does not contain it". Likewise a valid formula over observed EPS fails
    ``formula_not_anchored`` because a currency-marked result only accepts
    price-like anchors. These diagnostics make those causes legible so the
    model fixes the draft instead of cycling refs, refetching data, or
    unrolling arithmetic.
    """
    if not issues:
        return []
    records = _ledger_records(ledger)
    tools_by_call: dict[str, set[str]] = {}
    for record in records:
        call_id = str(getattr(record, "call_id", "") or "")
        tool = str(getattr(record, "tool", "") or "")
        if call_id and tool:
            tools_by_call.setdefault(call_id, set()).add(tool)
    figures = _parse_content_figures(content)
    figures_by_span = {
        (int(figure.start), int(figure.end)): figure for figure in figures
    }
    found: list[dict[str, Any]] = []
    seen: dict[str, dict[str, Any]] = {}

    for index, issue in enumerate(issues):
        if not isinstance(issue, Mapping):
            continue
        value = issue.get("value")
        if value is None:
            continue
        number = _issue_number(issue)
        declaration = _find_declaration(declarations, issue)
        role = str(issue.get("role") or (declaration or {}).get("role") or "").casefold()
        reason = str(issue.get("reason") or "").strip()
        issue_symbol = str(issue.get("symbol") or "").strip()
        figure = _match_issue_figure(
            figures, issue, number, by_span=figures_by_span
        )
        source_refs = _issue_source_refs(issue)
        declared_ref = str((declaration or {}).get("ref") or "")
        all_refs = " ".join(
            part
            for part in [declared_ref, *source_refs]
            if part
        )
        _ref_calls, ref_fields = _ref_targets(declared_ref or " ".join(source_refs))

        # 1) get_market_data is stored as flat columns, not JSON row paths.
        bracket = _find_bracket_quote_ref(all_refs, tools_by_call)
        if bracket is not None and reason in {
            "not_in_referenced_call",
            "unknown_call_id",
            "field_ref_needs_call_id",
        }:
            call_id, path = bracket
            _add_diagnostic(
                found,
                seen,
                kind="unsupported_quote_path_ref",
                value=value,
                cluster="unsupported_quote_path_ref",
                message=(
                    f"`{call_id}` 是 get_market_data，行情证据只按列名（如 `close`）记录，"
                    f"不支持 `{path}` 这种行级 JSON 路径；所以不是数值不存在。"
                    f"请改用 `{call_id}` 或 `{call_id}::close` 作 ref，并在正文保留标的、日期、来源；"
                    "不要自己按原始 JSON 拼路径。"
                ),
                action=(
                    "行情行引用改用该次调用的 call id 或 call_id::close，不要写 SYMBOL[index].field 路径。"
                ),
                issue_index=index,
            )
            continue

        observed_symbols = sorted(
            {
                str(getattr(record, "symbol", "") or "")
                for record in records
                if str(getattr(record, "status", "") or "") == "observed"
                and str(getattr(record, "symbol", "") or "")
            }
        )
        if (
            reason == "no_symbol"
            and role in {"derived", "proposed"}
            and not issue_symbol
            and len(observed_symbols) >= 2
        ):
            symbol_text = "、".join(observed_symbols[:4])
            _add_diagnostic(
                found,
                seen,
                kind="unattributed_multi_symbol",
                value=value,
                cluster=f"unattributed_multi_symbol|{value}",
                message=(
                    f"`{value}` 没有绑定到任何标的（常见于只写数字的表格单元格）；本会话同时持有"
                    f"多个标的的 observed 证据（{symbol_text}），校验器无法把它归到其中任一只。"
                    "不要把它伪装成无币种金额、只用表头/列名写单位，或给合并结果硬补标的标签；"
                    "涉及 PE×EPS 的带币种目标价、跨币种折算或跨标的合并金额，请删除该派生/合并结果"
                    "并改为定性说明，或仅分别列示有来源和币种的直接 observed 分量。"
                ),
                action=(
                    "删除未归属标的的 PE×EPS/跨币种/跨标的合并目标并定性说明；仅分别展示 observed 分量。"
                    "不要靠表头单位或补标的标签规避；只有直接 observed 的非价格指标才补回标的/call ref。"
                ),
                issue_index=index,
            )
            continue

        known_calls = set(tools_by_call)
        known_tools = {
            tool for tools in tools_by_call.values() for tool in tools
        }
        symbol_tokens = sorted(
            token
            for token in _ref_calls
            if token in observed_symbols
            and token not in known_calls
            and token not in known_tools
        )
        if symbol_tokens and declared_ref and reason in {
            "formula_not_anchored",
            "no_evidence",
            "not_in_referenced_call",
            "operand_not_observed",
            "additive_operand_not_observed",
            "unknown_call_id",
            "field_ref_needs_call_id",
        }:
            symbol_text = "、".join(f"`{token}`" for token in symbol_tokens[:3])
            _add_diagnostic(
                found,
                seen,
                kind="symbol_used_as_ref",
                value=value,
                cluster=f"symbol_used_as_ref|{symbol_text}",
                message=(
                    f"声明里的 ref 用了标的代码 {symbol_text}，不是本会话工具的 call id；"
                    "标的代码不能定位 EPS/行情等 observed 字段，所以不是「再换一个 ref 重试」就能确认。"
                    "请把直接 observed 项的 ref 改回原始工具的精确 `call_id::field`；"
                    "但对 PE×EPS 的带币种目标价、跨币种折算或跨标的合并结果，正确动作是删除该目标/合并金额"
                    "并定性说明，或仅分别展示 observed 分量——不要保留目标价后靠换 ref、重取数据或改标角色重试。"
                ),
                action=(
                    "直接 observed 的非价格指标改回精确 call_id::field；带币种的 PE×EPS/跨币种/跨标的"
                    "派生目标删除并定性。不要用 symbol 当 ref，不要重取数据或改标角色。"
                ),
                issue_index=index,
            )
            continue

        if reason == "not_in_referenced_call" or role == "observed":
            referenced = _referenced_records(records, declared_ref or " ".join(source_refs))
            matches: list[Any] = []
            if number is not None:
                for record in referenced:
                    record_value = _finite_number(getattr(record, "value", None))
                    if record_value is not None and _numbers_match_claim(
                        value, number, record_value
                    ):
                        matches.append((abs(record_value - number), record))
            matches.sort(key=lambda item: item[0])
            matches = [record for _, record in matches]
            same_symbol = [
                record
                for record in matches
                if issue_symbol and str(getattr(record, "symbol", "") or "") == issue_symbol
            ]
            other_records = [
                record
                for record in matches
                if issue_symbol
                and str(getattr(record, "symbol", "") or "")
                and str(getattr(record, "symbol", "") or "") != issue_symbol
            ]

            if reason == "not_in_referenced_call" and role == "observed":
                non_price_same = [
                    record
                    for record in same_symbol
                    if _record_is_price_kind(record) is False
                ]
                if (
                    figure is not None
                    and bool(getattr(figure, "currency", False))
                    and non_price_same
                ):
                    fields = sorted(
                        {
                            _field_leaf(getattr(record, "field", ""))
                            for record in non_price_same
                        }
                    )
                    calls = sorted(
                        {
                            str(getattr(record, "call_id", "") or "")
                            for record in non_price_same
                            if getattr(record, "call_id", "")
                        }
                    )
                    field_text = "、".join(fields[:3])
                    call_text = "、".join(f"`{item}`" for item in calls[:2])
                    _add_diagnostic(
                        found,
                        seen,
                        kind="non_price_metric_with_currency",
                        value=value,
                        cluster=(
                            "non_price_metric_with_currency|"
                            + "|".join(fields[:3])
                            + f"|{value}"
                        ),
                        message=(
                            f"`{value}` 在 {call_text} 的 {field_text}（observed）中确实存在，"
                            "但它是非价格财务指标，不是报价；当前写法把它当成了带币种的报价数字，"
                            "所以不是 ref 写错。请按非价格金额规则直接写原始数值（不挂币种后缀），"
                            "币种口径另行说明；不要把它写成 `0.94 港元` 这类报价形式，也不要换 ref、"
                            "重新取数或改标角色。"
                        ),
                        action=(
                            "按非价格金额规则写原始数值并单独说明币种口径；不要把它写成带币种的报价，也不要换 ref 或重新取数。"
                        ),
                        issue_index=index,
                    )
                    continue
                if other_records and not same_symbol:
                    other_symbols = sorted(
                        {
                            str(getattr(record, "symbol", "") or "")
                            for record in other_records
                        }
                    )
                    chosen = min(
                        other_records,
                        key=lambda record: (
                            abs(
                                (_finite_number(getattr(record, "value", None)) or 0.0)
                                - number
                            )
                            if number is not None
                            else 0.0
                        ),
                    )
                    other_text = "、".join(other_symbols[:2])
                    field_name = _field_leaf(getattr(chosen, "field", ""))
                    call_id = str(getattr(chosen, "call_id", "") or "")
                    _add_diagnostic(
                        found,
                        seen,
                        kind="value_belongs_to_other_symbol",
                        value=value,
                        cluster=f"value_belongs_to_other_symbol|{other_text}|{value}",
                        message=(
                            f"`{value}` 在账本中属于 `{other_text}`（`{call_id}` 的 `{field_name}`），"
                            f"不属于当前被归到的 `{issue_symbol}`；按 symbol 过滤后自然查不到，"
                            "不是 ref 写错或数据缺失。若只是单独引用该 observed 分量，请在数字所在句写明规范代码"
                            f" `{other_text}` 并单独列示；若这是 `{issue_symbol}` 的跨币种目标价折算，"
                            "当前门禁不支持，请删除该折算值并以原币种口径定性说明。不要重新取数。"
                        ),
                        action=(
                            f"把 `{other_text}` 的 observed 分量从 `{issue_symbol}` 的计算中删除，"
                            "或单独用规范代码列示；不要重取数据。"
                        ),
                        issue_index=index,
                    )
                    continue

        formula = _parse_note_formula(
            str((declaration or {}).get("note") or "")
        ) if declaration is not None else None

        # 2) Cross-symbol arithmetic (including proposed). Only call it
        #    cross-currency when the evidence really is FX/different currency;
        #    same-currency comparisons still need a generic multi-symbol note.
        if (
            declaration is not None
            and role in {"derived", "proposed"}
            and figure is not None
            and bool(getattr(figure, "currency", False))
            and issue_symbol
            and formula is not None
        ):
            cited = _call_records(records, declared_ref)
            other_records = [
                record
                for record in cited
                if str(getattr(record, "symbol", "") or "")
                and str(getattr(record, "symbol", "") or "") != issue_symbol
            ]
            used_other_records: list[Any] = []
            _result, formula_operands = formula
            for record in other_records:
                record_value = _finite_number(getattr(record, "value", None))
                if record_value is None:
                    continue
                if any(
                    _numbers_close(abs(record_value), abs(operand))
                    for operand in formula_operands
                ):
                    used_other_records.append(record)
            cited_symbols = {
                str(getattr(record, "symbol", "") or "")
                for record in cited
                if getattr(record, "symbol", "")
            }
            if issue_symbol in cited_symbols and used_other_records:
                used_other = {
                    str(getattr(record, "symbol", "") or "")
                    for record in used_other_records
                    if getattr(record, "symbol", "")
                }
                other_text = "、".join(sorted(used_other)[:2])
                fx_used = any(
                    str(getattr(record, "symbol", "") or "").endswith("=X")
                    or str(getattr(record, "venue", "") or "").casefold() == "forex"
                    for record in used_other_records
                )
                issue_currencies = {
                    str(getattr(record, "currency", "") or "")
                    for record in cited
                    if str(getattr(record, "symbol", "") or "") == issue_symbol
                    and getattr(record, "currency", "")
                }
                other_currencies = {
                    str(getattr(record, "currency", "") or "")
                    for record in used_other_records
                    if getattr(record, "currency", "")
                }
                cross_currency = fx_used or bool(
                    issue_currencies
                    and other_currencies
                    and issue_currencies.isdisjoint(other_currencies)
                )
                role_text = "proposed" if role == "proposed" else "derived"
                if cross_currency:
                    cluster = f"cross_currency_target|{value}"
                    kind = "cross_currency_target"
                    if role == "proposed":
                        rule_text = "改标 `proposed` 也不能绕过观测区间/公式校验"
                    else:
                        rule_text = "当前门禁要求 derived 在同一标的、同一币种内锚定"
                    message = (
                        f"`{value}` 的 {role_text} 声明把 `{issue_symbol}` 的证据与 "
                        f"`{other_text}` 的观察值放进同一个跨币种计算；{rule_text}。"
                        "请删除折算后的港元/外币目标价，仅分别列示 observed 分量并定性说明；"
                        "不要重取数据，也不要继续换 ref 或改标角色。"
                    )
                    action = (
                        "删除跨币种折算后的目标价，仅分别列示 observed 分量并定性说明；"
                        "不要换 role/ref 或重取数据。"
                    )
                else:
                    cluster = f"multi_symbol_derived|{value}"
                    kind = "multi_symbol_derived"
                    if role == "proposed":
                        rule_text = "改标 `proposed` 也不能绕过单标的区间/公式校验"
                    else:
                        rule_text = "当前门禁要求 derived 在同一标的、同一币种内锚定"
                    message = (
                        f"`{value}` 的 {role_text} 声明把 `{issue_symbol}` 的证据与 "
                        f"`{other_text}` 的观察值放进同一个跨标的计算；{rule_text}。"
                        "请拆分各自的 observed 分量并定性比较，或删除该合并数字/目标；"
                        "不要重取数据，也不要继续换 ref 或改标角色。"
                    )
                    action = (
                        "删除跨标的合并数字/目标，拆分 observed 分量并定性比较；"
                        "不要换 role/ref 或重取数据。"
                    )
                _add_diagnostic(
                    found,
                    seen,
                    kind=kind,
                    value=value,
                    cluster=cluster,
                    message=message,
                    action=action,
                    issue_index=index,
                )
                continue

        # 3) A currency-marked derived figure whose formula uses observed
        #    non-price metrics (EPS/BPS/eps_avg) as data operands.
        if (
            declaration is not None
            and role == "derived"
            and reason
            in {
                "formula_not_anchored",
                "no_evidence",
                "operand_not_observed",
                "additive_operand_not_observed",
            }
            and figure is not None
            and bool(getattr(figure, "currency", False))
            and issue_symbol
            and formula is not None
            and number is not None
        ):
            formula_result, formula_operands = formula
            if _numbers_match_claim(value, number, formula_result):
                cited = _referenced_records(records, declared_ref)
                used_non_price: list[Any] = []
                for record in cited:
                    if str(getattr(record, "symbol", "") or "") != issue_symbol:
                        continue
                    if _record_is_price_kind(record) is not False:
                        continue
                    leaf = _field_leaf(getattr(record, "field", "")).casefold()
                    call_key = str(getattr(record, "call_id", "") or "")
                    tool_key = str(getattr(record, "tool", "") or "")
                    if not (
                        ref_fields.get(call_key)
                        or ref_fields.get(tool_key)
                        or ref_fields.get("")
                    ) and leaf not in _NON_PRICE_METRIC_LEAVES:
                        continue
                    record_value = _finite_number(getattr(record, "value", None))
                    if record_value is None:
                        continue
                    if any(
                        _numbers_close(abs(record_value), abs(operand))
                        for operand in formula_operands
                    ):
                        used_non_price.append(record)
                if used_non_price:
                    fields = sorted(
                        {
                            _field_leaf(getattr(record, "field", ""))
                            for record in used_non_price
                        }
                    )
                    field_text = "、".join(fields[:3])
                    unmatched = _unmatched_formula_operands(
                        formula_operands, records, issue_symbol, declarations
                    )
                    exclusive = not unmatched
                    if exclusive:
                        message = (
                            f"`{value}` 是带币种标记的 derived，但公式实际使用的 observed 证据"
                            f"（{field_text}）是非价格财务指标；这些字段不是带币种 derived 结果的锚点，"
                            "这是本次拒绝的已确认原因（不是 ref 写错）。请删除该带币种的派生目标价/"
                            "每股金额并改为定性说明，或仅按各自规则分别展示直接 observed 的非价格指标；"
                            "不要把它改写成无币种数字、改乘法顺序、展开重复加法、换 ref、重取数据或改标 "
                            "proposed/observed 来让它通过。"
                        )
                    else:
                        unmatched_text = "、".join(
                            f"{item:g}" for item in unmatched[:3]
                        )
                        message = (
                            f"`{value}` 是带币种标记的 derived，公式使用的 observed 证据"
                            f"（{field_text}）是非价格财务指标；这些字段不是带币种 derived 结果的锚点，"
                            "这是至少一个阻塞原因（不是 ref 写错）。此外公式还有未匹配本标的 observed/"
                            f"count 的操作数（{unmatched_text}），请一并补齐或删除；保守做法是删除该"
                            "带币种派生目标价/每股金额并改为定性说明，或仅按规则分别展示直接 observed 的"
                            "非价格指标。不要把它改写成无币种数字、改乘法顺序、展开重复加法、换 ref、"
                            "重取数据或改标 proposed/observed。"
                        )
                    _add_diagnostic(
                        found,
                        seen,
                        kind="derived_from_non_price_metric",
                        value=value,
                        cluster=f"derived_from_non_price_metric|{value}",
                        message=message,
                        action=(
                            "删除该带币种的派生目标价/每股金额并改为定性说明，或分别展示直接 observed 的非价格指标；"
                            "同时补齐/删除未匹配操作数；不要改写成无币种数字、重写算术、换 ref、重取数据或改标角色。"
                        ),
                        issue_index=index,
                        exclusive=exclusive,
                    )
                    continue

    return found


def _rejection_cluster_keys(
    issues: Sequence[Mapping[str, Any]], diagnostics: Sequence[Mapping[str, Any]]
) -> list[str]:
    keys = [str(item.get("cluster") or "") for item in diagnostics if item.get("cluster")]
    explained = {
        int(index)
        for item in diagnostics
        if item.get("exclusive", True)
        for index in item.get("issue_indexes", [])
        if isinstance(index, int)
    }
    for index, issue in enumerate(issues):
        if index in explained:
            continue
        detail = {
            "code": issue.get("code"),
            "reason": issue.get("reason"),
            "value": issue.get("value"),
            "role": issue.get("role"),
            "sources": sorted(str(item) for item in (issue.get("sources") or [])),
            "currencies": sorted(
                str(item) for item in (issue.get("currencies") or [])
            ),
        }
        keys.append(
            "issue:"
            + json.dumps(detail, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        )
    return list(dict.fromkeys(keys))


def _diagnostic_payload(
    diagnostics: Sequence[Mapping[str, Any]]
) -> list[dict[str, Any]]:
    return [
        {
            "kind": item.get("kind"),
            "value": item.get("value"),
            "cluster": item.get("cluster"),
            "message": item.get("message"),
            "action": item.get("action"),
        }
        for item in diagnostics[:_DIAGNOSTIC_LIMIT]
    ]


def _diagnostic_text(diagnostics: Sequence[Mapping[str, Any]]) -> str:
    if not diagnostics:
        return ""
    lines = [
        f"- 补充诊断：{item['message']}"
        for item in diagnostics[:_DIAGNOSTIC_LIMIT]
    ]
    hidden = len(diagnostics) - _DIAGNOSTIC_LIMIT
    if hidden > 0:
        lines.append(f"- ... 另有 {hidden} 类根因未展开")
    return "\n补充诊断（只解释失败原因，不改变校验结果）：\n" + "\n".join(lines)
