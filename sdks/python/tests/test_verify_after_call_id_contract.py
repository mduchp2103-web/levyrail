"""Finding T11: the call id a wrapper keeps is sent as ``external.action_id``, so it keeps exactly
the ids the contract's ``AsciiId`` accepts (``^[\\x21-\\x7E]{1,255}$``) and gives any other a fresh
UUID."""

import re
import uuid

from levyrail.verify_after import _text as t

ASCII_ID = re.compile(r"[\x21-\x7E]{1,255}", re.ASCII)


def test_agrees_with_ascii_id_on_every_printable_character() -> None:
    for n in range(0x20, 0x7F):
        c = chr(n)
        for value in (f"{c}a", f"a{c}b", f"a{c}", c):
            kept = t.call_id_for(value) == value
            assert kept == (ASCII_ID.fullmatch(value) is not None), value


def test_an_id_with_a_space_gets_a_fresh_uuid() -> None:
    for value in (" a", "a ", "a b", " "):
        out = t.call_id_for(value)
        assert str(uuid.UUID(out)) == out
        assert ASCII_ID.fullmatch(out) is not None


def test_still_keeps_1_and_255_characters() -> None:
    for value in ("x", "x" * 255):
        assert t.call_id_for(value) == value


def test_keeps_the_edges_of_the_range() -> None:
    for value in ("!", "~", "!~"):
        assert t.call_id_for(value) == value
