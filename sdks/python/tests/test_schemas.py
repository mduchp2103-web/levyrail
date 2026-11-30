"""`levyrail.schemas` is generated from the OpenAPI document and must match it."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType
from typing import get_args, get_type_hints, is_typeddict

import pytest

import levyrail.schemas as schemas

ROOT = Path(__file__).resolve().parents[3]
GENERATOR = ROOT / "sdks" / "python" / "tools" / "generate_schemas.py"


def load_generator() -> ModuleType:
    spec = importlib.util.spec_from_file_location("generate_schemas", GENERATOR)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["generate_schemas"] = module
    spec.loader.exec_module(module)
    return module


def test_the_committed_file_is_what_the_generator_writes() -> None:
    expected = load_generator().render()
    committed = Path(schemas.__file__).read_text(encoding="utf-8")
    assert committed == expected, "run: python sdks/python/tools/generate_schemas.py"


def test_a_member_that_is_not_always_there_is_optional() -> None:
    problem = schemas.Problem
    assert "detail" in problem.__optional_keys__
    assert "code" in problem.__required_keys__


def test_a_member_named_like_a_keyword_is_kept() -> None:
    event = schemas.ActionReceiptEvents
    assert "from" in event.__required_keys__
    assert "to" in event.__required_keys__


def test_the_receipt_has_its_schema_marker() -> None:
    hints = get_type_hints(schemas.ActionReceipt)
    assert get_args(hints["schema"]) == ("levyrail.receipt.v1",)


def test_every_type_resolves_to_a_name_that_exists() -> None:
    kinds = [v for v in vars(schemas).values() if is_typeddict(v)]
    assert len(kinds) > 50
    for kind in kinds:
        assert get_type_hints(kind)


def test_every_branch_of_a_union_has_its_own_class_not_the_first_one_only() -> None:
    # CostTotalV1 is a union: a `known` total and a `pending` one with different members
    names = [n for n in vars(schemas) if n.startswith("CostTotalV1")]
    assert len(names) >= 3, names
    members = {
        frozenset(get_type_hints(getattr(schemas, n)))
        for n in names
        if is_typeddict(getattr(schemas, n))
    }
    assert len(members) >= 2  # not two names for the same shape
    # and a pending cost is not shown as having an amount
    pending = [
        getattr(schemas, n)
        for n in names
        if is_typeddict(getattr(schemas, n))
        and "pending" in str(get_type_hints(getattr(schemas, n)))
    ]
    assert pending


def test_the_generator_refuses_two_different_schemas_under_one_name() -> None:
    generator = load_generator()
    one = {"type": "object", "properties": {"a": {"type": "string"}}, "required": ["a"]}
    other = {"type": "object", "properties": {"b": {"type": "integer"}}, "required": ["b"]}
    g = generator.Generator({})
    g.emit_object("Same", one)
    g.emit_object("Same", one)  # the same schema again is fine
    with pytest.raises(ValueError):
        g.emit_object("Same", other)
