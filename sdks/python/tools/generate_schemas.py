"""Writes ``src/levyrail/schemas.py`` from the OpenAPI document (standard library only):

    python sdks/python/tools/generate_schemas.py            # from anywhere

The document (``apps/api/openapi.json``) is the source: a change of the contract is a change of this
file in the same commit (``tests/test_schemas.py`` fails when it is stale). Only the public
projection is written: the schemas the public operations reach (not ``x-levyrail-status:
internal``, not ``x-levyrail-audience: dashboard``), and one
``<OperationId>Query`` per operation that takes a query.

An object is a ``TypedDict`` (members that are not required in a ``total=False`` part:
``NotRequired`` needs Python 3.11), ``oneOf``/``anyOf`` a union, an enum or a const a ``Literal``, a
type that lists ``null`` a union with ``None``, a map a ``dict`` and a schema with no type ``Any``.
Money is a ``str`` of micro-units, as in the document; the document has no ``number``.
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
LEFT_OUT = frozenset({"health"})
HEADER = '''"""Types of the public v1 API, generated from ``apps/api/openapi.json`` by
``tools/generate_schemas.py``. Do not edit: run the generator.

An answer of the API is a plain ``dict``; these describe it. A member that is not always there is in
the ``total=False`` part of its class, and an answer may carry members this version does not know
(spec section 1.9). Amounts are strings of micro-units, never floats.
"""

from __future__ import annotations

from typing import Any, Literal, TypedDict

'''


def public_operations(doc: dict[str, Any]) -> list[tuple[str, str, dict[str, Any]]]:
    """(method, path, operation) of every public operation the SDK calls."""
    return [
        (method.upper(), path, op)
        for path, item in doc["paths"].items()
        for method, op in item.items()
        if isinstance(op, dict)
        and op.get("x-levyrail-status") != "internal"
        and op.get("x-levyrail-audience") != "dashboard"
        and op.get("operationId") not in LEFT_OUT
    ]


def class_name(parts: list[str]) -> str:
    return "".join(
        p[:1].upper() + p[1:] for part in parts for p in re.split(r"[^A-Za-z0-9]+", part) if p
    )


def python_literal(value: Any) -> str:
    """A JSON scalar as Python source: JSON's true, false and null are not Python."""
    if value is None or isinstance(value, bool):
        return repr(value)
    return json.dumps(value)


class Generator:
    def __init__(self, components: dict[str, Any]) -> None:
        self.components = components
        self.lines: list[str] = []
        self.emitted: dict[str, Any] = {}

    def public(self, schema: Any) -> bool:
        ref = schema.get("$ref") if isinstance(schema, dict) else None
        if not isinstance(ref, str):
            return True
        return bool(self.components[ref.rsplit("/", 1)[-1]].get("x-levyrail-status") != "internal")

    def refs(self, node: Any, found: set[str]) -> None:
        """The component schemas a node reaches, but not an ``internal`` one."""
        if isinstance(node, list):
            for item in node:
                self.refs(item, found)
        elif isinstance(node, dict):
            ref = node.get("$ref")
            if isinstance(ref, str) and self.public(node):
                name = ref.rsplit("/", 1)[-1]
                if name not in found:
                    found.add(name)
                    self.refs(self.components[name], found)
            for value in node.values():
                self.refs(value, found)

    def type_of(self, schema: Any, path: list[str]) -> str:
        if not isinstance(schema, dict):
            return "Any"
        if "$ref" in schema:
            return class_name([schema["$ref"].rsplit("/", 1)[-1]])
        if "const" in schema:
            return f"Literal[{python_literal(schema['const'])}]"
        if "enum" in schema:
            return f"Literal[{', '.join(python_literal(v) for v in schema['enum'])}]"
        for key in ("oneOf", "anyOf"):
            if key in schema:  # each branch is a class of its own
                live = [s for s in schema[key] if self.public(s)]
                options = [self.type_of(s, [*path, f"Option{i}"]) for i, s in enumerate(live)]
                return " | ".join(dict.fromkeys(options))
        kind = schema.get("type")
        if isinstance(kind, list):
            return " | ".join(
                dict.fromkeys(self.type_of({**schema, "type": k}, path) for k in kind)
            )
        simple = {"string": "str", "integer": "int", "boolean": "bool", "null": "None"}
        if kind in simple:
            return simple[kind]
        if kind == "array":
            return f"list[{self.type_of(schema.get('items'), path)}]"
        if kind == "object" and "properties" in schema:
            return self.emit_object(class_name(path), schema)
        extra = schema.get("additionalProperties")
        if kind == "object" and isinstance(extra, dict):
            return f"dict[str, {self.type_of(extra, path)}]"
        if kind == "object":
            return "dict[str, Any]"
        if kind is None:
            return "Any"
        # "number" (a float could hide money, hard rule 1) or a type this generator does not know
        raise ValueError(f"{'.'.join(path)}: type {kind!r} is not one the SDK can write")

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

        def part(cls: str, items: dict[str, str], total: bool) -> str:
            flag = "" if total else ", total=False"
            if all(k.isidentifier() and not keyword.iskeyword(k) for k in items):
                rows = "".join(f"\n    {k}: {v}" for k, v in items.items()) or "\n    pass"
                return f"class {cls}(TypedDict{flag}):{rows}"
            # a member that is a Python keyword (``from``): the functional form
            rows = "".join(f"\n        {json.dumps(k)}: {v}," for k, v in items.items())
            return f'{cls} = TypedDict(\n    "{cls}",\n    {{{rows}\n    }}{flag},\n)'

        if needed and optional:
            self.lines.append(part(f"_{name}Required", needed, True))
            self.lines.append(part(f"_{name}Optional", optional, False))
            self.lines.append(f"class {name}(_{name}Required, _{name}Optional):\n    pass")
        else:
            self.lines.append(part(name, needed or optional, bool(needed) or not optional))
        doc = schema.get("description")
        if isinstance(doc, str):
            self.lines.append(f"{name}.__doc__ = {json.dumps(doc)}")
        return name

    def run(self, doc: dict[str, Any]) -> str:
        ops = public_operations(doc)
        reached: set[str] = {"Problem"}
        self.refs([op for _, _, op in ops], reached)
        for raw, schema in self.components.items():
            if raw not in reached:
                continue
            name = class_name([raw])
            if "properties" in schema:
                self.emit_object(name, schema)
            else:
                self.lines.append(f"{name} = {self.type_of(schema, [name])}")
        for _, _, op in ops:
            query = {p["name"]: p for p in op.get("parameters", []) if p.get("in") == "query"}
            if query:
                props = {k: p["schema"] for k, p in query.items()}
                needed = [k for k, p in query.items() if p.get("required")]
                schema = {"properties": props, "required": needed}
                self.emit_object(class_name([op["operationId"], "Query"]), schema)
        return HEADER + "\n\n".join(self.lines) + "\n"


def render() -> str:
    doc = json.loads(SOURCE.read_text(encoding="utf-8"))
    return Generator(doc["components"]["schemas"]).run(doc)


if __name__ == "__main__":
    TARGET.write_text(render(), encoding="utf-8")
    sys.stdout.write(f"wrote {TARGET.relative_to(ROOT)}\n")
