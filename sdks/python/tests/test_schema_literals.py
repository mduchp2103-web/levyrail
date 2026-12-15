"""A ``const`` or ``enum`` of JSON ``true``, ``false`` or ``null`` becomes a Python literal, not the
JSON spelling, which is not Python (``Literal[true]`` fails at import)."""

from __future__ import annotations

import ast
import importlib.util
import sys
from pathlib import Path
from typing import Any

import pytest

GENERATOR = Path(__file__).resolve().parents[1] / "tools" / "generate_schemas.py"


def generator() -> Any:
    spec = importlib.util.spec_from_file_location("generate_schemas", GENERATOR)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["generate_schemas"] = module
    spec.loader.exec_module(module)
    return module.Generator({})


@pytest.mark.parametrize(
    ("schema", "expected"),
    [
        ({"const": True}, "Literal[True]"),
        ({"const": None}, "Literal[None]"),
        ({"enum": [False, "x", 2]}, 'Literal[False, "x", 2]'),
        ({"const": "ok"}, 'Literal["ok"]'),
    ],
)
def test_literals_are_python(schema: dict[str, Any], expected: str) -> None:
    text = generator().type_of(schema, ["X"])
    assert text == expected
    ast.literal_eval(text.removeprefix("Literal[").removesuffix("]"))  # Python constants only
