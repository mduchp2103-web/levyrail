"""verify_evidence_pack (ADR-034 §4.2 as amended on 24/12/2026, §4.4): the ZIP, `manifest.json` in
its exact form, `manifest.jws` against keys the caller holds, the payload against the list, and
every file against its entry, in the verifier's order, for the receipt the caller expects. TEST KEYS
only, made here. The pack's own `jwks.json` is never a trust anchor (§4.4)."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import zipfile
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
        "a..b",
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


def test_data_descriptors_are_read_when_their_sizes_are_the_directorys() -> None:
    data = streamed(full_entries())
    assert check(data).result == "valid"


def test_a_data_descriptor_whose_sizes_differ_from_the_directorys_is_malformed() -> None:
    data = bytearray(streamed(full_entries()))
    at = data.index(b"PK\x07\x08")  # the first entry's descriptor: sig, crc, csize, usize
    data[at + 8] ^= 0x01  # the compressed size
    assert check(bytes(data)).result == "malformed"
    data = bytearray(streamed(full_entries()))
    data[at + 12] ^= 0x01  # the size
    assert check(bytes(data)).result == "malformed"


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
