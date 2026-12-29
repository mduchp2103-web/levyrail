"""verify_evidence_pack (ADR-034 §4.2 as amended on 24/12/2026, §4.4): the ZIP, `manifest.json` in
its exact form, `manifest.jws` against keys the caller holds, the payload against the list, and
every file against its entry, in the verifier's order, for the receipt the caller expects. TEST KEYS
only, made here. The pack's own `jwks.json` is never a trust anchor (§4.4)."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import struct
import zipfile
import zlib
from io import BytesIO
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from levyrail import LEVYRAIL_ISSUER, canonical_bytes, verify_evidence_pack, verify_receipt

KID = "lr-202612-0a1b2c3d"
OTHER_KID = "lr-202612-ffffffff"
RECEIPT_ID = "0b6f3c1e-5d0a-4a52-9a5e-2b1f6c3d7e90"
OTHER_ID = "1c7a4d2f-6e1b-4b63-8b6f-3c2a7d4e8fa1"
FILES = {
    "README.txt": b"How to check each file.\n",
    "receipt.json": b'{"id":"x"}',
    "receipt.jws": b"a.b.c\n",
}
MEANING = {
    "README.txt": "readme",
    "receipt.json": "receipt",
    "receipt.jws": "receipt_signature",
    "jwks.json": "public_keys",
    "summary.pdf": "summary",
}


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


def entry(path: str, body: bytes | None, meaning: str | None = None) -> dict[str, Any]:
    return {
        "path": path,
        "meaning": meaning or MEANING.get(path, "evidence"),
        "size": None if body is None else str(len(body)),
        "sha256": None if body is None else hashlib.sha256(body).hexdigest(),
    }


def file_list(files: dict[str, bytes]) -> list[dict[str, Any]]:
    return sorted((entry(p, c) for p, c in files.items()), key=lambda e: e["path"])


def manifest_of(listing: list[dict[str, Any]], **over: Any) -> bytes:
    doc = {
        "schema": "levyrail.evidence_pack_manifest.v1",
        "receipt_kind": "action",
        "receipt_id": RECEIPT_ID,
        "audience": "private",
        "files": listing,
        **over,
    }
    return canonical_bytes(doc)


def payload_for(listing: list[dict[str, Any]], **over: Any) -> dict[str, Any]:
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
    with zipfile.ZipFile(out, "w") as z:
        for name, data in entries.items():
            info = zipfile.ZipInfo(name, (2026, 12, 24, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, data)
    return out.getvalue()


SIGNER = key_pair(7)
TRUSTED = jwks(SIGNER)


def pack(
    *,
    files: dict[str, bytes] | None = None,
    listing: list[dict[str, Any]] | None = None,
    manifest: bytes | None = None,
    manifest_over: dict[str, Any] | None = None,
    jws: str | None = "",
    payload: dict[str, Any] | None = None,
    key: Ed25519PrivateKey | None = None,
    extra: dict[str, bytes] | None = None,
) -> bytes:
    files = FILES if files is None else files
    listing = file_list(files) if listing is None else listing
    entries = {
        "manifest.json": manifest_of(listing, **(manifest_over or {}))
        if manifest is None
        else manifest
    }
    if jws is not None:
        signed = payload if payload is not None else payload_for(listing)
        entries["manifest.jws"] = (sign(signed, key or SIGNER) if jws == "" else jws).encode()
    entries.update(files)
    entries.update(extra or {})
    return build(entries)


def check(data: bytes, keys: Any = None, **over: Any) -> Any:
    args: dict[str, Any] = {"expected_kind": "action", "expected_receipt_id": RECEIPT_ID}
    return verify_evidence_pack(data, TRUSTED if keys is None else keys, **{**args, **over})


def test_a_consistent_signed_pack_is_valid() -> None:
    v = check(pack())
    assert v.result == "valid"
    assert v.audience == "private"
    assert v.signature is not None and v.signature.result == "valid"
    assert v.payload is not None and v.payload["receipt_id"] == RECEIPT_ID
    assert v.files == ["README.txt", "receipt.json", "receipt.jws"]


def test_a_retired_key_is_valid_key_retired() -> None:
    retired = jwks(SIGNER, retired_at="2026-12-01T00:00:00.000Z", status="retired")
    v = check(pack(), retired)
    assert v.result == "valid_key_retired" and v.payload is not None


def test_a_public_pack_and_a_verification_pack() -> None:
    files = {**FILES, "summary.pdf": b"%PDF"}
    listing = file_list(files)
    over = {"audience": "public"}
    data = pack(files=files, manifest_over=over, payload=payload_for(listing, **over))
    assert (check(data).result, check(data).audience) == ("valid", "public")
    over = {"receipt_kind": "verification"}
    data = pack(files=files, manifest_over=over, payload=payload_for(listing, **over))
    assert check(data, expected_kind="verification").result == "valid"
    assert check(data).result == "malformed"  # an action was expected


def test_a_withheld_snapshot_is_listed_with_null_size_and_hash_and_is_not_in_the_zip() -> None:
    listing = sorted(
        [*file_list(FILES), entry("snapshot/site.json", None, "snapshot")], key=lambda e: e["path"]
    )
    over = {"audience": "private_withheld"}
    ok = pack(listing=listing, manifest_over=over, payload=payload_for(listing, **over))
    assert check(ok).result == "valid" and check(ok).audience == "private_withheld"
    # present in the ZIP although withheld
    assert (
        check(
            pack(
                listing=listing,
                manifest_over=over,
                payload=payload_for(listing, **over),
                extra={"snapshot/site.json": b"{}"},
            )
        ).result
        == "file_mismatch"
    )
    # a private signature over a withheld list is refused
    assert check(pack(listing=listing, payload=payload_for(listing))).result == "malformed"
    assert (
        check(pack(listing=listing, manifest_over=over, payload=payload_for(listing))).result
        == "manifest_mismatch"
    )


def test_only_a_snapshot_may_be_withheld_and_a_private_list_withholds_none() -> None:
    listing = file_list(FILES)
    over = {"audience": "private_withheld"}
    listing[0] = {**listing[0], "size": None, "sha256": None}  # README.txt
    data = pack(listing=listing, manifest_over=over, payload=payload_for(listing, **over))
    assert check(data).result == "malformed"
    snap = sorted(
        [*file_list(FILES), entry("snapshot/a.json", None, "snapshot")], key=lambda e: e["path"]
    )
    assert check(pack(listing=snap, payload=payload_for(snap))).result == "malformed"
    # a private_withheld list with a snapshot that is not withheld
    both = sorted(
        [*file_list(FILES), entry("snapshot/a.json", b"{}", "snapshot")], key=lambda e: e["path"]
    )
    data = pack(
        listing=both,
        manifest_over=over,
        payload=payload_for(both, **over),
        extra={"snapshot/a.json": b"{}"},
    )
    assert check(data).result == "malformed"


@pytest.mark.parametrize("data", [b"", b"PK", b"not a zip", b"\x00" * 100, pack()[:-30]])
def test_not_a_zip_is_malformed(data: bytes) -> None:
    assert check(data).result == "malformed"


@pytest.mark.parametrize(
    "name",
    [
        "../x",
        "/abs",
        "a\\b",
        "./a",
        "a//b",
        "a/../b",
        "a/",
        "",
        "C:x",
        "é.txt",
        "a" * 300,
        "A.txt",
        ".hidden",
        "dir/",
    ],
)
def test_unsafe_entry_names_are_malformed(name: str) -> None:
    assert check(pack(extra={name: b"x"})).result == "malformed"


def test_a_repeated_entry_and_a_symlink_are_malformed() -> None:
    # a pack that is otherwise exact, with one file twice: the second must not replace the first
    out = BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        z.writestr("manifest.json", manifest_of(file_list(FILES)))
        for name, body in FILES.items():
            z.writestr(name, body)
        z.writestr("receipt.json", FILES["receipt.json"])
    assert check(out.getvalue()).result == "malformed"

    out = BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        info = zipfile.ZipInfo("link")
        info.external_attr = 0o120777 << 16
        z.writestr(info, "README.txt")
        z.writestr("manifest.json", manifest_of([]))
    assert check(out.getvalue()).result == "malformed"


def test_a_name_that_differs_between_the_directory_and_the_header_is_malformed() -> None:
    data = bytearray(pack(files={"README.txt": b"x"}))
    at = data.index(b"README.txt")  # the local header's copy
    data[at : at + 10] = b"README.xxx"
    assert check(bytes(data), expected_receipt_id=RECEIPT_ID).result == "malformed"


def test_a_pack_over_the_size_limit_is_malformed_without_being_read_whole() -> None:
    big = {**FILES, "evidence/big.json": b"0" * (26 * 1024 * 1024)}  # compresses to ~26 KiB
    data = pack(files=big)
    assert len(data) < 1024 * 1024
    assert check(data).result == "malformed"


def test_the_expected_receipt_is_the_callers_not_the_packs() -> None:
    assert check(pack(), expected_receipt_id=OTHER_ID).result == "malformed"
    assert check(pack(), expected_kind="verification").result == "malformed"


@pytest.mark.parametrize(
    "mutate",
    [
        lambda d: {**d, "x": "1"},
        lambda d: {k: v for k, v in d.items() if k != "audience"},
        lambda d: {**d, "schema": "levyrail.evidence_pack_manifest.v2"},
        lambda d: {**d, "audience": "everyone"},
        lambda d: {**d, "files": {}},
        lambda d: {**d, "files": [1]},
        lambda d: {**d, "files": [{**d["files"][0], "size": 5}]},
        lambda d: {**d, "files": [{**d["files"][0], "size": "05"}]},
        lambda d: {**d, "files": [{**d["files"][0], "sha256": "A" * 64}]},
        lambda d: {**d, "files": [{**d["files"][0], "sha256": None}]},
        lambda d: {**d, "files": [{**d["files"][0], "size": None}]},
        lambda d: {**d, "files": [{**d["files"][0], "meaning": "anything"}]},
        lambda d: {**d, "files": [{**d["files"][0], "meaning": "receipt"}]},
        lambda d: {**d, "files": [{**d["files"][0], "extra": "1"}]},
        lambda d: {**d, "files": [{**d["files"][0], "size": None, "sha256": None}]},
        lambda d: {**d, "files": list(reversed(d["files"]))},
        lambda d: {**d, "files": [*d["files"], d["files"][-1]]},
    ],
)
def test_a_manifest_that_is_not_the_form_is_malformed(mutate: Any) -> None:
    doc = json.loads(manifest_of(file_list(FILES)))
    assert check(pack(manifest=canonical_bytes(mutate(doc)))).result == "malformed"


@pytest.mark.parametrize(
    "raw",
    [
        b"",
        b"[]",
        b"{}",
        manifest_of(file_list(FILES)) + b"\n",
        json.dumps(json.loads(manifest_of(file_list(FILES))), indent=1).encode(),
        json.dumps(json.loads(manifest_of(file_list(FILES))), sort_keys=False).encode(),
        b'{"files":[],"files":[]}',
        manifest_of(file_list(FILES)).replace(b"README", b"READM\xc3\xa9"),
    ],
)
def test_manifest_bytes_are_exactly_the_jcs(raw: bytes) -> None:
    assert check(pack(manifest=raw)).result == "malformed"


def test_no_manifest_and_the_two_signing_files_in_the_list_are_malformed() -> None:
    assert check(build(dict(FILES))).result == "malformed"
    for name in ("manifest.json", "manifest.jws"):
        assert (
            check(
                pack(
                    listing=sorted([*file_list(FILES), entry(name, b"{}")], key=lambda e: e["path"])
                )
            ).result
            == "malformed"
        )


@pytest.mark.parametrize(
    ("audience", "path", "meaning"),
    [
        ("public", "evidence/a.json", "evidence"),
        ("public", "snapshot/a.json", "snapshot"),
        ("public", "rechecks/" + RECEIPT_ID + "/receipt.json", "recheck_receipt"),
    ],
)
def test_a_public_list_holds_no_private_entry(audience: str, path: str, meaning: str) -> None:
    listing = sorted([*file_list(FILES), entry(path, b"{}", meaning)], key=lambda e: e["path"])
    over = {"audience": audience}
    data = pack(
        listing=listing,
        manifest_over=over,
        payload=payload_for(listing, **over),
        extra={path: b"{}"},
    )
    assert check(data).result == "malformed"


@pytest.mark.parametrize(
    ("path", "meaning"),
    [
        ("anchors/2026-12-24.json", "merkle_inclusion"),
        ("anchors/2026-12-24.root", "merkle_root"),
        ("anchors/2026-12-24.tst", "timestamp_token"),
        ("evidence/stock_level.json", "evidence"),
        ("rechecks/" + RECEIPT_ID + "/receipt.jws", "recheck_receipt"),
        ("confirmations/" + RECEIPT_ID + ".jws", "confirmation"),
        ("summary.pdf", "summary"),
        ("jwks.json", "public_keys"),
    ],
)
def test_each_meaning_names_only_its_own_paths(path: str, meaning: str) -> None:
    files = {**FILES, path: b"x"}
    listing = sorted(
        [entry(p, c, meaning if p == path else None) for p, c in files.items()],
        key=lambda e: e["path"],
    )
    assert check(pack(files=files, listing=listing, payload=payload_for(listing))).result == "valid"
    wrong = [
        {
            **e,
            "meaning": "summary"
            if e["path"] == path and meaning != "summary"
            else ("evidence" if e["path"] == path else e["meaning"]),
        }
        for e in listing
    ]
    assert check(pack(files=files, listing=wrong, payload=payload_for(wrong))).result == "malformed"


def test_a_changed_missing_or_extra_file_is_a_file_mismatch() -> None:
    listing = file_list(FILES)
    for body in (b'{"id":"y"}', b'{"id":"yy"}'):
        v = check(pack(listing=listing, files={**FILES, "receipt.json": body}))
        assert v.result == "file_mismatch"
    fewer = {k: v for k, v in FILES.items() if k != "receipt.jws"}
    assert check(pack(listing=listing, files=fewer)).result == "file_mismatch"
    assert check(pack(extra={"extra.txt": b"x"})).result == "file_mismatch"


def test_a_size_that_is_not_the_files_is_a_mismatch_even_when_the_hash_is_right() -> None:
    listing = file_list(FILES)
    at = next(i for i, e in enumerate(listing) if e["path"] == "receipt.json")
    listing[at] = {**listing[at], "size": str(len(FILES["receipt.json"]) + 1)}
    assert check(pack(listing=listing)).result == "file_mismatch"


def test_a_pack_without_a_signature_is_unsigned_never_a_pass() -> None:
    v = check(pack(jws=None))
    assert v.result == "unsigned" and v.signature is None and v.payload is None
    assert v.audience == "private"
    # an unsigned pack with a changed file is a file mismatch, not unsigned
    assert (
        check(
            pack(jws=None, listing=file_list(FILES), files={**FILES, "receipt.json": b"changed!!!"})
        ).result
        == "file_mismatch"
    )


def test_a_signature_that_does_not_count_is_its_own_result() -> None:
    other = key_pair(9)
    assert check(pack(key=other)).result == "invalid_signature"
    revoked = jwks(SIGNER, status="revoked", revoked_at="2026-12-02T00:00:00.000Z")
    v = check(pack(), revoked)
    assert v.result == "key_revoked" and v.payload is None
    assert check(pack(), {**TRUSTED, "issuer": "https://api.example.com"}).result == "wrong_issuer"
    assert check(pack(), expected_issuer="https://api.example.com").result == "wrong_issuer"
    assert check(pack(), jwks(key_pair(8), kid=OTHER_KID)).result == "unknown_kid"


def test_the_signature_comes_before_the_files() -> None:
    changed = {**FILES, "receipt.json": b"changed!!!"}
    assert check(pack(listing=file_list(FILES), files=changed, key=key_pair(9))).result == (
        "invalid_signature"
    )
    assert check(pack(listing=file_list(FILES), files=changed)).result == "file_mismatch"


def test_a_foreign_key_in_the_packs_own_jwks_never_verifies() -> None:
    mine = key_pair(11)
    own = json.dumps(jwks(mine, kid=OTHER_KID)).encode()
    files = {**FILES, "jwks.json": own}
    listing = file_list(files)
    data = pack(files=files, jws=sign(payload_for(listing), mine, kid=OTHER_KID))
    assert check(data).result == "unknown_kid"


@pytest.mark.parametrize("typ", ["levyrail-receipt+jws", "levyrail-verification+jws", "JWT"])
def test_another_kind_of_jws_is_malformed_as_a_manifest_signature(typ: str) -> None:
    jws = sign(payload_for(file_list(FILES)), SIGNER, typ=typ)
    assert check(pack(jws=jws)).result == "malformed"
    assert verify_receipt(jws, TRUSTED).result == "malformed"


def test_a_jws_over_the_limit_is_malformed() -> None:
    assert check(pack(jws="a" * 22026)).result == "malformed"


@pytest.mark.parametrize(
    "over",
    [
        {"schema": "levyrail.signed_receipt.v1"},
        {"audience": "everyone"},
        {"receipt_kind": "undo"},
        {"receipt_id": "nope"},
        {"file_count": 3},
        {"file_count": "03"},
        {"files_sha256": "A" * 64},
        {"extra": "x"},
        {"iss": "http://example.com"},
    ],
)
def test_a_payload_that_is_not_the_form_is_malformed(over: dict[str, Any]) -> None:
    assert check(pack(payload={**payload_for(file_list(FILES)), **over})).result == "malformed"


@pytest.mark.parametrize(
    "over",
    [
        {"files_sha256": "0" * 64},
        {"file_count": "9"},
        {"receipt_id": OTHER_ID},
        {"receipt_kind": "verification"},
        {"audience": "public"},
        {"audience": "private_withheld"},
    ],
)
def test_a_payload_that_is_not_the_list_is_a_manifest_mismatch(over: dict[str, Any]) -> None:
    v = check(pack(payload=payload_for(file_list(FILES), **over)))
    assert v.result == "manifest_mismatch"
    assert v.signature is not None and v.signature.result == "valid"
    assert v.payload is None


def test_a_list_changed_after_signing_is_a_manifest_mismatch_even_when_the_files_match() -> None:
    signed = zipfile.ZipFile(BytesIO(pack())).read("manifest.jws").decode()
    files = {**FILES, "evidence/new.json": b"{}"}
    assert check(pack(files=files, jws=signed)).result == "manifest_mismatch"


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
                assert {n: z.read(n) for n in z.namelist() if not n.startswith("manifest")} == FILES
        flipped[i] ^= 0x55
    assert check(None).result == "malformed"  # type: ignore[arg-type]


# What C3's contract (packages/contracts/src/api/evidence-pack.ts) adds to the form


def test_an_anchor_period_must_be_a_date_that_exists() -> None:
    for day, ok in (("2026-02-28", True), ("2026-02-31", False), ("2026-04-31", False)):
        path = f"anchors/{day}.root"
        files = {**FILES, path: b"x"}
        listing = sorted(
            [entry(p, c, "merkle_root" if p == path else None) for p, c in files.items()],
            key=lambda e: e["path"],
        )
        v = check(pack(files=files, listing=listing, payload=payload_for(listing)))
        assert (v.result == "valid") is ok, day


def test_a_public_list_is_allowed_for_either_kind_in_v1() -> None:
    listing = file_list(FILES)
    over = {"receipt_kind": "verification", "audience": "public"}
    data = pack(manifest_over=over, payload=payload_for(listing, **over))
    v = check(data, expected_kind="verification")
    assert (v.result, v.audience) == ("valid", "public")
    assert check(pack(manifest_over=over, jws=None), expected_kind="verification").result == (
        "unsigned"
    )


def test_a_listed_file_over_the_pack_limit_is_malformed_not_a_mismatch() -> None:
    listing = file_list(FILES)
    listing[0] = {**listing[0], "size": str(25 * 1024 * 1024 + 1)}
    assert check(pack(listing=listing)).result == "malformed"
    listing[0] = {**listing[0], "size": str(25 * 1024 * 1024)}
    assert check(pack(listing=listing)).result == "file_mismatch"


# The ZIP refusals of ADR-034 §4.2 (amended 24/12/2026): each is `malformed`, never "not listed"


class Unseekable(io.RawIOBase):
    """A write-only stream: `zipfile` then writes data descriptors (flag bit 3)."""

    def __init__(self) -> None:
        self.parts: list[bytes] = []

    def writable(self) -> bool:
        return True

    def write(self, b: Any) -> int:
        self.parts.append(bytes(b))
        return len(b)


def streamed(entries: dict[str, bytes]) -> bytes:
    sink = Unseekable()
    with zipfile.ZipFile(sink, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in entries.items():
            z.writestr(zipfile.ZipInfo(name, (2026, 12, 24, 0, 0, 0)), data)
    return b"".join(sink.parts)


def full_entries(**more: bytes) -> dict[str, bytes]:
    listing = file_list(FILES)
    return {
        "manifest.json": manifest_of(listing),
        "manifest.jws": sign(payload_for(listing), SIGNER).encode(),
        **FILES,
        **more,
    }


def test_flag_bit_3_is_refused_outright_whatever_the_descriptor_says() -> None:
    # ADR-034 §4.2: Levyrail writes the sizes up front, so nothing honest sets it
    assert check(streamed(full_entries())).result == "malformed"
    for sign_it in (True, False):  # the 16-byte descriptor and the 12-byte one
        zeros = {"flags": 0x8, "crc": 0, "csize": 0, "usize": 0}
        both = {"flags": 0x8}
        data = raw_zip(full_entries(), local=zeros, central=both, signed_descriptor=sign_it)
        assert check(data).result == "malformed"
        data = raw_zip(full_entries(), local=both, central=both, signed_descriptor=sign_it)
        assert check(data).result == "malformed"
        deflated = raw_zip(
            full_entries(), stored=_all_deflated(full_entries()), central=both, local=both,
            signed_descriptor=sign_it,
        )  # fmt: skip
        assert check(deflated).result == "malformed"


@pytest.mark.parametrize("method", [zipfile.ZIP_BZIP2, zipfile.ZIP_LZMA])
def test_only_stored_and_deflate_are_read(method: int) -> None:
    out = BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for name, body in full_entries().items():
            info = zipfile.ZipInfo(name, (2026, 12, 24, 0, 0, 0))
            info.compress_type = method
            z.writestr(info, body)
    assert check(out.getvalue()).result == "malformed"


def test_an_archive_comment_and_bytes_after_the_end_record_are_malformed() -> None:
    good = pack()
    assert check(good).result == "valid"
    assert check(good + b"x").result == "malformed"
    out = BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for name, body in full_entries().items():
            z.writestr(name, body)
        z.comment = b"hello"
    assert check(out.getvalue()).result == "malformed"


def test_a_zip64_record_is_malformed() -> None:
    out = BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for name, body in full_entries().items():
            info = zipfile.ZipInfo(name, (2026, 12, 24, 0, 0, 0))
            info.extra = b"\x01\x00\x00\x00"  # a ZIP64 extra field, empty
            z.writestr(info, body)
    assert check(out.getvalue()).result == "malformed"
    out = BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for name, body in full_entries().items():
            z.writestr(name, body)
    raw = bytearray(out.getvalue())
    eocd = len(raw) - 22
    raw[eocd:eocd] = b"PK\x06\x07" + bytes(16)  # a ZIP64 locator before the end record
    assert check(bytes(raw)).result == "malformed"


def test_an_unlisted_entry_over_the_limit_is_a_file_mismatch_and_is_not_inflated() -> None:
    huge = b"0" * (26 * 1024 * 1024)  # compresses to ~26 KiB
    v = check(pack(extra={"evidence/huge.json": huge}))
    assert v.result == "file_mismatch"


def test_a_listed_entry_that_inflates_past_its_size_is_a_file_mismatch() -> None:
    listing = file_list(FILES)
    huge = {**FILES, "receipt.json": b"0" * (26 * 1024 * 1024)}
    assert check(pack(listing=listing, files=huge)).result == "file_mismatch"


def test_a_manifest_or_signature_entry_over_the_limit_is_malformed() -> None:
    assert check(pack(manifest=b" " * (26 * 1024 * 1024))).result == "malformed"
    assert check(pack(jws="a" * (26 * 1024 * 1024))).result == "malformed"


def test_an_encrypted_entry_is_malformed_not_merely_a_bad_file() -> None:
    raw = bytearray(pack())
    with zipfile.ZipFile(BytesIO(bytes(raw))) as z:
        infos = z.infolist()
    central = [m for m in range(len(raw) - 3) if raw[m : m + 4] == b"PK\x01\x02"]
    assert len(central) == len(infos)
    # only a listed file: its bytes cannot be read, but the refusal is the pack's, not the file's
    at = next(n for n, i in enumerate(infos) if i.filename == "receipt.json")
    raw[infos[at].header_offset + 6] |= 0x01  # general purpose flag, bit 0: encrypted
    raw[central[at] + 8] |= 0x01
    assert check(bytes(raw)).result == "malformed"


def test_a_listed_file_with_one_more_byte_is_a_file_mismatch() -> None:
    # a prefix of the file is the listed file: reading to the size alone would pass it
    listing = file_list(FILES)
    longer = {**FILES, "receipt.json": FILES["receipt.json"] + b"x"}
    assert check(pack(listing=listing, files=longer)).result == "file_mismatch"


# The ZIP read as every reader reads it (ADR-034 §4.2): the central directory, the local headers and
# the end record all say the same, the entries tile the file, and nothing else is in it. Packs
# here are written by hand so that each field can differ.

_LOCAL = struct.Struct("<4s5H3L2H")
_CENTRAL = struct.Struct("<4s6H3L5H2L")
_END = struct.Struct("<4s4H2LH")


def raw_zip(
    files: dict[str, bytes],
    *,
    local: dict[str, Any] | None = None,
    central: dict[str, Any] | None = None,
    end: dict[str, Any] | None = None,
    prefix: bytes = b"",
    gap: bytes = b"",
    tail: bytes = b"",
    stored: dict[str, tuple[bytes, dict[str, Any]]] | None = None,
    signed_descriptor: bool = True,
    descriptor: bool = True,
    order: list[str] | None = None,
) -> bytes:
    """Stored entries with every field of the three records settable. `local`, `central` and `end`
    replace a field for every entry (or the end record); the default is a plain, honest ZIP."""
    out = bytearray(prefix)
    records: list[tuple[int, dict[str, Any]]] = []
    names: list[str] = []
    for name, body in files.items():
        names.append(name)
        raw, fields = (stored or {}).get(name, (body, {}))
        base = {
            "flags": 0,
            "method": 0,
            "crc": zlib.crc32(body),
            "csize": len(body),
            "usize": len(body),
            "extra": b"",
            "name": name.encode(),
            "eattr": 0o100644 << 16,
            "disk": 0,
            "sig": b"PK\x03\x04",
            "need": 20,
            "comment": b"",
            **fields,
        }
        lf, cf = {**base, **(local or {})}, {**base, **(central or {})}
        records.append((len(out), cf))
        head = _LOCAL.pack(
            lf["sig"], lf["need"], lf["flags"], lf["method"], 0, 33, lf["crc"], lf["csize"],
            lf["usize"], len(lf["name"]), len(lf["extra"]),
        )  # fmt: skip
        out += head + lf["name"] + lf["extra"] + raw
        if cf["flags"] & 0x8 and descriptor:  # a data descriptor, with the directory's values
            sig = b"PK\x07\x08" if signed_descriptor else b""
            out += sig + struct.pack("<3L", cf["crc"], cf["csize"], cf["usize"])
    out += gap
    start = len(out)
    if order is not None:  # the directory lists the entries in this order, not the file's
        by_name = dict(zip(names, records, strict=True))
        records = [by_name[n] for n in order]
    for offset, cf in records:
        out += _CENTRAL.pack(
            b"PK\x01\x02", 0x031E, cf["need"], cf["flags"], cf["method"], 0, 33, cf["crc"],
            cf["csize"], cf["usize"], len(cf["name"]), len(cf["extra"]), len(cf["comment"]),
            cf["disk"], 0, cf["eattr"], offset,
        )  # fmt: skip
        out += cf["name"] + cf["extra"] + cf["comment"]
    n = len(records)
    e = {
        "disk": 0, "cd_disk": 0, "n_disk": n, "n": n, "size": len(out) - start, "offset": start,
        "comment": 0, **(end or {}),
    }  # fmt: skip
    out += _END.pack(
        b"PK\x05\x06",
        e["disk"],
        e["cd_disk"],
        e["n_disk"],
        e["n"],
        e["size"],
        e["offset"],
        e["comment"],
    )
    return bytes(out) + tail


def test_the_hand_written_zip_of_the_tests_is_honest() -> None:
    assert check(raw_zip(full_entries())).result == "valid"


def evil(**fields: Any) -> dict[str, Any]:
    return fields


ZIP64_EXTRA = struct.pack("<HH", 0x0001, 0)
UNICODE_PATH = struct.pack("<HHBL", 0x7075, 5, 1, 0) + b""


@pytest.mark.parametrize(
    ("where", "fields"),
    [
        ("local", evil(extra=ZIP64_EXTRA)),
        ("local", evil(extra=ZIP64_EXTRA, csize=0xFFFFFFFF, usize=0xFFFFFFFF)),
        ("local", evil(flags=0x1)),
        ("local", evil(flags=0x40)),
        ("local", evil(flags=0x8)),  # a descriptor the directory does not announce
        ("local", evil(method=12)),
        ("local", evil(method=8)),  # the directory says stored
        ("local", evil(crc=1)),
        ("local", evil(csize=1)),
        ("local", evil(usize=1)),
        ("local", evil(extra=UNICODE_PATH)),
        ("central", evil(extra=UNICODE_PATH)),
        ("central", evil(extra=ZIP64_EXTRA)),
        ("central", evil(flags=0x2000)),
        ("central", evil(flags=0x1)),
        ("central", evil(flags=0x8)),  # announces a descriptor the local header does not have
        ("central", evil(eattr=0x10)),  # a DOS directory
        ("central", evil(eattr=(0o100644 << 16) | 0x10)),
        ("central", evil(csize=0xFFFFFFFF, usize=0xFFFFFFFF)),
        ("central", evil(method=12)),
    ],
)
def test_a_local_header_and_the_directory_must_agree_and_hold_nothing_unlisted(
    where: str, fields: dict[str, Any]
) -> None:
    data = (
        raw_zip(full_entries(), local=fields)
        if where == "local"
        else raw_zip(full_entries(), central=fields)
    )
    assert check(data).result == "malformed"


def test_a_name_with_a_nul_is_not_read_as_the_name_before_it() -> None:
    files = {
        ("receipt.json\x00evil" if k == "receipt.json" else k): v for k, v in full_entries().items()
    }
    assert check(raw_zip(files)).result == "malformed"


@pytest.mark.parametrize(
    "end",
    [
        evil(comment=5),
        evil(n=1, n_disk=1),
        evil(n=60000, n_disk=60000),
        evil(n=4, n_disk=4),
        evil(n_disk=3),
        evil(disk=1),
        evil(cd_disk=1),
        evil(offset=0),
        evil(size=1),
    ],
)
def test_the_end_record_says_exactly_what_the_file_holds(end: dict[str, Any]) -> None:
    assert check(raw_zip(full_entries(), end=end)).result == "malformed"


def test_bytes_before_the_first_entry_or_between_the_parts_are_malformed() -> None:
    entries = full_entries()
    assert check(raw_zip(entries, prefix=b"junk")).result == "malformed"
    # a whole good archive behind an evil one's entries: a reader that follows the recorded offsets
    # (Go, Node) and one that shifts them (Python's zipfile) would extract different files
    forged = raw_zip({**entries, "receipt.json": b'{"id":"FORGED"}'})
    local_part = forged[: forged.index(b"PK\x01\x02")]
    assert check(local_part + raw_zip(entries)).result == "malformed"
    good = raw_zip(entries)
    assert check(good[:-22] + b"gap" + good[-22:]).result == "malformed"
    assert check(good + b"x").result == "malformed"


def test_an_entry_hidden_between_two_others_is_malformed() -> None:
    entries = full_entries()
    names = list(entries)
    good = raw_zip(entries)
    hidden = raw_zip({"hidden.txt": b"x"})
    local_hidden = hidden[: hidden.index(b"PK\x01\x02")]
    # insert a local record after the first entry, before the second: the directory does not name it
    with zipfile.ZipFile(BytesIO(good)) as z:
        second = z.infolist()[1].header_offset
    shifted = good[:second] + local_hidden + good[second:]
    assert names and check(shifted).result == "malformed"


def test_the_total_of_the_listed_sizes_is_bounded() -> None:
    big = b"\x00" * (20 * 1024 * 1024)
    names = [f"evidence/c{i}.json" for i in range(20)]
    files = {n: big for n in names}
    listing = file_list(files)
    data = pack(files=files, listing=listing)
    assert len(data) < 25 * 1024 * 1024
    assert check(data).result == "malformed"


def test_a_manifest_of_a_million_empty_arrays_is_refused_without_building_them() -> None:
    raw = b'{"audience":"private","files":[' + b"[]," * 5_000_000 + b'[]],"receipt_id":"x"}'
    assert len(raw) < 25 * 1024 * 1024
    data = raw_zip({"manifest.json": raw})
    assert check(data).result == "malformed"
    objects = b'{"audience":"private","files":[' + b"{}," * 20_000 + b"{}]}"
    assert check(raw_zip({"manifest.json": objects})).result == "malformed"


def _all_deflated(entries: dict[str, bytes]) -> dict[str, tuple[bytes, dict[str, Any]]]:
    out = {}
    for name, body in entries.items():
        raw = _deflated(body)
        out[name] = (raw, {"method": 8, "csize": len(raw)})
    return out


def test_each_record_is_what_it_says_it_is() -> None:
    entries = full_entries()
    good = bytearray(raw_zip(entries))
    with zipfile.ZipFile(BytesIO(bytes(good))) as z:
        at = z.getinfo("receipt.json").header_offset  # a listed file, not the list itself
    assert good[at : at + 4] == b"PK\x03\x04"
    good[at + 3] = 0x05
    assert check(bytes(good)).result == "malformed"
    assert check(raw_zip(entries, central={"disk": 1})).result == "malformed"
    assert check(raw_zip(entries, gap=b"hidden")).result == "malformed"
    # an extra field whose record runs past its end
    assert check(raw_zip(entries, central={"extra": struct.pack("<HH", 0xCAFE, 100)})).result == (
        "malformed"
    )
    assert check(raw_zip(entries, local={"extra": b"\x01\x02\x03"})).result == "malformed"
    # a harmless record of another kind is fine
    assert check(raw_zip(entries, local={"extra": struct.pack("<HH", 0xCAFE, 0)})).result == "valid"


def test_more_than_ten_thousand_entries_is_malformed() -> None:
    # the list is exact for the first five entries; the count alone makes the rest malformed
    many = {**full_entries(), **{f"evidence/c{i}.json": b"" for i in range(9_996)}}
    assert len(many) == 10_001
    assert check(raw_zip(many)).result == "malformed"
    assert check(raw_zip({**full_entries(), "evidence/c.json": b""})).result == "file_mismatch"


def test_a_manifest_that_cannot_be_one_is_not_parsed_at_all(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def refuse(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("the JSON parser was called")

    monkeypatch.setattr("levyrail._evidence_pack.json.loads", refuse)
    raw = b'{"audience":"private","files":[' + b"[]," * 1000 + b"[]]}"
    assert check(raw_zip({"manifest.json": raw})).result == "malformed"


# What an entry's sizes say must be what its data is, for every reader (a second review): Python's
# zipfile cuts the output at the size and stops there, where Go refuses and Node reads it all.


def _deflated(body: bytes, *, flush: int = zlib.Z_FINISH) -> bytes:
    c = zlib.compressobj(6, zlib.DEFLATED, -15)
    return c.compress(body) + c.flush(flush)


def _forged_pack(name: str, raw: bytes, method: int, **fields: Any) -> bytes:
    """The pack with `name` holding `raw` and the sizes of its honest bytes, unless `fields` say."""
    entries = full_entries()
    body = entries[name]
    meta: dict[str, Any] = {"method": method, "crc": zlib.crc32(body), "csize": len(raw)}
    meta |= {"usize": len(body)} | fields
    return raw_zip(entries, stored={name: (raw, meta)})


_TARGETS = ["receipt.json", "manifest.json", "manifest.jws"]


def _refused(data: bytes) -> bool:
    """Never `valid`: a listed file that cannot be read is not the file listed (`file_mismatch`),
    and the manifest files that cannot be read are no manifest (`malformed`)."""
    return bool(check(data).result in ("malformed", "file_mismatch"))


@pytest.mark.parametrize("name", _TARGETS)
def test_an_entry_longer_than_its_size_is_malformed_not_cut_to_the_size(name: str) -> None:
    body = full_entries()[name]
    tail = b"FORGED TAIL"
    assert check(_forged_pack(name, body, 0)).result == "valid"
    assert check(_forged_pack(name, body + tail, 0)).result == "malformed"  # stored, csize > usize
    assert check(_forged_pack(name, body[:-1], 0)).result == "malformed"  # stored, csize < usize
    assert check(_forged_pack(name, _deflated(body), 8)).result == "valid"
    assert _refused(_forged_pack(name, _deflated(body + tail), 8))
    assert _refused(_forged_pack(name, _deflated(body), 8, usize=999))
    assert _refused(_forged_pack(name, _deflated(body), 8, usize=len(body) - 1))


def test_a_file_of_no_bytes_cannot_hide_any() -> None:
    listing = file_list({**FILES, "evidence/empty.json": b""})
    entries = {
        "manifest.json": manifest_of(listing),
        "manifest.jws": sign(payload_for(listing), SIGNER).encode(),
        **FILES,
        "evidence/empty.json": b"",
    }
    assert check(raw_zip(entries)).result == "valid"
    path = "evidence/empty.json"
    stored = {"crc": 0, "csize": 6, "usize": 0}
    assert check(raw_zip(entries, stored={path: (b"FORGED", stored)})).result == "malformed"
    deflated = {"method": 8, "crc": 0, "csize": 6, "usize": 0}
    assert _refused(raw_zip(entries, stored={path: (b"FORGED", deflated)}))
    # a deflate stream of no bytes is two bytes, not none
    empty = {path: (_deflated(b""), {**deflated, "csize": 2})}
    assert check(raw_zip(entries, stored=empty)).result == "valid"
    assert _refused(raw_zip(entries, stored={path: (b"", {**deflated, "csize": 0})}))


@pytest.mark.parametrize("name", _TARGETS)
def test_a_deflate_stream_must_end_where_its_size_says(name: str) -> None:
    body = full_entries()[name]
    whole = _deflated(body)
    sync = _deflated(body, flush=zlib.Z_SYNC_FLUSH)  # no final block
    for raw in (sync, whole[:-1], b"", whole + b"HIDDEN", whole + b"\x00"):
        assert _refused(_forged_pack(name, raw, 8)), raw[-8:]


def test_an_extra_field_is_short_and_a_comment_or_a_new_version_is_not_there() -> None:
    entries = full_entries()
    record = struct.pack("<HH", 0xCAFE, 0)
    assert check(raw_zip(entries, local={"extra": record * 64})).result == "valid"
    assert _refused(raw_zip(entries, local={"extra": record * 65}))
    assert _refused(raw_zip(entries, central={"extra": record * 65}))
    assert _refused(raw_zip(entries, central={"comment": b"PK\x05\x06abc"}))
    assert _refused(raw_zip(entries, local={"need": 99}))
    assert _refused(raw_zip(entries, central={"need": 99}))


def test_headers_nested_in_each_others_extra_fields_cost_next_to_nothing() -> None:
    import time

    inner = raw_zip({"a.txt": b""})[: 30 + 5]  # a local header and a name, as a stand-in
    extra = (struct.pack("<HH", 0xCAFE, 60000) + inner * 1000)[:65000]
    many = {f"evidence/n{i}.json": b"" for i in range(2000)}
    started = time.perf_counter()
    assert _refused(raw_zip(many, local={"extra": extra}))
    assert time.perf_counter() - started < 1


@pytest.mark.parametrize("name", _TARGETS)
def test_the_crc_of_an_entry_is_the_one_of_its_bytes(name: str) -> None:
    body = full_entries()[name]
    for method, raw in ((0, body), (8, _deflated(body))):
        assert check(_forged_pack(name, raw, method)).result == "valid"
        assert _refused(_forged_pack(name, raw, method, crc=zlib.crc32(body) ^ 1))


def _opened(entries: dict[str, bytes]) -> Any:
    from levyrail._evidence_pack import _open_pack

    opened = _open_pack(raw_zip(entries))
    assert not isinstance(opened, str)
    return opened


def test_an_entry_is_read_to_its_limit_and_one_byte_more_and_no_further(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from levyrail import _evidence_pack as module

    big = b"a" * 5_000_000
    c = zlib.compressobj(6, zlib.DEFLATED, -15)
    raw = c.compress(big) + c.flush()
    data = raw_zip({"big.txt": big}, stored={"big.txt": (raw, {"method": 8, "csize": len(raw)})})
    opened = module._open_pack(data)
    assert not isinstance(opened, str)
    seen: list[int] = []
    real = module._inflated

    def counting(source: Any) -> Any:
        for chunk in real(source):
            seen.append(len(chunk))
            yield chunk

    monkeypatch.setattr(module, "_inflated", counting)
    assert opened.get("big.txt", 10) == b"a" * 11
    assert opened.digest("big.txt", 70_000)[0] == 70_001
    assert len(seen) <= 3  # 64 KiB chunks: one for the first read, two for the second


def test_a_deflate_stream_that_ends_at_a_chunk_of_the_reader_cannot_hide_a_byte_after_it() -> None:
    # find an incompressible body whose stored-block stream is exactly one 64 KiB chunk long
    for n in range(65_400, 65_536):
        body = bytes(i * 7 % 251 for i in range(n))
        c = zlib.compressobj(0, zlib.DEFLATED, -15)
        whole = c.compress(body) + c.flush()
        if len(whole) == 65_536:
            break
    else:  # pragma: no cover
        raise AssertionError("no such body")
    entries = {"evidence/big.json": body}
    meta = {"method": 8, "usize": len(body), "crc": zlib.crc32(body)}
    ok = raw_zip(entries, stored={"evidence/big.json": (whole, {**meta, "csize": len(whole)})})
    bad = raw_zip(
        entries, stored={"evidence/big.json": (whole + b"X", {**meta, "csize": len(whole) + 1})}
    )
    from levyrail._evidence_pack import _open_pack, _Unreadable

    opened = _open_pack(ok)
    assert not isinstance(opened, str)
    assert opened.get("evidence/big.json") == body
    # the byte after the stream is found when the entry is read, whatever the reader reads after
    damaged = _open_pack(bad)
    assert not isinstance(damaged, str)
    with pytest.raises(_Unreadable):
        damaged.get("evidence/big.json")


def test_a_long_stored_entry_is_read_whole() -> None:
    body = bytes(i * 13 % 256 for i in range(200_000))
    opened = _opened({"big.bin": body})
    assert opened.get("big.bin") == body
    assert opened.digest("big.bin", 200_000) == (200_000, hashlib.sha256(body).hexdigest())


@pytest.mark.parametrize("size", [65_537, 131_313, 200_000, 65_536 * 3 + 7])
def test_an_honest_repetitive_file_longer_than_the_readers_chunk_is_valid(size: int) -> None:
    # zlib can hold output after all the input is taken, when the reader's limit per call is hit
    for body in (b":" * size, bytes(size)):
        files = {**FILES, "evidence/big.json": body}
        assert check(pack(files=files, listing=file_list(files))).result == "valid", size


def test_every_length_past_a_chunk_of_zeros_is_read() -> None:
    for extra in range(0, 300, 7):
        files = {**FILES, "evidence/big.json": bytes(65_536 + extra)}
        assert check(pack(files=files, listing=file_list(files))).result == "valid", extra


@pytest.mark.parametrize("need", [10, 20])
def test_the_version_needed_is_one_a_pack_has(need: int) -> None:
    both = {"need": need}
    assert check(raw_zip(full_entries(), local=both, central=both)).result == "valid"


@pytest.mark.parametrize("need", [21, 45, 63, 64, 99, 0xFFFF])
def test_a_version_needed_beyond_20_is_malformed_even_when_both_headers_say_it(need: int) -> None:
    both = {"need": need}
    assert check(raw_zip(full_entries(), local=both, central=both)).result == "malformed"


def test_a_deflate_stream_far_longer_than_what_it_holds_is_refused() -> None:
    # 2000 empty blocks before the data: the work is in the input, not the output
    body = full_entries()["receipt.json"]
    padding = b"\x00\x00\x00\xff\xff" * 2000
    raw = padding + _deflated(body)
    assert _refused(_forged_pack("receipt.json", raw, 8))
    near = _deflated(body)
    assert check(_forged_pack("receipt.json", near, 8)).result == "valid"
    few = b"\x00\x00\x00\xff\xff" * 100 + near  # a writer may pad a little
    assert check(_forged_pack("receipt.json", few, 8)).result == "valid"


def test_the_padding_of_a_deflate_stream_stops_where_the_rule_says() -> None:
    path = "evidence/pad.json"
    body = b"a" * 100_000
    listing = file_list({**FILES, path: body})
    entries = {
        "manifest.json": manifest_of(listing),
        "manifest.jws": sign(payload_for(listing), SIGNER).encode(),
        **FILES,
        path: body,
    }
    near = _deflated(body)
    allowed = len(body) + len(body) // 100 + 1024
    fits = (allowed - len(near)) // 5  # empty blocks of 5 bytes each
    meta = {"method": 8, "crc": zlib.crc32(body), "usize": len(body)}

    def with_blocks(n: int) -> bytes:
        raw = b"\x00\x00\x00\xff\xff" * n + near
        return raw_zip(entries, stored={path: (raw, {**meta, "csize": len(raw)})})

    assert check(with_blocks(fits)).result == "valid"
    assert check(with_blocks(fits + 1)).result == "malformed"


def test_flag_bit_3_is_refused_even_with_no_descriptor_after_the_data() -> None:
    both = {"flags": 0x8}
    assert check(raw_zip(full_entries(), local=both, central=both, descriptor=False)).result == (
        "malformed"
    )


@pytest.mark.parametrize("flags", [0x2, 0x4, 0x6, 0x800, 0x806])
def test_the_flags_a_writer_sets_for_the_deflate_level_and_utf8_names_are_read(flags: int) -> None:
    both = {"flags": flags}
    assert check(raw_zip(full_entries(), local=both, central=both)).result == "valid"


@pytest.mark.parametrize("flags", [0x1, 0x8, 0x10, 0x20, 0x40, 0x80, 0x100, 0x1000, 0x2000, 0x4000])
def test_every_other_flag_is_refused_in_both_headers(flags: int) -> None:
    both = {"flags": flags}
    assert check(raw_zip(full_entries(), local=both, central=both, descriptor=False)).result == (
        "malformed"
    )


# --- shared vectors of C16 (ops #4 8053143587, #2 8053180283) and the reviews of C13 (#2201) ---


def test_the_directory_in_another_order_than_the_entries_is_malformed() -> None:
    # ADR-034 §4.2: the local entries tile bytes 0 to cd_offset "in the central directory's order"
    entries = full_entries()
    assert check(raw_zip(entries, order=list(entries))).result == "valid"
    assert check(raw_zip(entries, order=list(reversed(entries)))).result == "malformed"
    swapped = list(entries)
    swapped[0], swapped[1] = swapped[1], swapped[0]
    assert check(raw_zip(entries, order=swapped)).result == "malformed"


def test_an_unlisted_name_with_two_dots_inside_is_in_the_grammar_so_a_file_mismatch() -> None:
    for name in ("a..b", "evidence/x..json", "a...b"):
        assert check(pack(extra={name: b"x"})).result == "file_mismatch", name
    for name in ("../x", "a/../b", ".hidden", "a/.b"):
        assert check(pack(extra={name: b"x"})).result == "malformed", name


@pytest.mark.parametrize("listed", [True, False])
def test_damaged_data_is_malformed_only_for_a_listed_file_of_the_listed_size(
    listed: bool,
) -> None:
    # ADR-034 §4.2: a file is read only if it is listed and its header size is the listed size. One
    # that is read and is not what its headers say is a ZIP refusal, `malformed`, before any file
    # is compared; any other file is `file_mismatch`, whether or not its data is damaged
    entries = full_entries()
    name = "receipt.json"
    if not listed:
        name = "evidence/unlisted.json"
        entries = {**entries, name: b"hello hello hello hello"}
    body = entries[name]

    def made(raw: bytes, method: int, **fields: Any) -> bytes:
        meta: dict[str, Any] = {"method": method, "crc": zlib.crc32(body), "csize": len(raw)}
        meta |= {"usize": len(body)} | fields
        return raw_zip(entries, stored={name: (raw, meta)})

    read = "malformed" if listed else "file_mismatch"  # a file that is not read says what it is
    other_size = "file_mismatch"
    expected_ok = "valid" if listed else "file_mismatch"
    assert check(made(body, 0)).result == expected_ok
    assert check(made(_deflated(body), 8)).result == expected_ok
    assert check(made(body, 0, crc=zlib.crc32(body) ^ 1)).result == read
    assert check(made(_deflated(body), 8, crc=zlib.crc32(body) ^ 1)).result == read
    assert check(made(_deflated(body), 8, usize=len(body) + 1)).result == other_size
    assert check(made(_deflated(body), 8, usize=len(body) - 1)).result == other_size
    assert check(made(_deflated(body + b"x"), 8)).result == read  # inflates past its size


def test_an_unlisted_entry_is_not_inflated_whatever_it_would_inflate_to() -> None:
    import time

    # more entries than the listed totals allow, each a small file that inflates to 25 MiB: none is
    # listed, so none is read; the pack is a file_mismatch at once
    big = b"0" * (25 * 1024 * 1024)
    entries = {**full_entries(), **{f"evidence/big{n}.json": big for n in range(14)}}
    started = time.perf_counter()
    assert (
        check(
            raw_zip(
                entries,
                stored={
                    n: (_deflated(big), {"method": 8, "csize": len(_deflated(big))})
                    for n in entries
                    if n.startswith("evidence/big")
                },
            )
        ).result
        == "file_mismatch"
    )
    assert time.perf_counter() - started < 5
