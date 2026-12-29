"""verify_evidence_pack_proofs, third part (ADR-034 §4.2, §3.3): the confirmations of a pack,
`confirmations/<uuid>.jws`, each checked by `verify_confirmation` for the id in its file name, the
receipt the pack is for, and the pack's own trusted keys. A confirmation proves a person's
statement was recorded by Levyrail, never that it still stands (`status_not_checked`). TEST KEYS
only."""

from __future__ import annotations

import hashlib
from typing import Any

import pytest

from levyrail import LEVYRAIL_ISSUER, canonical_bytes, verify_evidence_pack_proofs
from test_verify_evidence_pack import KID, SIGNER, jwks, key_pair, sign
from test_verify_evidence_pack_proofs import (
    ACTION_ID,
    GOOD,
    KEYS,
    VGOOD,
    VID,
    action_pack,
    make,
    run,
)

CID = "2d8b5e3a-7f2c-4c74-9c7a-4d3b8e5f9ab2"
CID2 = "3e9c6f4b-8a3d-4d85-8d8b-5e4c9f6a0bc3"
TYP = "levyrail-confirmation+jws"


def payload(cid: str = CID, **kw: Any) -> dict[str, Any]:
    return {
        "iss": LEVYRAIL_ISSUER,
        "schema": "levyrail.confirmation.v1",
        "confirmation_id": cid,
        "receipt_kind": "action",
        "receipt_id": ACTION_ID,
        "receipt_version": 1,
        "receipt_payload_sha256": "ab" * 32,
        "as": "agency",
        "channel": "session",
        "withdraws": None,
        "confirmed_at": "2026-12-25T10:00:00.123Z",
        **kw,
    }


def jws(cid: str = CID, key: Any = SIGNER, **kw: Any) -> str:
    return sign(payload(cid, **kw), key, typ=TYP)


def with_confirmations(
    files: dict[str, str | bytes], *, kind: str = "action", receipt_id: str = ACTION_ID
) -> bytes:
    body = {
        "receipt.jws": (f"{GOOD}\n" if kind == "action" else f"{VGOOD}\n").encode(),
    }
    meanings = {"receipt.jws": "receipt_signature"}
    for name, content in files.items():
        body[name] = content if isinstance(content, bytes) else content.encode()
        meanings[name] = "confirmation"
    return make(body, meanings, kind=kind, receipt_id=receipt_id)


def results(data: bytes, **over: Any) -> list[tuple[str, str]]:
    v = run(data, **over)
    assert v.confirmations is not None
    return [(c.confirmation_id, c.verdict.result) for c in v.confirmations]


def test_a_confirmation_is_checked_for_the_id_in_its_name() -> None:
    data = with_confirmations({f"confirmations/{CID}.jws": jws() + "\n"})
    v = run(data)
    assert v.pack.result == "valid"
    assert results(data) == [(CID, "valid")]
    assert v.confirmations is not None
    assert v.confirmations[0].verdict.status_not_checked is True
    assert v.confirmations[0].verdict.payload == payload()


def test_two_confirmations_are_listed_by_path_and_a_withdrawal_shows_what_it_withdraws() -> None:
    withdrawal = jws(CID2, withdraws=CID, **{"as": "client", "channel": "email_link"})
    data = with_confirmations(
        {f"confirmations/{CID2}.jws": withdrawal, f"confirmations/{CID}.jws": jws()}
    )
    assert results(data) == [(CID, "valid"), (CID2, "valid")]
    v = run(data)
    assert v.confirmations is not None
    said = v.confirmations[1].verdict.payload
    assert said is not None and said["withdraws"] == CID


def test_a_pack_with_no_confirmation_has_an_empty_list_not_none() -> None:
    assert results(action_pack()) == []


def test_a_name_that_is_not_the_confirmations_id_is_malformed() -> None:
    data = with_confirmations({f"confirmations/{CID2}.jws": jws(CID)})
    assert results(data) == [(CID2, "malformed")]


def test_a_confirmation_of_another_receipt_is_malformed_never_valid() -> None:
    other = "1c7a4d2f-6e1b-4b63-8b6f-3c2a7d4e8fa1"
    assert results(with_confirmations({f"confirmations/{CID}.jws": jws(receipt_id=other)})) == [
        (CID, "malformed")
    ]
    verification = jws(receipt_kind="verification", receipt_version=1)
    assert results(with_confirmations({f"confirmations/{CID}.jws": verification})) == [
        (CID, "malformed")
    ]


