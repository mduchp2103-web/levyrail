"""verify_evidence_pack_proofs, bounds (ADR-034 §4.2, amended 25/12/2026): what a file that is
refused uses up. A file refused for its bytes uses up nothing; one refused for its lines or entries
uses up its bytes and none of the work; a smaller file after it is still read. And the proofs
tried: exactly 2000 are allowed. TEST KEYS only."""

from __future__ import annotations

import json
from typing import Any

from test_verify_evidence_pack_confirmations import results, with_confirmations
from test_verify_evidence_pack_proofs import ENTRY, GOOD, ROOT, action_pack, make, run

MIB = 1024 * 1024


def cid(n: int) -> str:
    return f"confirmations/00000000-0000-4000-8000-{n:012d}.jws"


def counts(data: bytes) -> dict[str, int]:
    out: dict[str, int] = {}
    for name, _ in results(data):
        out[name] = out.get(name, 0) + 1
    return out


def test_a_file_refused_for_its_bytes_uses_up_nothing_and_a_smaller_one_after_it_is_read() -> None:
    big = b"a" * (3 * MIB + 1)  # fits beside the receipt (one short line) on its own
    too_big = b"a" * (2 * MIB)  # does not fit in what the first one left
    small = b"x\ny\n"  # two lines, if it is read
    data = with_confirmations({cid(1): big, cid(2): too_big, cid(3): small})
    assert counts(data) == {
        "00000000-0000-4000-8000-000000000001": 1,
        "00000000-0000-4000-8000-000000000002": 1,
        "00000000-0000-4000-8000-000000000003": 2,
    }


def test_a_file_refused_for_its_lines_uses_up_its_bytes_and_none_of_the_work() -> None:
    # 2001 lines is more than all the work there is; its bytes are used up all the same
    lines = b"a" * (4 * MIB - len(GOOD) - 10_000) + b"\n" * 2001
    after = b"x\n" + b"y" * 20_000  # two lines if it is read, but more bytes than are left
    data = with_confirmations({cid(1): lines, cid(2): after})
    assert counts(data) == {
        "00000000-0000-4000-8000-000000000001": 1,
        "00000000-0000-4000-8000-000000000002": 1,  # the bytes are gone: refused whole
    }
    # the same file, small: the work is not used up, so the file after it is read
    data = with_confirmations({cid(1): b"\n" * 2001, cid(2): b"x\ny\n"})
    assert counts(data) == {
        "00000000-0000-4000-8000-000000000001": 1,
        "00000000-0000-4000-8000-000000000002": 2,
    }


def test_a_file_of_anchor_entries_refused_for_its_entries_uses_none_of_the_work() -> None:
    def day(d: int, entries: list[Any]) -> tuple[str, bytes]:
        return f"anchors/2026-01-{d:02d}.json", json.dumps(entries).encode()

    files = {"receipt.jws": (GOOD + "\n").encode()}
    meanings = {"receipt.jws": "receipt_signature"}
    sizes = {1: 1001, 2: 1000, 3: 1000}
    for d, size in sizes.items():
        name, raw = day(d, [{}] * size)
        files[name] = raw
        meanings[name] = "merkle_inclusion"
    got = [(a.period, a.result) for a in run(make(files, meanings)).anchors]
    assert [r for p, r in got if p.endswith("01")] == ["too_many"]
    assert [r for p, r in got if p.endswith("02")] == ["malformed"] * 1000
    assert [r for p, r in got if p.endswith("03")] == ["malformed"] * 1000


def test_exactly_2000_proofs_tried_are_allowed() -> None:
    # 2000 entries, one try each, over two files: none is `too_many`
    files = {"receipt.jws": (GOOD + "\n").encode()}
    meanings = {"receipt.jws": "receipt_signature"}
    for d in (1, 2):
        name = f"anchors/2026-01-{d:02d}.json"
        files[name] = json.dumps([ENTRY] * 1000).encode()
        meanings[name] = "merkle_inclusion"
    got = [a.result for a in run(make(files, meanings)).anchors]
    assert len(got) == 2000 and "too_many" not in got


def test_the_confirmations_share_the_2000_lines_of_all_the_jws_files() -> None:
    # the receipt has one line; 31 files of 64 lines use 1984 more; the 15 left cannot take
    # another whole file, so each of the other 169 is one `malformed` check
    many = "".join("a" * 40 + "\n" for _ in range(64))
    files: dict[str, str | bytes] = {cid(i): many for i in range(200)}
    got = results(with_confirmations(files))
    assert len(got) == 31 * 64 + 169
    assert {r for _, r in got} == {"malformed"}


def test_a_line_that_is_no_compact_jws_has_no_labels_and_costs_no_proof_tried() -> None:
    # one good line, then 1500 that are not a compact JWS (a fourth part; two parts with trailing
    # spaces; a `~` in the signature part), and the same good entry five times: all are proven
    head, body, sig = GOOD.split(".")
    kinds = [
        lambda n: f"{GOOD}.{n}",  # a fourth part
        lambda n: f"{head}.{body}{n:04d}  ",  # two parts, trailing spaces
        lambda n: f"{head}.{body}.{sig[:-8]}~{n:07d}",  # a `~` in the signature
    ]
    # every line is different, so each is its own leaf
    lines = [GOOD] + [kinds[n % 3](n) for n in range(1500)]
    v = run(action_pack(lines, entries=[ENTRY] * 5, root=ROOT))
    assert [(a.result, a.signature_index) for a in v.anchors] == [("included", 0)] * 5


def test_a_line_over_the_longest_jws_of_its_kind_has_no_labels_and_costs_no_proof_tried() -> None:
    # TypeScript's test of `jwsLabels` (evidence-pack-proofs.test.ts): the real receipt, then 150
    # distinct lines with its labels but longer than a receipt JWS can be (22029), and the true
    # entry twenty times. 150 + 1 lines per entry would be 3020 tries; the long ones have no
    # labels, so each entry tries one line and all twenty are proven.
    head, body, _ = GOOD.split(".")
    longest = 22029
    lines = [GOOD] + [
        f"{head}.{body}.{'A' * (longest - len(head) - len(body) - 1)}{n:05d}" for n in range(150)
    ]
    assert all(len(line) > longest for line in lines[1:])
    v = run(action_pack(lines, entries=[ENTRY] * 20, root=ROOT))
    assert [(a.result, a.signature_index) for a in v.anchors] == [("included", 0)] * 20
