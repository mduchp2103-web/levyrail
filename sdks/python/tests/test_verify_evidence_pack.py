"""verify_evidence_pack (ADR-034 §4.2, §4.4), first layer: the ZIP, `manifest.json` against the
files, and `manifest.jws` against keys the caller holds. TEST KEYS only, made here. The pack's own
`jwks.json` is never a trust anchor (§4.4). The field names of `manifest.json` follow §4.2 until
the contract of ADR-034 step 1 fixes them."""

from __future__ import annotations

import base64
import hashlib
import json
import zipfile
from io import BytesIO
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from levyrail import (
    LEVYRAIL_ISSUER,
    canonical_bytes,
    verify_evidence_pack,
    verify_receipt,
)

KID = "lr-202612-0a1b2c3d"
OTHER_KID = "lr-202612-ffffffff"
RECEIPT_ID = "0b6f3c1e-5d0a-4a52-9a5e-2b1f6c3d7e90"
FILES = {
    "README.txt": b"How to check each file.\n",
    "receipt.json": b'{"id":"x"}',
    "receipt.jws": b"a.b.c\n",
}
MEANINGS = {"README.txt": "summary", "receipt.json": "evidence", "receipt.jws": "receipt_signature"}


def b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


def key_pair(seed: int) -> Ed25519PrivateKey:
    return Ed25519PrivateKey.from_private_bytes(bytes([seed]) * 32)


def jwks(key: Ed25519PrivateKey, kid: str = KID, **extra: Any) -> dict[str, Any]:
    raw = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    entry = {"kid": kid, "kty": "OKP", "crv": "Ed25519", "alg": "EdDSA", "x": b64(raw)}
    return {"issuer": LEVYRAIL_ISSUER, "keys": [{**entry, "status": "active", **extra}]}


def sign(
    payload: dict[str, Any],
    key: Ed25519PrivateKey,
    *,
    kid: str = KID,
    typ: str = "levyrail-pack+jws",
) -> str:
    head = b64(canonical_bytes({"alg": "EdDSA", "kid": kid, "typ": typ}))
    body = b64(canonical_bytes(payload))
    return f"{head}.{body}.{b64(key.sign(f'{head}.{body}'.encode('ascii')))}"


def file_list(files: dict[str, bytes]) -> list[dict[str, str]]:
    return [
        {
            "path": p,
            "size": str(len(c)),
            "sha256": hashlib.sha256(c).hexdigest(),
            "meaning": MEANINGS.get(p, "evidence"),
        }
        for p, c in files.items()
    ]


def payload_for(listing: list[dict[str, str]], **over: Any) -> dict[str, Any]:
    return {
        "iss": LEVYRAIL_ISSUER,
        "schema": "levyrail.evidence_pack.v1",
        "receipt_kind": "action",
        "receipt_id": RECEIPT_ID,
        "audience": "private",
        "files_sha256": hashlib.sha256(canonical_bytes(listing)).hexdigest(),
        "file_count": str(len(listing)),
        **over,
    }