def test_a_verification_pack_checks_confirmations_of_that_verification() -> None:
    mine = jws(receipt_kind="verification", receipt_id=VID, receipt_version=1)
    data = with_confirmations(
        {f"confirmations/{CID}.jws": mine}, kind="verification", receipt_id=VID
    )
    assert results(data, expected_kind="verification", expected_receipt_id=VID) == [(CID, "valid")]
    # an action confirmation in a verification pack is for another receipt
    theirs = jws()
    data = with_confirmations(
        {f"confirmations/{CID}.jws": theirs}, kind="verification", receipt_id=VID
    )
    assert results(data, expected_kind="verification", expected_receipt_id=VID) == [
        (CID, "malformed")
    ]


def test_each_signature_result_is_kept() -> None:
    foreign = jws(key=key_pair(9))
    data = with_confirmations({f"confirmations/{CID}.jws": foreign})
    assert results(data) == [(CID, "invalid_signature")]


def test_a_retired_key_is_read_and_says_so_for_the_pack_and_the_confirmation() -> None:
    retired = {
        **KEYS,
        "keys": [{**k, "status": "retired"} if k["kid"] == KID else k for k in KEYS["keys"]],
    }
    data = with_confirmations({f"confirmations/{CID}.jws": jws()})
    v = verify_evidence_pack_proofs(
        data, retired, expected_kind="action", expected_receipt_id=ACTION_ID
    )
    assert v.pack.result == "valid_key_retired"
    assert v.confirmations is not None
    assert [c.verdict.result for c in v.confirmations] == ["valid_key_retired"]


def test_a_receipt_or_pack_jws_in_the_place_of_a_confirmation_is_malformed() -> None:
    data = with_confirmations({f"confirmations/{CID}.jws": GOOD})
    assert results(data) == [(CID, "malformed")]


@pytest.mark.parametrize(
    "raw",
    [
        b"",
        b"\n",
        b"\xff\xfe",
        "é".encode(),
        b"a" * 30000,
        b"a.b.c\r\n",
    ],
)
def test_content_that_is_not_one_jws_is_malformed_and_never_raises(raw: bytes) -> None:
    assert results(with_confirmations({f"confirmations/{CID}.jws": raw})) == [(CID, "malformed")]


def test_a_confirmation_never_changes_the_packs_own_result() -> None:
    data = with_confirmations({f"confirmations/{CID}.jws": b"junk"})
    v = run(data)
    assert v.pack.result == "valid"
    assert [s.result for s in v.signatures or []] == ["valid"]


def test_a_pack_whose_list_does_not_hold_reads_no_confirmation() -> None:
    data = with_confirmations({f"confirmations/{CID}.jws": jws()})
    v = run(data, expected_receipt_id="1c7a4d2f-6e1b-4b63-8b6f-3c2a7d4e8fa1")
    assert v.pack.result == "malformed"
    assert v.confirmations is None


def test_an_unsigned_pack_still_has_its_confirmations_checked() -> None:
    unsigned = make(
        {"receipt.jws": f"{GOOD}\n".encode(), f"confirmations/{CID}.jws": jws().encode()},
        {"receipt.jws": "receipt_signature", f"confirmations/{CID}.jws": "confirmation"},
        signed=False,
    )
    assert run(unsigned).pack.result == "unsigned"
    assert results(unsigned) == [(CID, "valid")]


def lined(data: bytes) -> list[tuple[int, str]]:
    v = run(data)
    assert v.confirmations is not None
    return [(c.line, c.verdict.result) for c in v.confirmations]


def test_a_real_jws_with_a_carriage_return_or_a_space_after_it_is_malformed() -> None:
    good = jws()
    for tail in ("\r\n", "\r", " "):
        data = with_confirmations({f"confirmations/{CID}.jws": good + tail})
        assert results(data) == [(CID, "malformed")], repr(tail)
    assert results(with_confirmations({f"confirmations/{CID}.jws": good})) == [(CID, "valid")]
    assert results(with_confirmations({f"confirmations/{CID}.jws": good + "\n"})) == [
        (CID, "valid")
    ]


def test_each_line_of_a_confirmation_file_has_its_own_verdict_as_in_receipt_jws() -> None:
    # ADR-034 §4.2: a re-signing adds a line; the verdicts come one per line, in order
    good = jws()
    name = f"confirmations/{CID}.jws"
    data = with_confirmations({name: good + "\n" + good + "\n"})
    assert lined(data) == [(0, "valid"), (1, "valid")]
    assert results(data) == [(CID, "valid"), (CID, "valid")]
    # a bad line does not hide the good ones, and a blank line is a line that is malformed
    data = with_confirmations({name: good + "\n" + "junk\n" + good + "\n\n" + good})
    assert lined(data) == [
        (0, "valid"),
        (1, "malformed"),
        (2, "valid"),
        (3, "malformed"),
        (4, "valid"),
    ]
    # a re-signing is checked for the same receipt: a line of another receipt is malformed alone
    other = jws(receipt_id="1c7a4d2f-6e1b-4b63-8b6f-3c2a7d4e8fa1")
    data = with_confirmations({name: good + "\n" + other + "\n"})
    assert lined(data) == [(0, "valid"), (1, "malformed")]


