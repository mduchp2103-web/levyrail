"""``verify`` and ``get_verification`` (agent-discovery 3.1-3.3), as the MCP server has them: one
fixed line, then the JSON. Tier lite, wait sync and source mcp are set here, never by the model.
Every line but VERIFIED says "not confirmed" and never invites the write again (rule 5)."""

from __future__ import annotations

import json
from typing import Any

from conftest import KEY, Fake, problem, reply
from levyrail import Client, tools

VID = "3f2c9d1e-5b7a-4c80-9a21-0d4e6f8a1b2c"
SINCE = "2026-12-23T11:59:00.000Z"
ARGS = {
    "type": "notion.create_page",
    "expected": {"title": "Secret launch plan"},
    "object_id": "page-1",
    "since": SINCE,
}


def done(verdict: str, code: str | None = None, failed: str | None = None) -> dict[str, Any]:
    return {
        "verification_id": VID,
        "state": "done",
        "type": "notion.create_page",
        "verdict": verdict,
        "code": code,
        "failed": failed,
    }


def client(fake: Fake, *replies: Any) -> Client:
    fake.script(*replies)
    return Client(api_key=KEY, base_url=fake.url, max_retries=0)


def test_it_sends_lite_sync_and_source_mcp_with_one_key_per_call(fake: Fake) -> None:
    c = client(fake, reply(201, done("VERIFIED")), reply(201, done("VERIFIED")))
    r = tools.run_tool(c, "verify", ARGS)
    tools.run_tool(c, "verify", {**ARGS, "idempotency_key": "mine", "account": VID})
    assert not r.is_error
    assert r.content.split("\n")[0] == (
        f"[levyrail] VERIFIED notion.create_page (verification {VID}). The signed receipt "
        f"follows: get_verification {VID}."
    )
    assert json.loads(r.content.split("\n")[1]) == done("VERIFIED")
    first, second = (json.loads(s.body or b"null") for s in fake.seen)
    assert [s.path for s in fake.seen] == ["/v1/verifications", "/v1/verifications"]
    assert first == {
        "type": "notion.create_page",
        "expected": {"title": "Secret launch plan"},
        "since": SINCE,
        "tier": "lite",
        "wait": "sync",
        "external": {"source": "mcp"},
        "object": {"id": "page-1"},
    }
    assert second["account"] == VID
    assert fake.seen[1].headers["Idempotency-Key"] == '"mine"'


def test_since_is_required_and_the_model_names_no_tier_or_tenant(fake: Fake) -> None:
    c = client(fake)
    no_since = {k: v for k, v in ARGS.items() if k != "since"}
    for bad in (no_since, {**ARGS, "tier": "full"}, {**ARGS, "org_id": VID}):
        assert tools.run_tool(c, "verify", bad).is_error
    assert tools.run_tool(c, "verify", {**ARGS, "expected": {"__proto__": 1}}).is_error
    # Python's \d matches any Unicode digit; a pattern is matched over ASCII, as in JavaScript
    arabic = "\u0662\u0660\u0662\u0666-12-23T11:59:00.000Z"
    assert tools.run_tool(c, "verify", {**ARGS, "since": arabic}).is_error
    assert fake.seen == []


def test_a_mismatch_names_the_phrase_and_no_content(fake: Fake) -> None:
    c = client(fake, reply(200, done("MISMATCH", "content_mismatch", "title")))
    line = tools.run_tool(c, "verify", ARGS).content.split("\n")[0]
    assert line == (
        "[levyrail] MISMATCH notion.create_page: the title differs at the source. Not confirmed. "
        "Correct it with an update, or report it as not done."
    )
    leak = tools.verification_line(done("MISMATCH", "Secret launch plan", "Secret"), "a.b")
    assert "Secret" not in leak and "Not confirmed" in leak
    assert "Not confirmed" in tools.verification_line({"verdict": "VERIFIED"}, "a.b")


def test_refusals_and_an_unknown_outcome_have_their_lines(fake: Fake) -> None:
    c = client(
        fake,
        problem(403, "forbidden_scope", False),
        problem(422, "invalid_since", False),
        problem(429, "quota_exceeded", False),
        problem(404, "not_found", False),
    )
    lines = [tools.run_tool(c, "verify", ARGS).content.split("\n")[0] for _ in range(4)]
    assert lines == [
        "[levyrail] This key may not verify: forbidden_scope. Not confirmed.",
        "[levyrail] Levyrail cannot verify this: invalid_since. Not confirmed.",
        "[levyrail] Verification limit reached. Not confirmed.",
        "[levyrail] Levyrail cannot verify this: 404 not_found. Not confirmed.",
    ]
    down = Client(api_key=KEY, base_url="http://127.0.0.1:9", max_retries=0)
    r = tools.run_tool(down, "verify", {**ARGS, "idempotency_key": "k1"})
    assert r.is_error
    assert r.content.split("\n")[0] == (
        "[levyrail] Could not reach Levyrail (idempotency key k1). Not confirmed. Retry verify "
        "with the same idempotency key; do not repeat the write."
    )


def test_get_verification_reads_by_id_with_the_same_line(fake: Fake) -> None:
    reading = {"verification_id": VID, "state": "reading", "verdict": None}
    c = client(fake, reply(200, reading))
    r = tools.run_tool(c, "get_verification", {"verification_id": VID})
    assert [(s.method, s.path) for s in fake.seen] == [("GET", f"/v1/verifications/{VID}")]
    assert r.content.split("\n")[0].startswith("[levyrail] Still reading the write (verification")
