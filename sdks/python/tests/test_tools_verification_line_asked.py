"""The line the model reads speaks of what was asked, not of what the reply says it is about
(R6PY-3, Fable audit round 6)."""

from __future__ import annotations

from conftest import Fake, reply
from levyrail import tools
from test_verify_tool import ARGS, client, done

ASKED = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"


def test_a_reply_about_another_verification_or_type_has_no_verdict() -> None:
    other = done("VERIFIED")
    other["verification_id"] = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    other["type"] = "stripe.refund"
    got = tools.verification_line(other, "the write", ASKED, type_known=False)
    assert got.startswith("[levyrail] No verdict") and "VERIFIED" not in got
    line = tools.verification_line(other, "notion.create_page")
    assert line.startswith("[levyrail] No verdict for notion.create_page")


def test_a_reply_about_what_was_asked_keeps_its_line() -> None:
    own = {**done("VERIFIED"), "verification_id": ASKED, "type": "notion.create_page"}
    assert tools.verification_line(own, "notion.create_page", ASKED).startswith(
        "[levyrail] VERIFIED notion.create_page"
    )
    assert tools.verification_line(own, "the write", ASKED, type_known=False).startswith(
        "[levyrail] VERIFIED notion.create_page"
    )


def test_through_the_tools_a_reply_for_another_verification_or_type_is_no_verdict(
    fake: Fake,
) -> None:
    c = client(
        fake,
        reply(200, {**done("VERIFIED"), "verification_id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"}),
        reply(201, {**done("VERIFIED"), "type": "stripe.refund"}),
    )
    got = tools.run_tool(c, "get_verification", {"verification_id": ASKED})
    asked_type = tools.run_tool(c, "verify", ARGS)
    assert got.content.startswith("[levyrail] No verdict")
    assert asked_type.content.startswith("[levyrail] No verdict for notion.create_page")


def test_a_verdict_of_a_record_that_is_not_finished_is_no_verdict() -> None:
    queued = {**done("VERIFIED"), "state": "queued"}
    assert tools.verification_line(queued, "notion.create_page").startswith("[levyrail] No verdict")


def test_an_id_in_another_case_is_the_same_id() -> None:
    own = {**done("VERIFIED"), "verification_id": ASKED}
    got = tools.verification_line(own, "notion.create_page", ASKED.upper(), type_known=False)
    assert got.startswith("[levyrail] VERIFIED")