def test_a_file_of_more_lines_than_the_work_left_is_one_malformed_verdict() -> None:
    # 2000 lines of work for all the JWS files of a pack (a bound of this library's, as the
    # TypeScript verifier's): a file past it is one bad line, and its anchors are `not_checked`
    name = f"confirmations/{CID}.jws"
    # (the line of `receipt.jws` takes one of them)
    assert len(lined(with_confirmations({name: "\n" * 1999}))) == 1999
    assert lined(with_confirmations({name: "\n" * 2000})) == [(0, "malformed")]


def test_every_line_of_a_re_signed_confirmation_is_matched_to_the_receipt_on_its_own() -> None:
    version, sha = _receipt_facts(with_confirmations({}))
    name = f"confirmations/{CID}.jws"
    right = jws(receipt_version=version, receipt_payload_sha256=sha)
    wrong = jws(receipt_version=version, receipt_payload_sha256="00" * 32)
    assert _match(with_confirmations({name: right + "\n" + wrong + "\n"})) == [True, False]


def test_a_confirmation_of_another_receipt_is_malformed_even_when_it_is_not_trusted() -> None:
    # a wrong issuer would be its own result; for another receipt it is malformed first
    other = "1c7a4d2f-6e1b-4b63-8b6f-3c2a7d4e8fa1"
    data = with_confirmations(
        {f"confirmations/{CID}.jws": jws(receipt_id=other, iss="https://evil.example")}
    )
    assert results(data) == [(CID, "malformed")]
    data = with_confirmations({f"confirmations/{CID}.jws": jws(iss="https://evil.example")})
    assert results(data) == [(CID, "wrong_issuer")]


def _receipt_facts(data: bytes) -> tuple[int, str]:
    """The version and canonical payload hash of the pack's own signed receipt."""
    said = run(data).signatures[0].payload
    assert said is not None
    return int(said.get("receipt_version", 1)), hashlib.sha256(canonical_bytes(said)).hexdigest()


def _match(data: bytes) -> list[bool | None]:
    v = run(data)
    assert v.confirmations is not None
    return [c.receipt_match for c in v.confirmations]


def test_a_confirmation_says_whether_it_names_the_receipt_the_pack_holds() -> None:
    version, sha = _receipt_facts(with_confirmations({}))
    name = f"confirmations/{CID}.jws"
    ok = with_confirmations({name: jws(receipt_version=version, receipt_payload_sha256=sha)})
    assert results(ok) == [(CID, "valid")] and _match(ok) == [True]
    wrong_hash = with_confirmations(
        {name: jws(receipt_version=version, receipt_payload_sha256="00" * 32)}
    )
    assert results(wrong_hash) == [(CID, "valid")] and _match(wrong_hash) == [False]
    wrong_version = with_confirmations(
        {name: jws(receipt_version=version + 1, receipt_payload_sha256=sha)}
    )
    assert _match(wrong_version) == [False]


def test_the_match_is_unknown_when_nothing_proves_it() -> None:
    version, sha = _receipt_facts(with_confirmations({}))
    name = f"confirmations/{CID}.jws"
    # a confirmation that is not valid says nothing about the receipt it names
    bad = with_confirmations(
        {name: jws(key=key_pair(99), receipt_version=version, receipt_payload_sha256=sha)}
    )
    assert results(bad) == [(CID, "invalid_signature")]
    assert _match(bad) == [None]
    # a pack whose receipt signature does not verify holds no payload to compare with
    data = make(
        {
            "receipt.jws": b"a.b.c\n",
            name: jws(receipt_version=version, receipt_payload_sha256=sha).encode(),
        },
        {"receipt.jws": "receipt_signature", name: "confirmation"},
    )
    assert _match(data) == [None]


def _padded(length: int) -> str:
    """The header and signature of a real confirmation JWS around junk, `length` characters long."""
    h, _, signature = jws().split(".")
    return h + "." + "A" * (length - len(h) - len(signature) - 2) + "." + signature


