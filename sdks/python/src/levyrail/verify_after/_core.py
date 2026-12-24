"""``create_verify_after``: the options of ADR-033 §2.2 checked once, and the runs it opens.

The key comes from configuration (an argument the developer fills from an environment variable),
never from the model or a tool's arguments; the tenant comes from the key on the server (rule 2).
Each run gets its own port, so two keys or two orgs never share state.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from typing import Any

from levyrail._client import Client
from levyrail._transport import check_base_url
from levyrail.verify_after._gate import GATES, ON_NO_VERDICT, UNMAPPED
from levyrail.verify_after._run import (
    DEFAULT_SOURCE,
    Run,
    Tool,
    Verifications,
    _ms,
    new_run_id,
    wall_clock_ms,
)
from levyrail.verify_after._text import SOURCES


def _port_of(api_key: str, base_url: str | None) -> Verifications:
    client = (
        Client(api_key=api_key) if base_url is None else Client(api_key=api_key, base_url=base_url)
    )
    port = getattr(client, "verifications", None)
    if port is None:
        raise TypeError("this version of levyrail has no verifications client (ADR-032)")
    return port  # type: ignore[no-any-return]


def _whole(value: object, name: str, low: int, high: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise ValueError(f"{name} must be a whole number from {low} to {high}")
    return value


def _one_of(value: object, name: str, allowed: tuple[str, ...]) -> str:
    if not isinstance(value, str) or value not in allowed:
        raise ValueError(f"{name} must be one of {', '.join(allowed)}")
    return value


def _check_tools(tools: object) -> dict[str, Tool]:
    if not isinstance(tools, Mapping) or not tools:
        raise ValueError("tools must map at least one tool name to a Tool")
    for name, tool in tools.items():
        if not isinstance(name, str) or not name or not isinstance(tool, Tool):
            raise ValueError("tools must map a tool name to a Tool")
        if not isinstance(tool.type, str) or not tool.type.strip() or not callable(tool.expected):
            raise ValueError(f"tool {name}: type and expected are required")
        for field in ("object_id", "account"):
            fn = getattr(tool, field)
            if fn is not None and not callable(fn):
                raise ValueError(f"tool {name}: {field} must be a function or None")
        if not isinstance(tool.allow_repeat, bool):
            raise ValueError(f"tool {name}: allow_repeat must be True or False")
    return dict(tools)


def _check_port(verifications: object) -> None:
    if verifications is None:
        return
    if hasattr(verifications, "create") or hasattr(verifications, "get"):
        if not callable(getattr(verifications, "create", None)) or not callable(
            getattr(verifications, "get", None)
        ):
            raise ValueError("verifications must have create(body, idempotency_key=) and get(id)")
    elif not callable(verifications):
        raise ValueError("verifications must be a client port or a function of the key")


def _check_key(value: object, name: str) -> str:
    if not isinstance(value, str) or not value or not value.isprintable() or " " in value:
        raise ValueError(f"{name} must be a non-empty string without spaces")
    return value


#: ``run(api_key=...)`` was not given. ``None`` is not "not given": a host that looks a key up
#: and gets nothing must fail, never fall back to the configured org's key (rule 2).
_UNSET: Any = object()


class VerifyAfter:
    """The configuration of the core: the map, the options, the port. ``run()`` opens a run.
    Every option is checked here, once, so a typo cannot weaken the gate later."""

    def __init__(
        self,
        *,
        tools: Mapping[str, Tool],
        api_key: str | None = None,
        verifications: Verifications | Callable[[str], Verifications] | None = None,
        base_url: str | None = None,
        source: str = DEFAULT_SOURCE,
        unmapped: str = "allow",
        read_only: Iterable[str] = (),
        gate: str = "required",
        min_verified: int = 1,
        on_no_verdict: str = "closed",
        max_gate_rounds: int = 2,
        since_margin_ms: float = 60_000,
        wait_ms: float = 10_000,
        now: Callable[[], float] | None = None,
    ) -> None:
        self._tools = _check_tools(tools)
        if isinstance(read_only, (str, bytes)) or not all(isinstance(n, str) for n in read_only):
            raise ValueError("read_only must be a list of tool names")
        self._read_only = frozenset(read_only)
        self._source = _one_of(source, "source", SOURCES)
        self._unmapped = _one_of(unmapped, "unmapped", UNMAPPED)
        self._gate = _one_of(gate, "gate", GATES)
        self._min_verified = _whole(min_verified, "min_verified", 0, 1_000)
        self._on_no_verdict = _one_of(on_no_verdict, "on_no_verdict", ON_NO_VERDICT)
        self._max_rounds = _whole(max_gate_rounds, "max_gate_rounds", 0, 10)
        if not _ms(since_margin_ms, 86_400_000):
            raise ValueError("since_margin_ms must be a number of milliseconds from 0 to one day")
        if not _ms(wait_ms, 10_000):
            raise ValueError("wait_ms must be a number of milliseconds from 0 to 10000")
        self._margin = since_margin_ms
        self._wait_ms = wait_ms
        if now is not None and not callable(now):
            raise ValueError("now must be a function returning milliseconds, or None")
        self._now = now or wall_clock_ms
        _check_port(verifications)
        if api_key is None and verifications is None:
            raise ValueError("an api_key (from your configuration) or a verifications port")
        if api_key is not None:
            _check_key(api_key, "api_key")
        if base_url is not None:
            if not isinstance(base_url, str):
                raise ValueError("base_url must be a string")
            check_base_url(base_url)
        if hasattr(verifications, "create") and (api_key is not None or base_url is not None):
            raise ValueError("api_key and base_url are for the client: a port is already built")
        self._api_key = api_key
        self._base_url = base_url
        self._verifications = verifications

    def __repr__(self) -> str:  # never the key
        return f"VerifyAfter(tools={sorted(self._tools)}, gate={self._gate!r})"

    def run(
        self, *, run_id: str | None = None, api_key: str | None = _UNSET, context: Any = None
    ) -> Run:
        """One run: its own ledger and its own port. ``run_id`` is the framework's own run or
        thread id where it has one. ``api_key`` replaces the configured key for this run (a
        multi-tenant host); ``None`` is refused, never the configured key."""
        if api_key is None:
            raise ValueError("api_key must be a non-empty string, not None")
        per_run = api_key is not _UNSET
        key = _check_key(api_key, "api_key") if per_run else self._api_key
        port = self._verifications
        if port is not None and hasattr(port, "create"):
            if per_run:
                raise ValueError("api_key per run needs a verifications function, not one port")
        elif key is None:
            raise ValueError("this run has no api_key")
        elif port is None:
            port = _port_of(key, self._base_url)
        else:
            port = port(key)
        return Run(
            port=port,  # type: ignore[arg-type]
            tools=self._tools,
            run_id=new_run_id(run_id),
            context=context if context is not None else {},
            source=self._source,
            unmapped=self._unmapped,
            read_only=self._read_only,
            gate=self._gate,
            min_verified=self._min_verified,
            on_no_verdict=self._on_no_verdict,
            max_gate_rounds=self._max_rounds,
            since_margin_ms=self._margin,
            wait_ms=self._wait_ms,
            now=self._now,
        )


#: The entry of ADR-033 §2.2: ``create_verify_after(api_key=..., tools={...}, gate=...)``. The class
#: itself, so an editor and mypy see every option; a misspelt one raises ``TypeError``.
create_verify_after = VerifyAfter