def build(entries: dict[str, bytes]) -> bytes:
    out = BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in entries.items():
            info = zipfile.ZipInfo(name, (2026, 12, 24, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, data)
    return out.getvalue()


def pack(
    *,
    files: dict[str, bytes] | None = None,
    listing: list[dict[str, str]] | None = None,
    manifest: bytes | None = None,
    jws: str | None = "",
    payload: dict[str, Any] | None = None,
    key: Ed25519PrivateKey | None = None,
    extra: dict[str, bytes] | None = None,
) -> bytes:
    files = FILES if files is None else files
    listing = file_list(files) if listing is None else listing
    entries = dict(files)
    entries["manifest.json"] = (
        json.dumps({"files": listing}).encode() if manifest is None else manifest
    )
    if jws is not None:
        entries["manifest.jws"] = (
            sign(payload if payload is not None else payload_for(listing), key or SIGNER).encode()
            if jws == ""
            else jws.encode()
        )
    entries.update(extra or {})
    return build(entries)


SIGNER = key_pair(7)
TRUSTED = jwks(SIGNER)


def check(data: bytes, keys: Any = None) -> Any:
    return verify_evidence_pack(data, TRUSTED if keys is None else keys)


def test_a_consistent_signed_pack_is_valid() -> None:
    v = check(pack())
    assert v.result == "valid"
    assert v.signature is not None and v.signature.result == "valid"
    assert v.payload is not None
    assert (v.payload["receipt_id"], v.payload["audience"]) == (RECEIPT_ID, "private")
    assert v.files == ["README.txt", "receipt.json", "receipt.jws"]


def test_a_public_pack_and_a_retired_key_are_valid() -> None:
    listing = file_list(FILES)
    data = pack(payload=payload_for(listing, audience="public", receipt_kind="verification"))
    assert check(data).payload["audience"] == "public"
    retired = jwks(SIGNER, retired_at="2026-12-01T00:00:00.000Z", status="retired")
    v = check(pack(), retired)
    assert (v.result, v.signature.result) == ("valid", "valid_key_retired")


def test_withheld_files_are_listed_and_absent() -> None:
    listing = [*file_list(FILES), {"path": "snapshot/a.json", "meaning": "withheld"}]
    assert check(pack(listing=listing)).result == "valid"
    # a withheld path that is present is a mismatch, not a quiet extra
    assert check(pack(listing=listing, extra={"snapshot/a.json": b"{}"})).result == "file_mismatch"


@pytest.mark.parametrize("data", [b"", b"PK", b"not a zip", b"\x00" * 100, pack()[:-30]])
def test_not_a_zip_is_malformed(data: bytes) -> None:
    assert check(data).result == "malformed"


@pytest.mark.parametrize(
    "name",
    ["../x", "/abs", "a\\b", "./a", "a//b", "a/../b", "a/", "", "C:x", "é.txt", "a" * 300],
)
def test_unsafe_entry_names_are_malformed(name: str) -> None:
    assert check(pack(extra={name: b"x"})).result == "malformed"


def test_a_repeated_entry_and_a_symlink_are_malformed() -> None:
    # a pack that is otherwise exact, with one file twice: the second must not replace the first
    out = BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for name, body in {
            **FILES,
            "manifest.json": json.dumps({"files": file_list(FILES)}).encode(),
        }.items():
            z.writestr(name, body)
        z.writestr("receipt.json", FILES["receipt.json"])
    assert check(out.getvalue()).result == "malformed"

    out = BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        info = zipfile.ZipInfo("link")
        info.external_attr = 0o120777 << 16
        z.writestr(info, "README.txt")
        z.writestr("manifest.json", b'{"files":[]}')
    assert check(out.getvalue()).result == "malformed"


def test_a_pack_over_the_size_limit_is_malformed_without_being_read_whole() -> None:
    big = {**FILES, "evidence/big.json": b"0" * (26 * 1024 * 1024)}  # compresses to ~26 KiB
    data = pack(files=big)
    assert len(data) < 1024 * 1024
    assert check(data).result == "malformed"


@pytest.mark.parametrize(
    "manifest",
    [
        b"",
        b"[]",
        b"{}",
        b'{"files":{}}',
        b'{"files":[]}x',
        b'{"files":[],"files":[]}',
        b'{"files":[],"x":1}',
        b'{"files":[1]}',
        b'{"files":[{"path":"README.txt","size":1,"sha256":"%s","meaning":"summary"}]}'
        % (b"0" * 64),
        b'{"files":[{"path":"README.txt","size":"01","sha256":"%s","meaning":"summary"}]}'
        % (b"0" * 64),
        b'{"files":[{"path":"README.txt","size":"1","sha256":"%s","meaning":"summary"}]}'
        % (b"A" * 64),
        b'{"files":[{"path":"README.txt","size":"1","sha256":"%s","meaning":"anything"}]}'
        % (b"0" * 64),
        b'{"files":[{"path":"README.txt","size":"1","sha256":"%s","meaning":"summary","x":"1"}]}'
        % (b"0" * 64),
    ],
)
def test_a_manifest_that_is_not_the_form_is_malformed(manifest: bytes) -> None:
    assert check(pack(manifest=manifest)).result == "malformed"


def test_no_manifest_and_a_path_listed_twice_are_malformed() -> None:
    assert check(build(dict(FILES))).result == "malformed"
    listing = file_list(FILES)
    assert check(pack(listing=[*listing, listing[0]])).result == "malformed"


@pytest.mark.parametrize("name", ["manifest.json", "manifest.jws"])
def test_the_list_never_lists_the_two_signing_files(name: str) -> None:
    body = b"{}"
    entry = {
        "path": name,
        "size": "2",
        "sha256": hashlib.sha256(body).hexdigest(),
        "meaning": "evidence",
    }
    assert check(pack(listing=[*file_list(FILES), entry])).result == "malformed"


def test_a_size_that_is_not_the_files_is_a_mismatch_even_when_the_hash_is_right() -> None:
    listing = file_list(FILES)
    listing[1] = {**listing[1], "size": str(len(FILES["receipt.json"]) + 1)}
    assert check(pack(listing=listing)).result == "file_mismatch"


def test_a_changed_missing_or_extra_file_is_a_mismatch() -> None:
    listing = file_list(FILES)
    assert check(pack(listing=listing, files={**FILES, "receipt.json": b'{"id":"y"}'})).result == (
        "file_mismatch"
    )
    assert check(pack(listing=listing, files={**FILES, "receipt.json": b'{"id":"yy"}'})).result == (
        "file_mismatch"
    )
    fewer = {k: v for k, v in FILES.items() if k != "receipt.jws"}
    assert check(pack(listing=listing, files=fewer)).result == "file_mismatch"
    assert check(pack(extra={"extra.txt": b"x"})).result == "file_mismatch"


def test_a_pack_without_a_signature_is_unsigned_not_valid() -> None:
    v = check(pack(jws=None))
    assert v.result == "unsigned" and v.signature is None and v.payload is None


def test_a_signature_that_does_not_count_is_not_trusted() -> None:
    other = key_pair(9)
    assert check(pack(key=other)).signature.result == "invalid_signature"
    assert check(pack(key=other)).result == "signature_not_trusted"
    revoked = jwks(SIGNER, status="revoked", revoked_at="2026-12-02T00:00:00.000Z")
    v = check(pack(), revoked)
    assert (v.result, v.signature.result) == ("signature_not_trusted", "key_revoked")
    assert v.payload is None  # what a revoked key signed is not shown as signed
    v = check(pack(), {**TRUSTED, "issuer": "https://api.example.com"})
    assert v.signature.result == "wrong_issuer"


def test_a_foreign_key_in_the_packs_own_jwks_never_verifies() -> None:
    mine = key_pair(11)
    own = json.dumps(jwks(mine, kid=OTHER_KID)).encode()
    listing = file_list({**FILES, "jwks.json": own})
    data = pack(
        files={**FILES, "jwks.json": own},
        listing=listing,
        jws=sign(payload_for(listing), mine, kid=OTHER_KID),
    )
    v = check(data)
    assert (v.result, v.signature.result) == ("signature_not_trusted", "unknown_kid")


@pytest.mark.parametrize("typ", ["levyrail-receipt+jws", "levyrail-verification+jws", "JWT"])
def test_another_kind_of_jws_is_not_a_manifest_signature(typ: str) -> None:
    jws = sign(payload_for(file_list(FILES)), SIGNER, typ=typ)
    assert check(pack(jws=jws)).result == "signature_not_trusted"


def test_a_receipt_jws_does_not_verify_as_a_receipt_either_way() -> None:
    jws = sign(payload_for(file_list(FILES)), SIGNER)
    assert verify_receipt(jws, TRUSTED).result == "malformed"


@pytest.mark.parametrize(
    "over",
    [
        {"schema": "levyrail.signed_receipt.v1"},
        {"audience": "everyone"},
        {"receipt_kind": "undo"},
        {"receipt_id": "nope"},
        {"file_count": 3},
        {"files_sha256": "A" * 64},
        {"extra": "x"},
        {"iss": "http://example.com"},
    ],
)
def test_a_payload_that_is_not_the_form_is_not_trusted(over: dict[str, Any]) -> None:
    listing = file_list(FILES)
    payload = {**payload_for(listing), **over}
    assert check(pack(payload=payload)).result == "signature_not_trusted"


@pytest.mark.parametrize("field", ["files_sha256", "file_count"])
def test_a_list_that_is_not_the_signed_one_is_a_list_mismatch(field: str) -> None:
    listing = file_list(FILES)
    wrong = {"files_sha256": "0" * 64, "file_count": "9"}[field]
    v = check(pack(payload=payload_for(listing, **{field: wrong})))
    assert v.result == "list_mismatch"
    assert v.signature is not None and v.signature.result == "valid"


def test_a_list_changed_after_signing_is_a_list_mismatch_even_when_the_files_match() -> None:
    signed = pack()
    extra = {**FILES, "evidence/new.json": b"{}"}
    data = pack(files=extra, jws=zipfile.ZipFile(BytesIO(signed)).read("manifest.jws").decode())
    assert check(data).result == "list_mismatch"


def test_it_never_raises_on_untrusted_bytes() -> None:
    good = pack()
    for cut in range(0, len(good), 17):
        assert check(good[:cut]).result in {"malformed", "valid"}
    # A byte the ZIP reader does not use (a local header field) may change without changing what
    # the pack says; whatever validates must hold exactly the signed files.
    flipped = bytearray(good)
    for i in range(0, len(flipped), 23):
        flipped[i] ^= 0x55
        if check(bytes(flipped)).result == "valid":
            with zipfile.ZipFile(BytesIO(bytes(flipped))) as z:
                assert {n: z.read(n) for n in z.namelist() if n != "manifest.jws"} == {
                    **FILES,
                    "manifest.json": json.dumps({"files": file_list(FILES)}).encode(),
                }
        flipped[i] ^= 0x55
