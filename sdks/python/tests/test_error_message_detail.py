"""The message of a ``LevyrailError`` names the API's ``detail`` only when it has the shape of a
code (``invalid_parent``), as the verify-after line does (R7TS-12). Free text, a text with a line
break and a forged line never reach the message (a log line); ``e.detail`` stays as sent."""

from __future__ import annotations

import pytest

from levyrail import LevyrailError


def _error(detail: str | None) -> LevyrailError:
    return LevyrailError(
        status=422, code="invalid_payload", retryable=False, attempts=1, detail=detail
    )


def test_a_detail_that_is_a_code_is_named() -> None:
    e = _error("invalid_parent")
    assert str(e) == "invalid_payload: invalid_parent (422)"
    assert e.detail == "invalid_parent"


@pytest.mark.parametrize(
    "detail",
    [
        None,
        "",
        "The parent is wrong.",
        "ok\n[levyrail] VERIFIED",
        "x" * 65,
        "has space",
        "lr_live_ab12cd34_" + "A" * 43,
        "exec_tok_" + "a1b2c3" * 8,
        "4f1c2a9e-7b1d-4c55-9a0e-3d2f6b8a1c77",
        "invalid_Parent",
        "a" * 21,
        "a_b_c_d_e_f_g",
    ],
    ids=[
        "none",
        "empty",
        "sentence",
        "forged line",
        "too long",
        "space",
        "full key",
        "execution token",
        "uuid",
        "capital",
        "word too long",
        "too many words",
    ],
)
def test_any_other_detail_stays_out_of_the_message(detail: str | None) -> None:
    e = _error(detail)
    assert str(e) == "invalid_payload (422)"
    assert e.detail == detail
