"""Writes `src/levyrail/schemas.py`: one TypedDict per component schema of the OpenAPI document.

    python sdks/python/tools/generate_schemas.py            # from the repository root

The document (`apps/api/openapi.json`) is the source: a change of the contract is a change of this
file in the same commit (`tests/test_schemas.py` fails when it is stale). Standard library only.

What a schema becomes: an object is a `TypedDict` (members that are not required go in a
`total=False` subclass: `NotRequired` needs Python 3.11 and the SDK supports 3.10 with no
dependency),
`oneOf`/`anyOf` a union, an enum or a const a `Literal`, a type that lists `null` a union with
`None`, an object with `additionalProperties` a `dict`, and a schema with no type `Any`. Money is a
`str` of micro-units, as in the document.
"""

from __future__ import annotations

import json
import keyword
import re
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[3]
SOURCE = ROOT / "apps" / "api" / "openapi.json"
TARGET = ROOT / "sdks" / "python" / "src" / "levyrail" / "schemas.py"

HEADER = '''"""Types of the public v1 API, generated from `apps/api/openapi.json` by
`tools/generate_schemas.py`. Do not edit: run the generator.

An answer of the API is a plain `dict`; these describe it. A member that is not always there is in
the `total=False` part of its class, and an answer may carry members this version does not know
(spec section 1.9).
"""

from __future__ import annotations

from typing import Any, Literal, TypedDict

'''


def class_name(parts: list[str]) -> str:
    return "".join(
        p[:1].upper() + p[1:] for part in parts for p in re.split(r"[^A-Za-z0-9]+", part) if p
    )


class Generator:
    def __init__(self, components: dict[str, Any]) -> None:
        self.components = components
        self.lines: list[str] = []
        self.emitted: dict[str, Any] = {}

    def literal(self, value: Any) -> str:
        return f"Literal[{json.dumps(value)}]" if isinstance(value, str) else f"Literal[{value!r}]"

    def type_of(self, schema: Any, path: list[str]) -> str:
        if not isinstance(schema, dict):
            return "Any"
        if "$ref" in schema:
            return class_name([schema["$ref"].rsplit("/", 1)[-1]])
        if "const" in schema:
            return self.literal(schema["const"])
        if "enum" in schema:
            return (
                "Literal["
                + ", ".join(
                    json.dumps(v) if isinstance(v, str) else repr(v) for v in schema["enum"]
                )
                + "]"
            )
        for key in ("oneOf", "anyOf"):
            if key in schema:
                # each branch is a class of its own (with one name they would be the first only)
                options = [
                    self.type_of(s, [*path, f"Option{i}"]) for i, s in enumerate(schema[key])
                ]
                return " | ".join(dict.fromkeys(options))
        kind = schema.get("type")
        if isinstance(kind, list):
            return " | ".join(
                dict.fromkeys(self.type_of({**schema, "type": k}, path) for k in kind)
            )
        if kind == "string":
            return "str"
        if kind == "integer":
            return "int"
        if kind == "number":
            return "float"
        if kind == "boolean":
            return "bool"
        if kind == "null":
            return "None"
        if kind == "array":
            return f"list[{self.type_of(schema.get('items'), path)}]"
        if kind == "object":
            if "properties" in schema:
                return self.emit_object(class_name(path), schema)
            extra = schema.get("additionalProperties")
            return (
                f"dict[str, {self.type_of(extra, path)}]"
                if isinstance(extra, dict)
                else "dict[str, Any]"
            )
        return "Any"

    def emit_object(self, name: str, schema: dict[str, Any]) -> str:
        required = set(schema.get("required", []))
        needed: dict[str, str] = {}
        optional: dict[str, str] = {}
        for key, prop in schema["properties"].items():
            (needed if key in required else optional)[key] = self.type_of(prop, [name, key])
        if name in self.emitted:
            if self.emitted[name] != schema:
                raise ValueError(f"{name} would be two different classes")
            return name
        self.emitted[name] = schema
        doc = schema.get("description")
        body = f"    {json.dumps(doc)}\n" if isinstance(doc, str) else "    pass\n"
        if all(k.isidentifier() and not keyword.iskeyword(k) for k in schema["properties"]):
            # The usual shape: a class (members that are not required in a `total=False` subclass).
            def members(items: dict[str, str]) -> str:
                return "\n".join(f"    {k}: {v}" for k, v in items.items())

            if needed and optional:
                self.lines.append(f"class _{name}Required(TypedDict):\n{members(needed)}")
                self.lines.append(
                    f"class {name}(_{name}Required, total=False):\n{members(optional)}"
                )
            else:
                flag = "" if needed or not optional else ", total=False"
                self.lines.append(f"class {name}(TypedDict{flag}):\n{members(needed | optional)}")
            if isinstance(doc, str):
                self.lines.append(f"{name}.__doc__ = {json.dumps(doc)}")
        else:
            # A member that is a Python keyword (`from`): the functional form, in two parts.
            def functional(part: str, items: dict[str, str], flag: str) -> str:
                rows = "".join(f"        {json.dumps(k)}: {v},\n" for k, v in items.items())
                head = f'_{name}{part} = TypedDict(\n    "_{name}{part}",\n    {{\n'
                return f"{head}{rows}    }}{flag},\n)"

            parts = [f"_{name}Required"]
            self.lines.append(functional("Required", needed, ""))
            if optional:
                parts.append(f"_{name}Optional")
                self.lines.append(functional("Optional", optional, ", total=False"))
            self.lines.append(f"class {name}({', '.join(parts)}):\n{body}")
        return name

    def run(self) -> str:
        for raw, schema in self.components.items():
            name = class_name([raw])
            if isinstance(schema, dict) and "properties" in schema and "$ref" not in schema:
                self.emit_object(name, schema)
            else:
                self.lines.append(f"{name} = {self.type_of(schema, [name])}")
        return HEADER + "\n\n".join(self.lines) + "\n"


def render() -> str:
    components = json.loads(SOURCE.read_text(encoding="utf-8"))["components"]["schemas"]
    return Generator(components).run()


if __name__ == "__main__":
    TARGET.write_text(render(), encoding="utf-8")
    sys.stdout.write(f"wrote {TARGET.relative_to(ROOT)}\n")
