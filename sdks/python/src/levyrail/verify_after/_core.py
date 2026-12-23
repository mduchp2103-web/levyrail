"""``create_verify_after``: the options of ADR-033 §2.2 checked once, and the runs it opens.

The key comes from configuration (an argument the developer fills from an environment variable),
never from the model or a tool's arguments; the tenant comes from the key on the server (rule 2).
Each run gets its own port, so two keys or two orgs never share state.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from typing import Any

from levyrail import Client
from levyrail.verify_after._gate import GATES, ON_NO_VERDICT, UNMAPPED
from levyrail.verify_after._run import Run, Tool, Verifications, new_run_id, wall_clock_ms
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


class VerifyAfter:
    """The configuration of the core: the map, the options, the port. ``run()`` opens a run."""

    def __init__(
        self,
        *,
        tools: Mapping[str, Tool],
        api_key: str | None = None,
        verifications: Verifications | Callable[[str], Verifications] | None = None,
        base_url: str | None = None,
        source: str = "sdk_python",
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
        if not isinstance(tools, Mapping) or not all(
            isinstance(k, str) and isinstance(v, Tool) for k, v in tools.items()
        ):
            raise ValueError("tools must map a tool name to a Tool")
        for name, tool in tools.items():
            if not tool.type or not callable(tool.expected):
                raise ValueError(f"tool {name}: type and expected are required")
        if isinstance(read_only, str):
            raise ValueError("read_only must be a list of tool names")
        self._tools = dict(tools)
        self._source = _one_of(source, "source", SOURCES)
        self._unmapped = _one_of(unmapped, "unmapped", UNMAPPED)
        self._read_only = frozenset(read_only)
        self._gate = _one_of(gate, "gate", GATES)
        self._min_verified = _whole(min_verified, "min_verified", 0, 1_000)
        self._on_no_verdict = _one_of(on_no_verdict, "on_no_verdict", ON_NO_VERDICT)
        self._max_rounds = _whole(max_gate_rounds, "max_gate_rounds", 0, 10)
        self._margin = since_margin_ms  # checked, with wait_ms, when a run is made
        self._wait_ms = wait_ms
        self._now = now or wall_clock_ms
        self._base_url = base_url
        self._api_key = api_key
        self._verifications = verifications
        if api_key is None and verifications is None:
            raise ValueError("an api_key (from your configuration) or a verifications port")
        if api_key is not None and (not isinstance(api_key, str) or not api_key):
            raise ValueError("api_key must be a non-empty string")
        if isinstance(verifications, Mapping):
            raise ValueError("verifications must be a client port or a function of the key")

    def __repr__(self) -> str:  # never the key
        return f"VerifyAfter(tools={sorted(self._tools)}, gate={self._gate!r})"

    def run(
        self, *, run_id: str | None = None, api_key: str | None = None, context: Any = None
    ) -> Run:
        """One run: its own ledger and its own port. ``run_id`` is the framework's own run or
        thread id where it has one. ``api_key`` replaces the configured key for this run (a
        multi-tenant host)."""
        key = api_key if api_key is not None else self._api_key
        port = self._verifications
        if callable(port) and not hasattr(port, "create"):
            if key is None:
                raise ValueError("this run has no api_key")
            port = port(key)
        elif port is None:
            if key is None:
                raise ValueError("this run has no api_key")
            port = _port_of(key, self._base_url)
        elif api_key is not None:
            raise ValueError("api_key per run needs a verifications function, not one port")
        assert not callable(port) or hasattr(port, "create")  # noqa: S101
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


def create_verify_after(**options: Any) -> VerifyAfter:
    """The entry of ADR-033 §2.2: ``create_verify_after(api_key=..., tools={...}, gate=...)``."""
    return VerifyAfter(**options)