def test_the_longest_confirmation_in_a_pack_is_22036_characters_and_one_line_feed() -> None:
    name = f"confirmations/{CID}.jws"

    def verdict(content: str) -> Any:
        v = run(with_confirmations({name: content}))
        assert v.confirmations is not None
        return v.confirmations[0].verdict

    for content in (_padded(22036), _padded(22036) + "\n"):
        got = verdict(content)
        assert (got.result, got.kid is not None) == ("invalid_signature", True)  # read, not cut
    for content in (_padded(22037), _padded(22037) + "\n"):
        got = verdict(content)
        assert (got.result, got.kid) == ("malformed", None)


def test_a_verification_pack_matches_a_confirmation_at_version_1_by_the_payload_hash() -> None:
    over: dict[str, Any] = {"expected_kind": "verification", "expected_receipt_id": VID}
    name = f"confirmations/{CID}.jws"
    base = with_confirmations({}, kind="verification", receipt_id=VID)
    said = run(base, **over).signatures[0].payload
    assert said is not None
    sha = hashlib.sha256(canonical_bytes(said)).hexdigest()
    fields: dict[str, Any] = {
        "receipt_kind": "verification",
        "receipt_id": VID,
        "receipt_version": 1,
    }

    def match(**more: Any) -> Any:
        content = jws(**{**fields, **more})
        data = with_confirmations({name: content}, kind="verification", receipt_id=VID)
        v = run(data, **over)
        assert v.confirmations is not None
        return v.confirmations[0].receipt_match

    assert match(receipt_payload_sha256=sha) is True
    assert match(receipt_payload_sha256="00" * 32) is False


def test_the_confirmation_results_of_a_whole_pack_are_bounded() -> None:
    # thousands of files of 64 lines each must not become hundreds of thousands of results: a
    # file that would take the pack past the bound is one `malformed` check (at most one result
    # per file beyond it)
    many = "".join("a" * 40 + "\n" for _ in range(64))
    files: dict[str, str | bytes] = {
        f"confirmations/00000000-0000-4000-8000-{i:012d}.jws": many for i in range(200)
    }
    got = results(with_confirmations(files))
    assert len(files) <= len(got) <= 4096 + len(files)
    assert {r for _, r in got} == {"malformed"}
    # a pack that stays inside the bound keeps one result per line
    few = dict(list(files.items())[:3])
    assert len(results(with_confirmations(few))) == 3 * 64


OTHER_KID = "lr-202612-0b2c3d4e"


def test_a_confirmation_that_is_not_trusted_never_has_a_match() -> None:
    version, sha = _receipt_facts(with_confirmations({}))
    named: dict[str, Any] = {"receipt_version": version, "receipt_payload_sha256": sha}
    # the pack's own key stays active; the confirmations are signed by a second key
    second = jwks(key_pair(8), OTHER_KID, status="revoked")["keys"][0]
    keys = {**KEYS, "keys": [*KEYS["keys"], second]}
    revoked = sign(payload(**named), key_pair(8), kid=OTHER_KID, typ=TYP)
    for content, result in (
        (revoked, "key_revoked"),
        (jws(**named, iss="https://evil.example"), "wrong_issuer"),
    ):
        data = with_confirmations({f"confirmations/{CID}.jws": content})
        v = verify_evidence_pack_proofs(
            data, keys, expected_kind="action", expected_receipt_id=ACTION_ID
        )
        assert v.confirmations is not None
        assert [(c.verdict.result, c.receipt_match) for c in v.confirmations] == [(result, None)]


def test_only_a_trusted_receipt_signature_gives_a_fact_to_match_with() -> None:
    from levyrail._evidence_pack_proofs import _receipt_facts as facts_of
    from levyrail._verify_receipt import SignatureVerdict

    said = {"receipt_version": 1, "action_id": ACTION_ID}
    assert facts_of([SignatureVerdict("key_revoked", KID, None, said)]) == set()
    assert facts_of([SignatureVerdict("wrong_issuer", KID, None, said)]) == set()
    assert len(facts_of([SignatureVerdict("valid", KID, said)])) == 1


def test_the_issuer_the_caller_names_is_the_one_a_confirmation_is_read_with() -> None:
    from levyrail._evidence_pack_proofs import _confirmation as read

    other = {**KEYS, "issuer": "https://other.example"}
    line = jws(iss="https://other.example")
    for keys, issuer, want in (
        (other, "https://other.example", "valid"),
        (other, None, "wrong_issuer"),
        (KEYS, "https://other.example", "wrong_issuer"),
    ):
        got = read(CID, 0, line, keys, "action", ACTION_ID, issuer, set())
        assert got.verdict.result == want
