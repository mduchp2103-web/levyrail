"""Writes packs.json, the shared vectors of the evidence pack verifiers (ADR-034 §4.2, §4.4):
`verifyEvidencePack` and `verifyEvidencePackProofs` in TypeScript, `verify_evidence_pack` and
`verify_evidence_pack_proofs` in Python. Run from the repository root (needs `cryptography`):

    python3 tests/contract/fixtures/evidence-packs/generate.py
    node_modules/.bin/prettier --write tests/contract/fixtures/evidence-packs/packs.json

It reuses the TEST KEYS and JWKS of ../signed-receipts/generate_jws.py and the test trees of
../receipt-anchors/generate_anchors.py (fixed public seeds, never a Levyrail signing key; both
scripts rewrite their own vectors byte for byte the same). The ZIPs and the deflate streams are
written here field by field, with no ZIP or zlib writer, so the output is reproducible and each case
can break exactly one rule.
"""

import base64
import hashlib
import importlib.util
import io
import json
import struct
import zipfile
import zlib
from pathlib import Path

HERE = Path(__file__).parent


def load(folder, name):
    spec = importlib.util.spec_from_file_location(name, HERE.parent / folder / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


jws = load("signed-receipts", "generate_jws")
trees = load("receipt-anchors", "generate_anchors")
VERIFICATION = json.loads((HERE.parent / "verification-receipts" / "jws.json").read_text("utf-8"))

ACTIVE, RETIRED, REVOKED, UNLISTED = jws.ACTIVE, jws.RETIRED, jws.REVOKED, jws.UNLISTED
ISSUER, OTHER, jcs, b64u = jws.ISSUER, jws.OTHER, jws.jcs, jws.b64u
RECEIPT = jws.GOOD  # an action receipt's JWS
RID = jws.PAYLOAD["action_id"]
OTHER_RID = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a02"
VRECEIPT = VERIFICATION["cases"][0]["jws"]
VID = VERIFICATION["cases"][0]["expected_verification_id"]
CID, CID2 = "0c3f0a1e-6a0e-4c3e-9a51-6b1d2f6e1c01", "0c3f0a1e-6a0e-4c3e-9a51-6b1d2f6e1c02"
DAY = "2026-12-16"
CASES = []


def sha(b):
    return hashlib.sha256(b).hexdigest()


# --- deflate (RFC 1951), by hand -----------------------------------------------------------------


def fixed(body, repeat=0, final=True):
    """One fixed-Huffman block: `body` as literals, then `repeat` times 258 copies of its last byte."""
    bits = ["1" if final else "0", "10"]  # BFINAL; BTYPE 01, lowest bit first
    for b in body:
        bits.append(f"{0x30 + b:08b}" if b < 144 else f"{0x190 + b - 144:09b}")
    bits += ["11000101" + "00000"] * repeat  # length 258, distance 1
    bits.append("0000000")
    text = "".join(bits)
    text += "0" * (-len(text) % 8)
    return bytes(int(text[i : i + 8][::-1], 2) for i in range(0, len(text), 8))


EMPTY_BLOCK = b"\x00\x00\x00\xff\xff"  # a stored block of no bytes, not final
assert zlib.decompress(EMPTY_BLOCK + fixed(b"a\xffb", 2), -15) == b"a\xffb" + b"b" * 516

# --- the ZIP, by hand ------------------------------------------------------------------------------


def zip_of(files, local=None, central=None, end=None, only=None, order=None, **parts):
    """A ZIP of stored entries. `local`, `central` and `end` replace fields of those records, in the
    entry `only` or in all. `files` maps a name to bytes, or to (the data, its fields). `prefix`,
    `gap`, `tail` and `comment` add bytes; `order` reorders the directory."""
    out = bytearray(parts.get("prefix", b""))
    records = []
    for name, body in files.items() if isinstance(files, dict) else files:
        body, own = body if isinstance(body, tuple) else (body, {})
        base = {
            "need": 20, "flags": 0, "method": 0, "crc": zlib.crc32(body), "csize": len(body),
            "usize": len(body), "extra": b"", "name": name.encode("latin-1"), "comment": b"",
            "disk": 0, "attributes": 0o100644 << 16, "descriptor": b"", **own,
        }  # fmt: skip
        hit = only is None or only == name
        lf = {**base, **((local or {}) if hit else {})}
        cf = {**base, **((central or {}) if hit else {})}
        records.append((len(out), cf))
        out += struct.pack(
            "<4s5H3L2H", b"PK\x03\x04", lf["need"], lf["flags"], lf["method"], 0, 33, lf["crc"],
            lf["csize"], lf["usize"], len(lf["name"]), len(lf["extra"]),
        ) + lf["name"] + lf["extra"] + body + lf["descriptor"]  # fmt: skip
        if hit:
            out += parts.get("after", b"")
    out += parts.get("gap", b"")
    start = len(out)
    for offset, cf in records if order is None else [records[i] for i in order]:
        out += struct.pack(
            "<4s6H3L5H2L", b"PK\x01\x02", 0x0314, cf["need"], cf["flags"], cf["method"], 0, 33,
            cf["crc"], cf["csize"], cf["usize"], len(cf["name"]), len(cf["extra"]),
            len(cf["comment"]), cf["disk"], 0, cf["attributes"], offset,
        ) + cf["name"] + cf["extra"] + cf["comment"]  # fmt: skip
    size = len(out) - start
    out += parts.get("before_end", b"")
    n = len(records)
    e = {"disk": 0, "cd_disk": 0, "here": n, "count": n, "size": size, "offset": start}
    e.update(end or {})
    comment = parts.get("comment", b"")
    out += struct.pack("<4s4H2LH", b"PK\x05\x06", *e.values(), len(comment)) + comment
    return bytes(out) + parts.get("tail", b"")


def deflated(body, raw=None, **fields):
    raw = fixed(body) if raw is None else raw
    return raw, {"method": 8, "crc": zlib.crc32(body), "usize": len(body), **fields}


# --- the list and its signature --------------------------------------------------------------------

MEANINGS = {
    "README.txt": "readme",
    "receipt.json": "receipt",
    "receipt.jws": "receipt_signature",
    "jwks.json": "public_keys",
    "summary.pdf": "summary",
    "evidence": "evidence",
    "snapshot": "snapshot",
    "rechecks": "recheck_receipt",
    "confirmations": "confirmation",
}
ANCHOR_MEANINGS = {"json": "merkle_inclusion", "root": "merkle_root", "tst": "timestamp_token"}


def entry(path, body, **over):
    top = path.split("/")[0]
    meaning = ANCHOR_MEANINGS.get(path.split(".")[-1]) if top == "anchors" else MEANINGS.get(top)
    size, digest = (None, None) if body is None else (str(len(body)), sha(body))
    return {"path": path, "meaning": meaning, "size": size, "sha256": digest, **over}


def list_of(files):
    return sorted((entry(p, b) for p, b in files.items()), key=lambda e: e["path"])


def manifest(listing, **over):
    base = {"receipt_kind": "action", "receipt_id": RID, "audience": "private"}
    return {"schema": "levyrail.evidence_pack_manifest.v1", **base, "files": listing, **over}


def payload(m, **over):
    return {
        "iss": ISSUER,
        "schema": "levyrail.evidence_pack.v1",
        "receipt_kind": m["receipt_kind"],
        "receipt_id": m["receipt_id"],
        "audience": m["audience"],
        "files_sha256": sha(jcs(m["files"])),
        "file_count": str(len(m["files"])),
        **over,
    }


def sign(key, body, typ="levyrail-pack+jws", kid=None):
    header = jcs({"alg": "EdDSA", "kid": kid or key.kid, "typ": typ})
    return key.sign(body if isinstance(body, bytes) else jcs(body), header).encode()


def entries(files, listing=None, key=ACTIVE, signed=None, raw=None, over=None, **claims):
    """The ZIP's entries for `files`: the list (of `listing`, or as `raw` bytes), its signature by
    `key` (none for None; `signed` gives the bytes instead) over `claims`, and the files. A file of
    None is listed as withheld and left out."""
    m = manifest(list_of(files) if listing is None else listing, **(over or {}))
    out = {"manifest.json": jcs(m) if raw is None else raw}
    if signed is not None:
        out["manifest.jws"] = signed
    elif key is not None:
        out["manifest.jws"] = sign(key, payload(m, **claims))
    return {**out, **{p: b for p, b in files.items() if b is not None}}


def not_checked_of(pack, proofs):
    """The files whose content no proof step checked, said from the pack's bytes and the case's own
    expected rows: a JWS file is checked when it is ASCII and within the 4 MiB and 2000 lines of all
    of them; an anchor file when none of its entries is `not_checked` or `too_many`; a root when a
    proof was compared with it. Every other file is never checked."""
    with zipfile.ZipFile(io.BytesIO(pack)) as z:
        files = {n: z.read(n) for n in z.namelist() if n not in ("manifest.json", "manifest.jws")}
    checked = set()
    size, count = 4 * 1024 * 1024, 2000
    confirmations = sorted(n for n in files if n.startswith("confirmations/"))
    for name in ["receipt.jws", *confirmations]:
        body = files.get(name)
        if body is None or len(body) > size:
            continue
        size -= len(body)
        n = body.count(b"\n") + (0 if body.endswith(b"\n") or body == b"" else 1)
        if n > count:
            continue
        count -= n
        if body.isascii():
            checked.add(name)
    for name in (n for n in files if n.startswith("anchors/") and n.endswith(".json")):
        period = name.removeprefix("anchors/").removesuffix(".json")
        # an empty list has no row, and nothing in it is left unread
        results = {a["result"] for a in proofs["anchors"] if a["period"] == period}
        if not results & {"not_checked", "too_many"}:
            checked.add(name)
        if results & {"included", "signature_not_valid", "root_mismatch"}:
            checked.add(f"anchors/{period}.root")
    return sorted(set(files) - checked)


def case(name, pack, result, audience="private", signature="valid", proofs=None, **how):
    """`audience` and `signature` as the verdict gives them; `proofs` only when the list holds."""
    if result == "malformed" and signature == "valid":
        audience = signature = None
    if result == "unsigned":
        signature = None
    held = result in ("valid", "valid_key_retired", "unsigned")
    if held and signature is not None:
        signature = result
    none = {"signatures": [], "anchors": [], "confirmations": []}
    proofs = {**none, **(proofs or {})} if held else None
    body = pack if isinstance(pack, bytes) else zip_of(pack)
    CASES.append({
        "name": name,
        "pack": base64.b64encode(body).decode(),
        "jwks": how.get("jwks", "main"),
        "expected_issuer": how.get("issuer", ISSUER),
        "expected_kind": how.get("kind", "action"),
        "expected_receipt_id": how.get("id", RID),
        "expected": {
            "result": result, "audience": audience, "signature": signature,
            "proofs": proofs,
        },
        "not_checked": not_checked_of(body, proofs) if held else None,
    })  # fmt: skip


FILES = {"README.txt": b"A test vector.\n", "receipt.json": b'{"id":"x"}'}
LIST = list_of(FILES)
GOOD = entries(FILES)
MALFORMED = "malformed"

# --- packs that hold -------------------------------------------------------------------------------

case("valid: a private pack", GOOD, "valid")
case("valid: a list of no files", entries({}), "valid")
case("valid: deflated entries", {n: deflated(b) for n, b in GOOD.items()}, "valid")
case("valid: empty deflate blocks within the bound", {**GOOD, "receipt.json": deflated(FILES["receipt.json"], EMPTY_BLOCK * 2 + fixed(FILES["receipt.json"]))}, "valid")
case("valid: the ZIP's order is not the list's", dict(reversed(GOOD.items())), "valid")
case("valid: version needed 10, UTF-8 and deflate-level flags, a harmless extra field", zip_of(GOOD, local={"need": 10, "flags": 0x806, "extra": struct.pack("<HH", 0xCAFE, 0)}, central={"need": 10, "flags": 0x806}), "valid")
case("a retired key", entries(FILES, key=RETIRED), "valid_key_retired")
PUBLIC = {**FILES, "summary.pdf": b"%PDF", "jwks.json": b"{}"}
case("valid: a public pack", entries(PUBLIC, over={"audience": "public"}), "valid", "public")
SNAPSHOT = {**FILES, "evidence/post_status.json": b"{}", "snapshot/post_status.json": b"{}"}
case("valid: a private pack with a snapshot", entries(SNAPSHOT), "valid")
WITHHELD = {**SNAPSHOT, "snapshot/post_status.json": None}
PW = {"audience": "private_withheld"}
case("valid: the snapshot withheld, null size and hash, not in the ZIP", entries(WITHHELD, over=PW), "valid", "private_withheld")
case("unsigned: no manifest.jws, never a pass", entries(FILES, key=None), "unsigned")

# --- evidence/<check>.json, in the forms of ADR-034 §4.2 (#2426) -------------------------------------
# One read of a check is an object and more are an array. The verifiers check the file's name, size and
# hash, never what it says; packages/sdk-ts/test/evidence-pack-evidence-form.test.ts pins the forms.

READ_AT = ["2026-12-16T14:00:05.120Z", "2026-12-16T14:01:05.480Z"]


def with_evidence(receipt, reads):
    """The files of `receipt` with one evidence file per check label of `reads`, as JCS."""
    checks = {}
    for r in reads:
        checks.setdefault(r["check"], []).append(r)
    return {
        "README.txt": FILES["README.txt"],
        "receipt.json": jcs(receipt),
        **{f"evidence/{c}.json": jcs(all_[0] if len(all_) == 1 else all_) for c, all_ in checks.items()},
    }


def readback(i, result):
    """An action's `rest_readback` entry: the first read finds another text, the second the approved one."""
    ok, approved = result == "pass", sha(b"the approved text")
    return {
        "result_id": f"0d3f0a1e-6a0e-4c3e-9a51-6b1d2f6e1d0{i}", "check": "rest_readback",
        "result": result, "checked_at": READ_AT[i],
        "evidence": {
            "fetched_at": READ_AT[i], "post_id": "101", "status": "publish",
            "modified_gmt": "2026-12-16T14:00:00",
            "content_hash": approved if ok else sha(b"another text"), "expected_content_hash": approved,
            "checks": {"post_id": True, "published": True, "content": ok},
            "link": "https://shop-a.example.com/launch/", "error": None,
        },
    }  # fmt: skip


PAGE = {
    "result_id": "0d3f0a1e-6a0e-4c3e-9a51-6b1d2f6e1d02", "check": "public_url", "result": "pass",
    "checked_at": READ_AT[1],
    "evidence": {
        "fetched_at": READ_AT[1], "url": "https://shop-a.example.com/launch/",
        "final_url": "https://shop-a.example.com/launch/", "redirects": [], "http_status": 200,
        "address_class": "public", "body_bytes": 9, "body_sha256": sha(b"some page"),
        "markers": {"postid_class": True, "title": True}, "error": None,
    },
}  # fmt: skip
RESULTS = [PAGE, readback(0, "fail"), readback(1, "pass")]  # by check, then result id, as a receipt has them
ACTION = {"id": RID, "verification": {"status": "VERIFIED", "results": RESULTS}}
case("valid: an action's evidence, a check read once and one read twice", entries(with_evidence(ACTION, RESULTS)), "valid")

JUDGED = ["error", "failed", "fetched_at", "matched_by", "provider", "verdict"]


def source_read(i, result, code, **stored):
    """A verification's `connector_read`: of a read that did not pass only the judge's own fields are
    shown, and the others are named, sorted by code unit."""
    kept = [k for k in stored if result == "pass" or k in JUDGED]
    return {
        "check": "connector_read", "result": result, "code": code, "checked_at": READ_AT[i],
        "evidence": {k: stored[k] for k in kept},
        "withheld": sorted(k for k in stored if k not in kept),
    }  # fmt: skip


def refund(i, verdict, failed=None, **stored):
    return {
        "fetched_at": READ_AT[i], "provider": "stripe", "verdict": verdict, "failed": failed,
        "matched_by": "reported", "error": None, "object_id": "re_1", "amount_minor": "1200",
        "currency": "EUR", "created_at": "2026-12-16T13:59:58.000Z", **stored,
    }  # fmt: skip


FAIL = source_read(0, "fail", "amount", **refund(0, "mismatch", "amount", object_status="succeeded", amount_minor="987654"))
WAITING = source_read(0, "unknown", "pending", **refund(0, "pending", object_status="pending"))
FOUND = source_read(1, "pass", None, **refund(1, "match", object_status="succeeded"))
for name, verdict, reads in [
    ("one read that did not pass", "MISMATCH", [FAIL]),
    ("one read that passed", "VERIFIED", [FOUND]),
    ("two reads, the oldest first", "VERIFIED", [WAITING, FOUND]),
]:
    OF = {"receipt_kind": "verification", "receipt_id": VID}
    files = with_evidence({"verification_id": VID, "state": "done", "verdict": verdict}, reads)
    case(f"valid: a verification's evidence, {name}", entries(files, over=OF), "valid", kind="verification", id=VID)

# --- step 1: the ZIP -------------------------------------------------------------------------------

FORGED = zip_of({**GOOD, "receipt.json": b'{"id":"y"}'})
FORGED_ENTRIES = FORGED[: FORGED.index(b"PK\x01\x02")]
HIDDEN = zip_of({"hidden.txt": b"x"})
HIDDEN_ENTRY = HIDDEN[: HIDDEN.index(b"PK\x01\x02")]
R = "receipt.json"
UNICODE_PATH = struct.pack("<HHBL", 0x7075, 5 + 5, 1, zlib.crc32(b"receipt.json")) + b"other"
UNICODE_COMMENT = struct.pack("<HHBL", 0x6375, 5, 1, 0)
ZIP64 = struct.pack("<HHQQ", 0x0001, 16, 10, 10)
LOCATOR = struct.pack("<HH", 0xCAFE, 20) + b"PK\x06\x07" + bytes(16)
GOOD_ZIP = zip_of(GOOD)
LAST = GOOD_ZIP.rindex(b"PK\x01\x02")
DESCRIPTOR = b"PK\x07\x08" + struct.pack("<3L", zlib.crc32(FILES[R]), len(FILES[R]), len(FILES[R]))
ZIPS = [
    ("no bytes", b""),
    ("not a ZIP", b"not a zip, and longer than an end record is"),
    ("an empty archive", zip_of({})),
    ("cut short", zip_of(GOOD)[:-30]),
    ("a byte after the end record", zip_of(GOOD, tail=b"x")),
    ("an archive comment", zip_of(GOOD, comment=b"hello")),
    ("bytes before the first entry", zip_of(GOOD, prefix=b"junk")),
    ("a whole forged archive before the real one", FORGED_ENTRIES + zip_of(GOOD)),
    ("an entry between two others that the directory does not name", zip_of(GOOD, only="manifest.json", after=HIDDEN_ENTRY)),
    ("an entry before the directory that the directory does not name", zip_of(GOOD, gap=HIDDEN_ENTRY)),
    ("bytes between the directory and the end record", zip_of(GOOD, before_end=b"gap")),
    ("the directory in another order than the entries", zip_of(GOOD, order=[1, 0, 2, 3])),
    ("two directory records for one local entry", zip_of(GOOD, order=[0, 1, 2, 2])),
    ("the end record on another disk", zip_of(GOOD, end={"disk": 1})),
    ("the directory on another disk", zip_of(GOOD, end={"cd_disk": 1})),
    ("an entry on another disk", zip_of(GOOD, central={"disk": 1}, only=R)),
    ("two entry counts that differ", zip_of(GOOD, end={"here": 3})),
    ("an entry count below the directory's", zip_of(GOOD, end={"here": 3, "count": 3})),
    ("an entry count over 10000", zip_of(GOOD, end={"here": 60000, "count": 60000})),
    ("a directory offset that is not where it starts", zip_of(GOOD, end={"offset": 0})),
    ("a directory size that is not its size", zip_of(GOOD, end={"size": 1})),
    ("a ZIP64 end locator", zip_of(GOOD, before_end=b"PK\x06\x07" + bytes(16))),
    ("a ZIP64 end locator inside the last directory record", zip_of(GOOD, central={"extra": LOCATOR}, only=R)),
    ("a comment length with no comment", GOOD_ZIP[:-2] + b"\x05\x00"),
    ("a file comment length with no comment", GOOD_ZIP[: LAST + 32] + b"\x02\x00" + GOOD_ZIP[LAST + 34 :]),
    ("a directory that holds more than its records", zip_of(GOOD, before_end=b"gap", end={"size": len(GOOD_ZIP) - 22 - GOOD_ZIP.index(b"PK\x01\x02") + 3})),
    ("a ZIP64 extra field in the directory", zip_of(GOOD, central={"extra": ZIP64}, only=R)),
    ("a ZIP64 extra field in the local header", zip_of(GOOD, local={"extra": ZIP64}, only=R)),
    ("a Unicode path extra field", zip_of(GOOD, central={"extra": UNICODE_PATH}, only=R)),
    ("a Unicode path extra field in the local header", zip_of(GOOD, local={"extra": UNICODE_PATH}, only=R)),
    ("a Unicode comment extra field", zip_of(GOOD, central={"extra": UNICODE_COMMENT}, only=R)),
    ("an extra field that is not whole records", zip_of(GOOD, local={"extra": b"\x01\x02\x03"}, only=R)),
    ("an extra record that runs past its field", zip_of(GOOD, central={"extra": struct.pack("<HH", 0xCAFE, 9)}, only=R)),
    ("an extra field over 256 bytes", zip_of(GOOD, local={"extra": struct.pack("<HH", 0xCAFE, 253) + bytes(253)}, only=R)),
    ("a file comment", zip_of(GOOD, central={"comment": b"hi"}, only=R)),
    ("version needed 45 in both headers", zip_of(GOOD, local={"need": 45}, central={"need": 45}, only=R)),
    ("version needed 10 in one header and 20 in the other", zip_of(GOOD, local={"need": 10}, only=R)),
    ("an encrypted entry", zip_of(GOOD, local={"flags": 1}, central={"flags": 1}, only=R)),
    ("an entry encrypted in its local header only", zip_of(GOOD, local={"flags": 1}, only=R)),
    ("masked headers (flag bit 13)", zip_of(GOOD, local={"flags": 0x2000}, central={"flags": 0x2000}, only=R)),
    ("a data descriptor", zip_of(GOOD, local={"flags": 8, "crc": 0, "csize": 0, "usize": 0, "descriptor": DESCRIPTOR}, central={"flags": 8}, only=R)),
    ("a data descriptor without its signature", zip_of(GOOD, local={"flags": 8, "descriptor": DESCRIPTOR[4:]}, central={"flags": 8}, only=R)),
    ("flag bit 3 with no descriptor", zip_of(GOOD, local={"flags": 8}, central={"flags": 8}, only=R)),
    ("a compression method other than stored and deflate", zip_of(GOOD, local={"method": 12}, central={"method": 12}, only=R)),
    ("a method that differs in the local header", zip_of(GOOD, local={"method": 8}, only=R)),
    ("a CRC that differs in the local header", zip_of(GOOD, local={"crc": 1}, only=R)),
    ("a compressed size that differs in the local header", zip_of(GOOD, local={"csize": 1}, only=R)),
    ("a size that differs in the local header", zip_of(GOOD, local={"usize": 1}, only=R)),
    ("a name that differs in the local header", zip_of(GOOD, local={"name": b"receipt.jsom"}, only=R)),
    ("a symbolic link", zip_of(GOOD, central={"attributes": 0o120777 << 16}, only=R)),
    ("a Unix directory", zip_of(GOOD, central={"attributes": 0o040755 << 16}, only=R)),
    ("a DOS directory attribute", zip_of(GOOD, central={"attributes": 0x10}, only=R)),
    ("a file twice, the second forged", zip_of([*GOOD.items(), (R, b'{"id":"y"}')])),
    ("manifest.json twice", zip_of([*GOOD.items(), ("manifest.json", GOOD["manifest.json"])])),
    ("a stored entry whose two sizes differ", zip_of({**GOOD, R: (FILES[R] + b"tail", {"usize": 10, "crc": zlib.crc32(FILES[R])})})),
    ("a stored entry whose two sizes differ, with the CRC of its bytes", zip_of({**GOOD, R: (FILES[R] + b"tail", {"usize": 10})})),
    ("padding of empty blocks over the bound", zip_of({**GOOD, R: deflated(FILES[R], EMPTY_BLOCK * 220 + fixed(FILES[R]))})),
]  # fmt: skip
for name, pack in ZIPS:
    case(f"ZIP: {name}", pack, MALFORMED)
for name in ("../x", "/abs", "./receipt.json", "a//b", "a/../b", "dir/", "", "a\\b", "C:x", "Receipt.json", "receipt.json\x00.txt", "r\xe9sum\xe9.txt", ".hidden", "a" * 256):  # fmt: skip
    label = f"{name[:20]}… (256 characters)" if len(name) > 255 else json.dumps(name)
    case(f"ZIP: an unlisted entry named {label}", {**GOOD, name: b"x"}, MALFORMED)

# An entry's data is exactly what its sizes and CRC say, or the ZIP is refused (step 1).
STREAMS = [
    ("a CRC that is not its data's", (FILES[R], {"crc": 1})),
    ("a CRC that is not a deflated entry's data's", deflated(FILES[R], crc=1)),
    ("a deflate stream cut short", deflated(FILES[R], fixed(FILES[R])[:-2])),
    ("a deflate stream with no final block", deflated(FILES[R], fixed(FILES[R], final=False))),
    ("a byte after a deflate stream's end", deflated(FILES[R], fixed(FILES[R]) + b"\x00")),
    ("a deflate stream longer than its size", deflated(FILES[R], fixed(FILES[R] + b"tail"))),
    ("a deflate stream shorter than its size", deflated(FILES[R], fixed(FILES[R][:-1]))),
    ("a deflate stream shorter than its size, with the CRC of its bytes", deflated(FILES[R][:-1], usize=len(FILES[R]))),
    ("a deflate stream of a reserved block type", deflated(FILES[R], b"\x07" + bytes(8))),
    ("a deflate entry of no bytes at all", deflated(FILES[R], b"")),
]
for name, body in STREAMS:
    case(f"ZIP data: {name}", {**GOOD, R: body}, MALFORMED)
case("ZIP data: manifest.json with a CRC that is not its data's", {**GOOD, "manifest.json": (GOOD["manifest.json"], {"crc": 1})}, MALFORMED)
case("ZIP data: manifest.jws with a CRC that is not its data's", {**GOOD, "manifest.jws": (GOOD["manifest.jws"], {"crc": 1})}, MALFORMED)
case("ZIP data: a damaged file comes before a signature that fails", {**entries(FILES, signed=sign(ACTIVE, payload(manifest(LIST)), kid=RETIRED.kid)), R: STREAMS[0][1]}, MALFORMED)

# --- step 1: manifest.json -------------------------------------------------------------------------

TEXT = jcs(manifest(LIST))


def listing_with(i, **over):
    return [{**e, **over} if n == i else e for n, e in enumerate(LIST)]


def without(d, key):
    return {k: v for k, v in d.items() if k != key}


LISTS = [
    ("a line feed after it", TEXT + b"\n"),
    ("not in RFC 8785 form, equal content", json.dumps(manifest(LIST)).encode()),
    ("a byte order mark", b"\xef\xbb\xbf" + TEXT),
    ("a duplicate key", TEXT[:-1] + b',"schema":"levyrail.evidence_pack_manifest.v1"}'),
    ("not JSON", TEXT[:-1]),
    ("an array", b"[]"),
    ("schema v2", manifest(LIST, schema="levyrail.evidence_pack_manifest.v2")),
    ("the schema of the signed payload", manifest(LIST, schema="levyrail.evidence_pack.v1")),
    ("an extra key", manifest(LIST, created_at="2026-12-25T00:00:00.000Z")),
    ("a key missing (audience)", without(manifest(LIST), "audience")),
    ("an audience it does not know", manifest(LIST, audience="everyone")),
    ("files as an object", manifest({})),
    ("an extra key in an entry", manifest(listing_with(1, note="x"))),
    ("a key missing in an entry (meaning)", manifest([LIST[0], without(LIST[1], "meaning")])),
    ("an unknown meaning", manifest(listing_with(1, meaning="invoice"))),
    ("a meaning that does not allow the path", manifest(listing_with(1, meaning="summary"))),
    ("a size as a number", manifest(listing_with(1, size=10))),
    ("a size with a leading zero", manifest(listing_with(1, size="010"))),
    ("a size over 25 MiB", manifest(listing_with(1, size="26214401"))),
    ("an upper-case hash", manifest(listing_with(1, sha256=LIST[1]["sha256"].upper()))),
    ("a null hash beside a size", manifest(listing_with(1, sha256=None))),
    ("not sorted by path", manifest(LIST[::-1])),
    ("a path twice", manifest([*LIST, LIST[1]])),
    ("manifest.jws in its own list", manifest([LIST[0], entry("manifest.jws", b"", meaning="receipt"), LIST[1]])),
    ("a path that leaves the pack", manifest([entry("../receipt.json", b"", meaning="receipt"), *LIST])),
    ("a period that is no date", manifest([LIST[0], entry("anchors/2026-02-31.root", b""), LIST[1]])),
    ("a check label with a capital", manifest([LIST[0], entry("evidence/Post.json", b""), LIST[1]])),
    ("an upper-case confirmation id", manifest([LIST[0], entry(f"confirmations/{CID.upper()}.jws", b""), LIST[1]])),
    ("listed sizes over 250 MiB in all", manifest([LIST[0], *(entry(f"evidence/c{i:02}.json", b"", size="26214400") for i in range(10)), LIST[1]])),
    ("a file withheld that is not a snapshot", manifest(listing_with(1, size=None, sha256=None), **PW)),
    ("a private list with a snapshot withheld", manifest(list_of(WITHHELD))),
    ("a private_withheld list with a snapshot given", manifest(list_of(SNAPSHOT), **PW)),
    ("a public list with evidence", manifest([LIST[0], entry("evidence/a.json", b""), LIST[1]], audience="public")),
    ("a public list with a snapshot given", manifest([*LIST, entry("snapshot/a.json", b"")], audience="public")),
    ("a path that ends in a line feed", manifest([LIST[0], entry("evidence/a.json\n", b"", meaning="evidence"), LIST[1]])),
    ("a public list with a snapshot withheld", manifest([*LIST, entry("snapshot/a.json", None)], audience="public")),
    ("a public list with a re-check", manifest([*LIST, entry(f"rechecks/{VID}/receipt.json", b"")], audience="public")),
]  # fmt: skip
for name, m in LISTS:
    raw = m if isinstance(m, bytes) else jcs(m)
    case(f"list: {name}", entries(FILES, raw=raw), MALFORMED)
case("list: no manifest.json", without(GOOD, "manifest.json"), MALFORMED)
case("list: a pack of another receipt, valid in itself", entries(FILES, over={"receipt_id": OTHER_RID}), MALFORMED)
case("list: a verification's pack where an action was expected", entries(FILES, over={"receipt_kind": "verification"}), MALFORMED)

# --- step 2: manifest.jws --------------------------------------------------------------------------

CLAIMS = payload(manifest(LIST))
SIG = GOOD["manifest.jws"]
BAD = "malformed_signature"
SIGNATURES = [
    ("a revoked key", sign(REVOKED, CLAIMS), "key_revoked"),
    ("a kid not in the trusted set", sign(UNLISTED, CLAIMS), "unknown_kid"),
    ("another key's signature under a trusted kid", sign(UNLISTED, CLAIMS, kid=ACTIVE.kid), "invalid_signature"),
    ("another issuer in the payload", sign(ACTIVE, {**CLAIMS, "iss": OTHER}), "wrong_issuer"),
    ("an empty manifest.jws", b"", BAD),
    ("a line feed after it", SIG + b"\n", BAD),
    ("two signatures, one per line", SIG + b"\n" + SIG, BAD),
    ("a byte that is not ASCII", SIG + b"\xc3\xa9", BAD),
    ("over 22025 characters", SIG + b"A" * (22026 - len(SIG)), BAD),
    ("alg none", b64u(jcs({"alg": "none", "kid": ACTIVE.kid, "typ": "levyrail-pack+jws"})).encode() + b"." + SIG.split(b".")[1] + b".", BAD),
    ("a receipt's typ over this payload", sign(ACTIVE, CLAIMS, typ="levyrail-receipt+jws"), BAD),
    ("the receipt's own signature", RECEIPT.encode(), BAD),
    ("payload schema v2", sign(ACTIVE, {**CLAIMS, "schema": "levyrail.evidence_pack.v2"}), BAD),
    ("an extra key in the payload", sign(ACTIVE, {**CLAIMS, "signed_at": "x"}), BAD),
    ("a key missing in the payload (audience)", sign(ACTIVE, without(CLAIMS, "audience")), BAD),
    ("file_count as a number", sign(ACTIVE, {**CLAIMS, "file_count": 2}), BAD),
    ("a payload not in RFC 8785 form", sign(ACTIVE, json.dumps(CLAIMS).encode()), BAD),
]  # fmt: skip
for name, signed, result in SIGNATURES:
    result = MALFORMED if result is BAD else result
    CASE = entries(FILES, signed=signed)
    case(f"signature: {name}", CASE, result, "private", {MALFORMED: "malformed"}.get(result, result))
# The longest issuer: scheme 8, a host of 253 and a port of 6 (F4-14). At the limit it is a form, of an
# issuer that is not the expected one; one character more is no form at all, whatever is expected.
HOST_253 = ".".join(["a" * 63] * 3 + ["a" * 61])
for size, host, result in (("at", HOST_253, "wrong_issuer"), ("one over", HOST_253 + "a", MALFORMED)):
    iss = f"https://{host}:65535"
    CASE = entries(FILES, signed=sign(ACTIVE, {**CLAIMS, "iss": iss}))
    case(f"signature: an issuer of {len(iss)} characters, {size} the limit", CASE, result, "private", {MALFORMED: "malformed"}.get(result, result))
LONG = SIG + b"A" * (1 + 258 * 800)
case("signature: a manifest.jws of 200 KB", {**GOOD, "manifest.jws": deflated(LONG, fixed(SIG + b"A", 800))}, MALFORMED, "private", "malformed")
case("signature: a trusted set that names another issuer", GOOD, "wrong_issuer", signature="wrong_issuer", jwks="other_issuer")
case("signature: the caller expects another issuer", GOOD, "wrong_issuer", signature="wrong_issuer", issuer=OTHER)
OWN_KEYS = {**FILES, "jwks.json": jcs({"issuer": ISSUER, "keys": [UNLISTED.jwk("active")]})}
case("signature: a forger's key, carried in the pack's own jwks.json", entries(OWN_KEYS, key=UNLISTED), "unknown_kid", signature="unknown_kid")
SAID_ACTIVE = {**FILES, "jwks.json": jcs({"issuer": ISSUER, "keys": [REVOKED.jwk("active")]})}
case("signature: a revoked key that the pack's own jwks.json still calls active", entries(SAID_ACTIVE, key=REVOKED), "key_revoked", signature="key_revoked")
CHANGED = {**FILES, R: b'{"id":"y"}'}
case("signature: it comes before a changed file", {**entries(FILES, signed=sign(UNLISTED, CLAIMS)), R: CHANGED[R]}, "unknown_kid", signature="unknown_kid")

# --- step 3: the payload against the list ----------------------------------------------------------

for name, claims in [
    ("the hash of manifest.json's bytes, not of its files' RFC 8785 form", {"files_sha256": sha(TEXT)}),
    ("the hash of another list", {"files_sha256": "0" * 64}),
    ("another file_count", {"file_count": "3"}),
    ("another receipt's id", {"receipt_id": OTHER_RID}),
    ("the other kind", {"receipt_kind": "verification"}),
    ("another audience", {"audience": "public"}),
]:
    case(f"payload: {name}", entries(FILES, **claims), "manifest_mismatch")
ADDED = {**FILES, "summary.pdf": b"%PDF"}
case("payload: a file and its entry added after signing", entries(ADDED, signed=SIG), "manifest_mismatch")
case("payload: a file and its entry changed together after signing", entries(CHANGED, signed=SIG), "manifest_mismatch")

# --- step 4: the files -----------------------------------------------------------------------------

MISMATCH = "file_mismatch"
case("files: a listed name with other content of the same size", {**GOOD, R: CHANGED[R]}, MISMATCH)
case("files: one byte more than listed, the rest equal", {**GOOD, R: FILES[R] + b" "}, MISMATCH)
case("files: one byte less than listed", {**GOOD, R: FILES[R][:-1]}, MISMATCH)
case("files: a size that is not the file's, with the right hash", entries(FILES, listing=listing_with(1, size="11")), MISMATCH)
case("files: a listed file not in the ZIP", without(GOOD, R), MISMATCH)
case("files: a file that is not listed", {**GOOD, "evidence/extra.json": b"{}"}, MISMATCH)
case("files: two dots inside an unlisted name are in the grammar", {**GOOD, "a..b": b"x"}, MISMATCH)
case("files: a withheld snapshot that is in the ZIP", {**entries(WITHHELD, over=PW), "snapshot/post_status.json": b"{}"}, MISMATCH, "private_withheld")
BOMB = b"0" * (1 + 258 * 4064)
case("files: a listed file that inflates to 1 MiB", {**GOOD, R: deflated(BOMB, fixed(b"0", 4064))}, MISMATCH)
case("files: an unlisted file that inflates to 1 MiB", {**GOOD, "evidence/extra.json": deflated(BOMB, fixed(b"0", 4064))}, MISMATCH)
# not the listed file by its name or its header's size, so its data is not judged: ADR-034 §4.2
case("files: a damaged file that is not listed", {**GOOD, "evidence/extra.json": (b"{}", {"crc": 1})}, MISMATCH)
case("files: a damaged file of a longer size than listed", {**GOOD, R: (FILES[R] + b" ", {"crc": 1})}, MISMATCH)
case("files: a damaged file of a shorter size than listed", {**GOOD, R: (FILES[R][:-1], {"crc": 1})}, MISMATCH)
case("files: unsigned, and one changed", {**entries(FILES, key=None), R: CHANGED[R]}, MISMATCH, signature=None)
case("files: unsigned, and one not listed", {**entries(FILES, key=None), "evidence/extra.json": b"{}"}, MISMATCH, signature=None)

# --- the proofs in a pack that holds ---------------------------------------------------------------


def confirmation(cid=CID, key=ACTIVE, **over):
    p = {
        "iss": ISSUER, "schema": "levyrail.confirmation.v1", "confirmation_id": cid,
        "receipt_kind": "action", "receipt_id": RID, "receipt_version": 1,
        "receipt_payload_sha256": sha(jws.BYTES), "as": "agency", "channel": "session",
        "withdraws": None, "confirmed_at": "2026-12-25T01:00:00.000Z", **over,
    }  # fmt: skip
    return sign(key, p, typ="levyrail-confirmation+jws").decode()


def lines(*xs):
    return "".join(f"{x}\n" for x in xs).encode()


def confirmed(cid, *rows):
    keys = ("confirmation_id", "line", "result", "receipt_match")
    return [dict(zip(keys, (cid, i, *r), strict=True)) for i, r in enumerate(rows)]


def anchored(*rows, period=DAY):
    """Each row is the result, the line, and the confirmation's id when the entry is one's."""
    keys = ("period", "index", "result", "signature_index", "confirmation_id")
    return [dict(zip(keys, (period, i, *r, None)[:5], strict=True)) for i, r in enumerate(rows)]


RESIGNED = RETIRED.sign(jws.BYTES)
ENTRY = trees.A  # RECEIPT's entry, for DAY
ENTRY_RETIRED = trees.R
assert ENTRY["period"] == DAY and trees.GOOD == RECEIPT and trees.RETIRED == RESIGNED
ROOT = bytes.fromhex(ENTRY["root"])
IN = f"anchors/{DAY}.json"
ROOT_AT = f"anchors/{DAY}.root"
BASE = {**FILES, "receipt.jws": lines(RECEIPT)}
OK = {"signatures": ["valid"]}


def anchor_case(name, rows, given, files=None, result="valid", signatures=("valid",), **how):
    raw = given if isinstance(given, bytes) else json.dumps(given).encode()
    pack = {**BASE, IN: raw, ROOT_AT: ROOT, **(files or {})}
    if pack[ROOT_AT] is None:
        del pack[ROOT_AT]
    proofs = {"signatures": list(signatures), "anchors": anchored(*rows)}
    case(f"anchor: {name}", entries(pack, **how), result, proofs=proofs)


case("receipt: signed by an active key", entries(BASE), "valid", proofs=OK)
case("receipt: signed again by another key, one line each", entries({**BASE, "receipt.jws": lines(RESIGNED, RECEIPT)}), "valid", proofs={"signatures": ["valid_key_retired", "valid"]})
case("receipt: signed by a revoked key, in a pack that holds", entries({**BASE, "receipt.jws": lines(REVOKED.sign(jws.BYTES))}), "valid", proofs={"signatures": ["key_revoked"]})
FOREIGN = ACTIVE.sign(jws.with_payload(action_id=OTHER_RID))
case("receipt: another org's receipt, truly signed, reused in this pack", entries({**BASE, "receipt.jws": lines(FOREIGN)}), "valid", proofs={"signatures": ["malformed"]})
case("receipt: another org's receipt reused in an unsigned pack", entries({**BASE, "receipt.jws": lines(FOREIGN)}, key=None), "unsigned", proofs={"signatures": ["malformed"]})
case("receipt: a blank line and a carriage return are lines of their own", entries({**BASE, "receipt.jws": lines(RECEIPT, "", RECEIPT + "\r")}), "valid", proofs={"signatures": ["valid", "malformed", "malformed"]})
case("receipt: a file that is not ASCII is one line that is malformed", entries({**BASE, "receipt.jws": lines(RECEIPT, "\u00e9")}), "valid", proofs={"signatures": ["malformed"]})
case("receipt: a verification's pack", entries({**FILES, "receipt.jws": lines(VRECEIPT)}, over={"receipt_kind": "verification", "receipt_id": VID}), "valid", kind="verification", id=VID, proofs={**OK, "anchors": []})
OTHER_V = sign(ACTIVE, {**json.loads(jws.base64.urlsafe_b64decode(VRECEIPT.split(".")[1] + "===")), "verification_id": OTHER_RID}, typ="levyrail-verification+jws").decode()
case("receipt: another verification, truly signed, in this one's pack", entries({**FILES, "receipt.jws": lines(OTHER_V)}, over={"receipt_kind": "verification", "receipt_id": VID}), "valid", kind="verification", id=VID, proofs={"signatures": ["malformed"], "anchors": []})
case("receipt: an action's signature in a verification's pack", entries(BASE, over={"receipt_kind": "verification", "receipt_id": VID}), "valid", kind="verification", id=VID, proofs={"signatures": ["malformed"], "anchors": []})

# Bounds on the work a small pack can ask for: 2000 lines and 4 MiB over all JWS files of a pack.
case("receipt: 65 lines, each its own", entries({**BASE, "receipt.jws": b"\n" * 65}), "valid", proofs={"signatures": ["malformed"] * 65})
case("receipt: 2001 lines are one that is malformed", entries({**BASE, "receipt.jws": b"\n" * 2001}), "valid", proofs={"signatures": ["malformed"]})


def with_deflated(files, path, body, raw):
    return {**entries({**files, path: body}), path: deflated(body, raw)}


PADDED = b"[] " + b" " * (258 * 16257)
case("receipt: a file over 4 MiB is one line that is malformed", with_deflated(FILES, "receipt.jws", PADDED, fixed(b"[] ", 16257)), "valid", proofs={"signatures": ["malformed"]})
case("confirmation: a file over 4 MiB is one line that is malformed", with_deflated(BASE, f"confirmations/{CID}.jws", PADDED, fixed(b"[] ", 16257)), "valid", proofs={**OK, "confirmations": confirmed(CID, ("malformed", None))})
case("anchor: a file over 4 MiB", with_deflated(BASE, IN, PADDED, fixed(b"[] ", 16257)), "valid", proofs={**OK, "anchors": anchored(("too_many", None))})
anchor_case("over 10000 objects and arrays in one entry", [("too_many", None)], b"[[" + b"{}," * 9999 + b"0]]")
anchor_case("10000 objects and arrays in one entry", [("malformed", None)], b"[[" + b"{}," * 9998 + b"0]]")
anchor_case("a whole number written as 16.0", [("included", 0)], json.dumps([ENTRY]).replace('"tree_size": 16', '"tree_size": 16.0').encode())
anchor_case("white space around the list", [("included", 0)], b" \n" + json.dumps([ENTRY]).encode() + b"\r\n")
anchor_case("a byte order mark", [("malformed", None)], b"\xef\xbb\xbf" + json.dumps([ENTRY]).encode())
anchor_case("included, up to the root file", [("included", 0)], [ENTRY])
anchor_case("two signatures, each entry proves its own line", [("included", 1), ("included", 0)], [ENTRY, ENTRY_RETIRED], {"receipt.jws": lines(RESIGNED, RECEIPT)}, signatures=("valid_key_retired", "valid"))
anchor_case("a proof does not hold", [("not_included", None)], [{**ENTRY, "path": ["0" * 64, *ENTRY["path"][1:]]}])
anchor_case("a consistent tree whose root is not the root file's", [("root_mismatch", None)], [ENTRY], {ROOT_AT: bytes(32)})
anchor_case("a root file with a byte after the root", [("root_mismatch", None)], [ENTRY], {ROOT_AT: ROOT + b"\n"})
anchor_case("no root file", [("no_root", None)], [ENTRY], {ROOT_AT: None})
anchor_case("an entry of another period", [("period_mismatch", None)], [{**ENTRY, "period": "2026-12-15"}])
anchor_case("labels that name no JWS in the pack: the kid", [("malformed", None)], [ENTRY_RETIRED])
anchor_case("labels that name no JWS in the pack: the version", [("malformed", None)], [{**ENTRY, "receipt_version": 7}])
anchor_case("a pack with no receipt.jws line", [("malformed", None)], [ENTRY], {"receipt.jws": b""}, signatures=())
anchor_case("an unknown schema", [("malformed", None)], [{**ENTRY, "schema": "levyrail.receipt_anchor.v2"}])
anchor_case("a receipt's entry under another kind's schema, for that entry alone", [("malformed", None), ("included", 0)], [{**ENTRY, "schema": "levyrail.confirmation_anchor.v1"}, ENTRY])
anchor_case("not a list of entries", [("malformed", None)], ENTRY)
anchor_case("a repeated key", [("malformed", None)], json.dumps([ENTRY]).replace('"tree_size": 16', '"tree_size": 16, "tree_size": 16').encode())
anchor_case("a repeated key, once with an escape", [("malformed", None)], json.dumps([ENTRY]).replace('"tree_size": 16', '"tree_size": 16, "tree_siz\\u0065": 16').encode())
anchor_case("an escaped quote in a string beside an entry", [("malformed", None), ("included", 0)], ['"', ENTRY])
anchor_case("bytes that are not UTF-8 beside an entry", [("malformed", None)], json.dumps([ENTRY, "?"]).encode().replace(b'"?"', b'"\xff"'))
anchor_case("the same entry twice: each has its own result", [("included", 0), ("included", 0)], [ENTRY, ENTRY])
anchor_case("a receipt.jws over a bound: its entry is not checked", [("not_checked", None)], [ENTRY], {"receipt.jws": lines(RECEIPT) + b"\n" * 2000}, signatures=("malformed",))
# 100 lines with this receipt's labels that are no compact JWS (four parts): if a proof were tried
# against each, the 20 entries would need 2020 of the 2000 tries, and the last would be `too_many`.
NOT_JWS = [f"{RECEIPT.split('.')[0]}.{b64u(jcs({'receipt_version': 1}))}.{i}." for i in range(100)]
anchor_case("lines that are not a compact JWS use up no tries", [("included", 0)] * 20, [ENTRY] * 20, {"receipt.jws": lines(RECEIPT, *NOT_JWS)}, signatures=("valid", *["malformed"] * 100))
IS_JWS = [x[:-1] for x in NOT_JWS]  # three parts: each entry is tried against all 101 lines
anchor_case("over 2000 proofs to try: the entry that would need them is too_many", [*[("included", 0)] * 19, ("too_many", None)], [ENTRY] * 20, {"receipt.jws": lines(RECEIPT, *IS_JWS)}, signatures=("valid", *["malformed"] * 100))
anchor_case("more than 1000 entries", [("too_many", None)], b"[" + b"0," * 1000 + b"0]")
FLIPPED = jws.flip_payload_byte(RECEIPT)  # the same labels, and a signature that fails
FLIPPED_LEAF = trees.batch([(trees.det("salt flipped"), FLIPPED)], 16, "flipped")[FLIPPED]
anchor_case("a leaf whose signature fails never counts as included", [("signature_not_valid", 0)], [trees.entry(FLIPPED, FLIPPED_LEAF)], {"receipt.jws": lines(FLIPPED), ROOT_AT: bytes.fromhex(FLIPPED_LEAF["root"])}, signatures=("invalid_signature",))
def confirm_case(name, content, *rows, cid=CID, receipt=None, signatures=("valid",)):
    pack = {**BASE, f"confirmations/{cid}.jws": content}
    if receipt is not None:
        pack["receipt.jws"] = receipt
    proofs = {"signatures": list(signatures), "confirmations": confirmed(cid, *rows)}
    case(f"confirmation: {name}", entries(pack), "valid", proofs=proofs)


confirm_case("of this receipt", lines(confirmation()), ("valid", True))
confirm_case("signed again: one verdict per line", lines(confirmation(key=RETIRED), confirmation()), ("valid_key_retired", True), ("valid", True))
confirm_case("of other content of this receipt", lines(confirmation(receipt_version=2)), ("valid", False))
confirm_case("under another confirmation's file name", lines(confirmation()), ("malformed", None), cid=CID2)
confirm_case("of another receipt, truly signed", lines(confirmation(receipt_id=OTHER_RID)), ("malformed", None))
confirm_case("of a verification with this receipt's id", lines(confirmation(receipt_kind="verification")), ("malformed", None))
SECOND = jws.with_payload(receipt_version=2)
confirm_case("of the second version, which the pack holds", lines(confirmation(receipt_version=2, receipt_payload_sha256=sha(SECOND))), ("valid", True), receipt=lines(ACTIVE.sign(SECOND)))
BOTH = {**BASE, f"confirmations/{CID2}.jws": lines(confirmation(CID2)), f"confirmations/{CID}.jws": lines(confirmation())}
case("confirmation: two files, in the order of their names, not of the ZIP", dict(reversed(sorted(entries(BOTH).items()))), "valid", proofs={**OK, "confirmations": confirmed(CID, ("valid", True)) + confirmed(CID2, ("valid", True))})
confirm_case("a receipt's signature in its place", lines(RECEIPT), ("malformed", None))
confirm_case("a revoked key", lines(confirmation(key=REVOKED)), ("key_revoked", None))
confirm_case("an empty file", b"", ("malformed", None))
confirm_case("no line of the receipt verifies, so no match can be said", lines(confirmation()), ("valid", None), receipt=lines("a.b.c"), signatures=("malformed",))

# --- anchor entries of a verification and of a confirmation (ADR-023 §4.1 as amended) --------------

CONFIRMED, CONFIRMED_RETIRED = confirmation(), confirmation(key=RETIRED)
CONFIRMED_REVOKED = confirmation(key=REVOKED)
CONFIRMED_2 = confirmation(CID2)
KINDS = trees.batch(
    [(trees.det(f"salt kinds {i}"), x) for i, x in enumerate((RECEIPT, VRECEIPT, CONFIRMED, CONFIRMED_RETIRED, CONFIRMED_REVOKED, CONFIRMED_2))],
    16,
    "kinds",
)  # fmt: skip
KINDS_ROOT = bytes.fromhex(KINDS[RECEIPT]["root"])


def kind_entry(x, kind, cid=CID):
    """The entry of `x` in the tree KINDS, with the schema and labels of `kind`."""
    e = trees.entry(RECEIPT, KINDS[x])
    del e["receipt_version"]
    named = {"confirmation_id": cid} if kind == "confirmation" else {}
    kid = json.loads(jws.base64.urlsafe_b64decode(x.split(".")[0] + "==="))["kid"]
    return {**e, **named, "schema": f"levyrail.{kind}_anchor.v1", "kid": kid}


def unproved(e):
    """The entry with a first hash that leads to another root."""
    return {**e, "path": ["0" * 64, *e["path"][1:]]}


C_ENTRY = kind_entry(CONFIRMED, "confirmation")
V_ENTRY = kind_entry(VRECEIPT, "verification")


def kinds_case(name, rows, given, files=None, held=None, kind="action", signatures=("valid",)):
    """`held`: the lines of each confirmation file and their results."""
    held = held or {}
    own = {f"confirmations/{cid}.jws": lines(*(x for x, _, _ in xs)) for cid, xs in held.items()}
    pack = {**BASE, IN: json.dumps(given).encode(), ROOT_AT: KINDS_ROOT, **own, **(files or {})}
    proofs = {"signatures": list(signatures), "anchors": anchored(*rows)}
    proofs["confirmations"] = [r for cid, xs in sorted(held.items()) for r in confirmed(cid, *((a, b) for _, a, b in xs))]
    if kind == "action":
        case(f"anchor: {name}", entries(pack), "valid", proofs=proofs)
    else:
        pack["receipt.jws"] = lines(VRECEIPT) if "receipt.jws" not in (files or {}) else pack["receipt.jws"]
        case(f"anchor: {name}", entries(pack, over={"receipt_kind": kind, "receipt_id": VID}), "valid", kind=kind, id=VID, proofs=proofs)


HELD = {CID: [(CONFIRMED, "valid", True)]}
kinds_case("a verification's entry, in its own pack", [("included", 0)], [V_ENTRY], kind="verification")
kinds_case("a verification's entry whose proof does not hold", [("not_included", None)], [{**V_ENTRY, "path": ["0" * 64, *V_ENTRY["path"][1:]]}], kind="verification")
kinds_case("a verification's entry of another kid", [("malformed", None)], [{**V_ENTRY, "kid": RETIRED.kid}], kind="verification")
kinds_case("a verification's entry with a receipt_version", [("malformed", None)], [{**V_ENTRY, "receipt_version": 1}], kind="verification")
kinds_case("a receipt's entry in a verification's pack", [("malformed", None)], [trees.entry(RECEIPT, KINDS[RECEIPT])], kind="verification")
kinds_case("a verification's entry in an action's pack with no re-check", [("malformed", None)], [V_ENTRY])
kinds_case("a verification's entry beside a re-check is not checked, a garbled one is malformed", [("not_checked", None), ("included", 0), ("malformed", None)], [V_ENTRY, trees.entry(RECEIPT, KINDS[RECEIPT]), {**V_ENTRY, "tree_size": 0}], {f"rechecks/{VID}/receipt.jws": lines(VRECEIPT)})
RECHECKED = {f"rechecks/{OTHER_RID}/receipt.jws": lines(OTHER_V)}
kinds_case("a re-check's entry in a verification's pack is not checked, its own is", [("included", 0), ("not_checked", None), ("malformed", None)], [V_ENTRY, {**V_ENTRY, "path": ["0" * 64, *V_ENTRY["path"][1:]]}, {**V_ENTRY, "receipt_version": 1}], RECHECKED, kind="verification")
R_ENTRY = trees.entry(RECEIPT, KINDS[RECEIPT])
kinds_case("a receipt's entry that proves nothing beside a re-check is not_included, not unread", [("not_included", None)], [{**R_ENTRY, "path": ["0" * 64, *R_ENTRY["path"][1:]]}], {f"rechecks/{VID}/receipt.jws": lines(VRECEIPT)})
UNSIGNED = {f"rechecks/{OTHER_RID}/receipt.json": b"{}"}
kinds_case("a verification's entry beside a re-check with no JWS, in an action's pack", [("malformed", None)], [V_ENTRY], UNSIGNED)
kinds_case("an entry that proves nothing beside a re-check with no JWS", [("not_included", None)], [{**V_ENTRY, "path": ["0" * 64, *V_ENTRY["path"][1:]]}], UNSIGNED, kind="verification")
kinds_case("a confirmation file over a bound: its entry is not checked", [("not_checked", None, CID)], [C_ENTRY], {f"confirmations/{CID}.jws": lines(CONFIRMED) + b"\n" * 2000}, held={CID: [(CONFIRMED, "malformed", None)]})
kinds_case("a confirmation file that is not ASCII: its entry is not checked, the receipt's are", [("not_checked", None, CID), ("included", 0), ("not_included", None)], [C_ENTRY, R_ENTRY, unproved(R_ENTRY)], {f"confirmations/{CID}.jws": lines(CONFIRMED, "\u00e9")}, held={CID: [(CONFIRMED, "malformed", None)]})
kinds_case("a receipt.jws that is not ASCII: its entry is not checked, a confirmation's are", [("not_checked", None), ("included", 0, CID), ("not_included", None, CID)], [R_ENTRY, C_ENTRY, unproved(C_ENTRY)], {"receipt.jws": lines(RECEIPT, "\u00e9")}, held={CID: [(CONFIRMED, "valid", None)]}, signatures=("malformed",))
kinds_case("a confirmation's entry", [("included", 0, CID)], [C_ENTRY], held=HELD)
kinds_case("a receipt's and a confirmation's entry in one file", [("included", 0), ("included", 0, CID)], [trees.entry(RECEIPT, KINDS[RECEIPT]), C_ENTRY], held=HELD)
kinds_case("a confirmation signed again, each entry proves its own line", [("included", 1, CID), ("included", 0, CID)], [C_ENTRY, kind_entry(CONFIRMED_RETIRED, "confirmation")], held={CID: [(CONFIRMED_RETIRED, "valid_key_retired", True), (CONFIRMED, "valid", True)]})
kinds_case("a confirmation's entry whose confirmation is not in the pack", [("malformed", None)], [C_ENTRY])
kinds_case("a confirmation's entry that names another one in the pack", [("not_included", None, CID2)], [{**C_ENTRY, "confirmation_id": CID2}], held={**HELD, CID2: [(CONFIRMED_2, "valid", True)]})
kinds_case("a confirmation's entry of another kid", [("malformed", None, CID)], [{**C_ENTRY, "kid": RETIRED.kid}], held=HELD)
kinds_case("a confirmation's entry with no confirmation_id", [("malformed", None)], [{k: v for k, v in C_ENTRY.items() if k != "confirmation_id"}], held=HELD)
kinds_case("a confirmation whose key is revoked never counts as included", [("signature_not_valid", 0, CID)], [kind_entry(CONFIRMED_REVOKED, "confirmation")], held={CID: [(CONFIRMED_REVOKED, "key_revoked", None)]})
kinds_case("a confirmation's entry under another root file", [("root_mismatch", None, CID)], [C_ENTRY], {ROOT_AT: ROOT}, held=HELD)

# --- two periods, written out of order --------------------------------------------------------------

LATER = "2026-12-17"
TWO = entries({**BASE, IN: json.dumps([ENTRY]).encode(), ROOT_AT: ROOT, f"anchors/{LATER}.json": json.dumps([ENTRY]).encode(), f"anchors/{LATER}.root": ROOT})
TWO_ROWS = anchored(("included", 0)) + anchored(("period_mismatch", None), period=LATER)
case("anchor: two periods, in the order of their dates, not of the ZIP", dict(reversed(TWO.items())), "valid", proofs={**OK, "anchors": TWO_ROWS})

# --- a timestamp token, which no step here reads ----------------------------------------------------

case("anchor: a timestamp token beside a proof that holds is not checked", entries({**BASE, IN: json.dumps([ENTRY]).encode(), ROOT_AT: ROOT, f"anchors/{DAY}.tst": b"not a token"}), "valid", proofs={**OK, "anchors": anchored(("included", 0))})

# --- the bounds of all JWS files together: receipt.jws first, then the confirmations by name --------

AT, AT2 = f"confirmations/{CID}.jws", f"confirmations/{CID2}.jws"
MANY = {**FILES, "receipt.jws": lines(RECEIPT) + b"\n" * 1997}
MANY_SIGNATURES = ["valid"] + ["malformed"] * 1997
BAD = ("malformed", None)
case("bounds: with two of the 2000 lines left, a file of three is not read and the next of two is", entries({**MANY, AT: b"\n\nx", AT2: lines(CONFIRMED_2) + b"x"}), "valid", proofs={"signatures": MANY_SIGNATURES, "confirmations": confirmed(CID, BAD) + confirmed(CID2, ("valid", True), BAD)})
case("bounds: the 2000 lines go to the receipt, then to the first confirmation by name", dict(reversed(entries({**MANY, AT: lines(CONFIRMED, "x"), AT2: lines(CONFIRMED_2)}).items())), "valid", proofs={"signatures": MANY_SIGNATURES, "confirmations": confirmed(CID, ("valid", True), BAD) + confirmed(CID2, BAD)})


def spaces(n, head=b""):
    """`head` and then spaces, `n` bytes in all, and a small deflate stream of them."""
    rest = n - len(head)
    return head + b" " * rest, fixed(head + b" " * (rest % 258 + 258), rest // 258 - 1)


MIB = 1024 * 1024


def long_pack(**files):
    """BASE's files with the long `files` (receipt, first, second) in place, each deflated small."""
    at = {{"receipt": "receipt.jws", "first": AT, "second": AT2}[k]: v for k, v in files.items()}
    return {**entries({**BASE, **{p: b for p, (b, _) in at.items()}}), **{p: deflated(*v) for p, v in at.items()}}


LONG_PACK = long_pack(receipt=spaces(3 * MIB), first=spaces(MIB + 1), second=spaces(MIB))
case("bounds: a file one byte past the 4 MiB of all is not read, one that fills them is", LONG_PACK, "valid", proofs={"signatures": ["malformed"], "confirmations": confirmed(CID, BAD) + confirmed(CID2, BAD)})
LEFT = MIB - len(BASE["receipt.jws"])
case("bounds: a file refused for its lines still uses up its bytes", long_pack(first=spaces(3 * MIB, b"\n" * 2001), second=spaces(LEFT + 1)), "valid", proofs={**OK, "confirmations": confirmed(CID, BAD) + confirmed(CID2, BAD)})

anchor_case("a list of no entries", [], [])

doc = {
    "_about": "Evidence packs (ADR-034 §4.2): each case gives a ZIP in base64, the trusted JWKS (from "
    "`jwks`), the issuer, kind and receipt id the caller expects, and what the verifiers answer: the "
    "pack's `result` (the first step that fails), the `audience` of the list it checked and the "
    "result of manifest.jws as `signature` (null when that step was not reached), and `proofs`, one "
    "result per line of receipt.jws, per anchor entry and per line of each confirmation (null when "
    "the list does not hold). `not_checked`, beside `expected`, names the files whose content the "
    "proofs step did not check, sorted (null when the list does not hold). Every key is a TEST KEY from a fixed public seed, never a Levyrail "
    "signing key. Written by generate.py.",
    "jwks": {k: jws.JWKS[k] for k in ("main", "other_issuer")},
    "cases": CASES,
}
names = [c["name"] for c in CASES]
assert len(names) == len(set(names))
(HERE / "packs.json").write_text(json.dumps(doc, indent=2) + "\n")
