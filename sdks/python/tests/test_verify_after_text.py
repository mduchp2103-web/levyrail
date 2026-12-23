"""ADR-033 §2.3 to §2.5: what the model reads and the values a call is built from (tests 14-16).

The wording is the one in tests/data/verify-after-lines.json, which the TypeScript core reads too.
"""

from __future__ import annotations

import json
import re
import uuid
from pathlib import Path
from typing import Any

import pytest

from levyrail.verify_after import NOT_CHECKED_REASONS, VERDICTS, Outcome, gate_message, line
from levyrail.verify_after import _text as t

CASES: list[dict[str, Any]] = json.loads(
    (Path(__file__).parent / "data" / "verify-after-lines.json").read_text()
)["cases"]


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_the_model_reads_the_fixed_wording(case: dict[str, Any]) -> None:
    outcome = Outcome(**case["outcome"])
    assert line(case["tool"], case["type"], outcome) == case["line"]
    # the gate's sentence is for a call that did not pass: a VERIFIED one has none (null)
    if case["gate_message"] is not None:
        assert gate_message(case["tool"], outcome) == case["gate_message"]
    else:
        assert outcome.state == "VERIFIED"


def test_every_state_but_verified_ends_with_the_gates_sentence_and_never_invites_a_retry() -> None:
    states = [Outcome(state=v) for v in VERDICTS if v != "VERIFIED"]
    states += [Outcome(state="READING")]
    states += [Outcome(state="NOT_CHECKED", reason=r, status=500) for r in NOT_CHECKED_REASONS]
    for o in states:
        text = line("tool_x", "notion.create_page", o)
        if o.state == "MISMATCH":
            assert text.endswith("Correct it with an update tool, or report it as not done.")
        else:
            assert text.endswith("Do not call `tool_x` again for this. Report it as not confirmed.")
            assert "try again" not in text and "retry" not in text.lower()


def test_the_closed_table_names_each_code_of_the_verdict_table() -> None:
    codes = [
        *("title", "status", "text", "properties", "wrong_parent", "author", "amount", "currency"),
        *("item_not_found", "page_not_found", "reported_not_in_channel", "reported_not_in_payment"),
        *("pending", "not_published", "provider_unavailable", "object_older_than_token"),
        *("same_second_as_token", "ambiguous", "read_truncated", "list_truncated"),
        *("reported_missing", "malformed", "invalid_plan", "account_mismatch", "scope_missing"),
        *("no_unpublish_event", "no_credential", "read_failed", "credential_can_write"),
        "payload_gone",
    ]
    for code in codes:
        assert "did not confirm" not in t.phrase(code), code


def test_no_content_reaches_the_line_even_from_a_lying_answer() -> None:
    canary = "CANARY-Launch notes"
    for o in (
        Outcome(state="MISMATCH", code=canary, failed=canary),
        Outcome(state="NOT_FOUND", code=canary),
        Outcome(state="NOT_CHECKED", reason="rejected", status=422, code=canary),
        Outcome(state="VERIFIED", verification_id=canary),
    ):
        assert "CANARY" not in line("t", "notion.create_page", o)
        assert "CANARY" not in gate_message("t", o)


def test_since_is_the_time_minus_the_margin_with_three_fraction_digits() -> None:
    now_ms = 1_766_480_000_123  # 2025-12-23T08:53:20.123Z
    assert t.since_string(now_ms, 60_000) == "2025-12-23T08:52:20.123Z"
    assert t.since_string(now_ms, 0) == "2025-12-23T08:53:20.123Z"
    assert t.since_string(1_766_480_000_000.0, 1) == "2025-12-23T08:53:19.999Z"
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", t.since_string(0, 0))


def test_a_second_attempt_after_the_same_second_goes_one_more_second_back() -> None:
    assert t.earlier_by_one_second("2025-12-23T09:32:20.123Z") == "2025-12-23T09:32:19.123Z"
    assert t.earlier_by_one_second("2025-12-23T00:00:00.000Z") == "2025-12-22T23:59:59.000Z"


def test_the_key_is_the_pinned_value_of_the_shared_vectors() -> None:
    for v in json.loads((Path(__file__).parent / "data" / "verify-after-lines.json").read_text())[
        "key_vectors"
    ]:
        assert t.idempotency_key(v["run_id"], v["call_id"], v["attempt"], v["since"]) == v["key"]


def test_a_status_that_is_not_an_http_status_is_not_shown_and_a_name_stays_on_one_line() -> None:
    for status in ("422 CANARY", True, 99, 600, None, 4.5):
        o = Outcome(state="NOT_CHECKED", reason="rejected", status=status, code="x")  # type: ignore[arg-type]
        assert line("t", "a.b", o).startswith(
            "[levyrail] NOT CONFIRMED a.b: Levyrail refused the check."
        )
    text = line("a`b\nc", "a.b\nc", Outcome(state="PENDING"))
    assert "\n" not in text and "`b" not in text


def test_the_key_is_lr_va_and_64_hex_and_each_part_changes_it() -> None:
    base = t.idempotency_key("run-1", "call-1", 1, "2025-12-23T09:32:20.123Z")
    assert re.fullmatch(r"lr-va-[0-9a-f]{64}", base)
    assert base == t.idempotency_key("run-1", "call-1", 1, "2025-12-23T09:32:20.123Z")
    others = {
        t.idempotency_key("run-2", "call-1", 1, "2025-12-23T09:32:20.123Z"),
        t.idempotency_key("run-1", "call-2", 1, "2025-12-23T09:32:20.123Z"),
        t.idempotency_key("run-1", "call-1", 2, "2025-12-23T09:32:20.123Z"),
        t.idempotency_key("run-1", "call-1", 1, "2025-12-23T09:32:20.124Z"),
    }
    assert base not in others and len(others) == 4


def test_the_call_id_is_the_frameworks_when_it_is_printable_ascii_else_a_uuid() -> None:
    assert t.call_id_for("call_abc 123") == "call_abc 123"
    assert t.call_id_for("x" * 255) == "x" * 255
    for bad in ("", "x" * 256, "tab\there", "é", "line\nbreak", None, 5):
        got = t.call_id_for(bad)
        assert str(uuid.UUID(got)) == got


def test_a_trace_id_is_kept_only_when_it_is_a_w3c_trace_id() -> None:
    good = "4bf92f3577b34da6a3ce929d0e0e4736"
    assert t.trace_id_for(good) == good
    for bad in ("0" * 32, good.upper(), good[:-1], good + "0", "", None, 7):
        assert t.trace_id_for(bad) is None


def test_the_sources_are_adr_032s_list() -> None:
    listed = "api mcp n8n sdk_ts sdk_python x402 langchain openai_agents vercel_ai"
    assert " ".join(t.SOURCES) == f"{listed} claude_agent_sdk other"
