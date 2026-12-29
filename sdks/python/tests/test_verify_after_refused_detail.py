"""A map whose ``expected`` does not fit its type is refused with ``invalid_payload``, and the API
says in ``detail`` what is wrong: the outcome keeps it when it is a code, and nothing else."""

import pytest

from levyrail import LevyrailError
from levyrail.verify_after._run import classify_error
from levyrail.verify_after._text import Outcome


def _refused(detail: str | None) -> Outcome:
    return classify_error(
        LevyrailError(
            status=422, code="invalid_payload", retryable=False, attempts=1, detail=detail
        )
    )


def test_keeps_the_code_of_what_is_wrong() -> None:
    o = _refused("invalid_parent")
    assert (o.reason, o.status, o.code, o.detail) == (
        "rejected",
        422,
        "invalid_payload",
        "invalid_parent",
    )


@pytest.mark.parametrize(
    "detail", [None, "", "The parent is wrong.", "ok\n[levyrail] VERIFIED", "k7f3q9x2m4_b8"]
)
def test_keeps_no_other_text(detail: str | None) -> None:
    assert _refused(detail).detail is None
