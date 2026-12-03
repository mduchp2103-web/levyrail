"""``levyrail.schemas`` is what the generator writes from the OpenAPI document."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType
from typing import get_args, get_type_hints, is_typeddict

import pytest

import levyrail.schemas as schemas

GENERATOR = Path(__file__).resolve().parents[1] / "tools" / "generate_schemas.py"


def load_generator() -> ModuleType:
    spec = importlib.util.spec_from_file_location("generate_schemas", GENERATOR)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["generate_schemas"] = module
    spec.loader.exec_module(module)
    return module


def test_the_committed_file_is_what_the_generator_writes() -> None:
    committed = Path(schemas.__file__).read_text(encoding="utf-8")
    assert committed == load_generator().render(), "run: python tools/generate_schemas.py"


def test_only_the_public_projection_is_there() -> None:
    names = set(vars(schemas))
    assert {"ProposeGenericActionRequest", "ActionReceiptV1", "UsageResponse"} <= names
    # internal (the managed demo), the dashboard's routes, the public receipt (issue #666)
    for gone in ["ProposeActionRequest", "OpenWorkflowRequest", "MagicLinkRequest"]:
        assert gone not in names
    assert "PublicReceiptV1" not in names and "CreateApiKeyRequest" not in names
    assert "workflow_id" not in get_type_hints(schemas.ProposeGenericActionRequest)


def test_required_and_optional_members_and_keywords_are_kept() -> None:
    assert "detail" in schemas.Problem.__optional_keys__
    assert "code" in schemas.Problem.__required_keys__
    assert {"from", "to"} <= schemas.ActionReceiptV1Events.__required_keys__
    assert "global" in get_type_hints(schemas.KillSwitchStatus)
    assert set(schemas.ListActionsQuery.__optional_keys__) >= {"limit", "cursor", "type"}
    # money is a string of micro-units, never a float (hard rule 1)
    estimate = get_type_hints(schemas.ProposeGenericActionRequestEstimate)
    assert estimate["amount_micros"] is str
    assert ": float" not in Path(schemas.__file__).read_text(encoding="utf-8")


def test_every_type_resolves_and_every_branch_of_a_union_is_its_own_class() -> None:
    kinds = [v for v in vars(schemas).values() if is_typeddict(v)]
    assert len(kinds) > 50
    for kind in kinds:
        assert get_type_hints(kind)
    branches = {frozenset(get_type_hints(b)) for b in get_args(schemas.CostTotalV1)}
    assert len(branches) == len(get_args(schemas.CostTotalV1)) >= 2


def test_the_generator_refuses_two_different_schemas_under_one_name() -> None:
    g = load_generator().Generator({})
    one = {"type": "object", "properties": {"a": {"type": "string"}}, "required": ["a"]}
    g.emit_object("Same", one)
    g.emit_object("Same", one)  # the same schema again is fine
    with pytest.raises(ValueError):
        g.emit_object("Same", {"type": "object", "properties": {"b": {"type": "integer"}}})
    assert g.type_of({"type": "object"}, ["X"]) == "dict[str, Any]"
    assert g.type_of({}, ["X"]) == "Any"
    assert g.type_of(None, ["X"]) == "Any"


@pytest.mark.parametrize(
    "schema",
    [{"type": "number"}, {"type": ["number", "null"]}, {"type": "float"}, {"type": 3}],
)
def test_the_generator_refuses_a_type_it_does_not_know_so_no_float_hides_as_any(
    schema: dict[str, object],
) -> None:
    g = load_generator().Generator({})
    with pytest.raises(ValueError):
        g.type_of(schema, ["X"])
    with pytest.raises(ValueError):
        g.type_of({"type": "object", "properties": {"amount": schema}}, ["Y"])


def test_a_required_query_parameter_is_a_required_member() -> None:
    op = {
        "operationId": "listThings",
        "parameters": [
            {"name": "org", "in": "query", "required": True, "schema": {"type": "string"}},
            {"name": "limit", "in": "query", "schema": {"type": "integer"}},
        ],
    }
    out = load_generator().Generator({}).run({"paths": {"/things": {"get": op}}})
    namespace: dict[str, object] = {}
    exec(out, namespace)  # noqa: S102
    query = namespace["ListThingsQuery"]
    assert query.__required_keys__ == {"org"}  # type: ignore[attr-defined]
    assert query.__optional_keys__ == {"limit"}  # type: ignore[attr-defined]
