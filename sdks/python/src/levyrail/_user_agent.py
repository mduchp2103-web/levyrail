"""The name the SDK gives itself in `User-Agent`, for the API and for a reader's own RPC."""

from __future__ import annotations

import importlib.metadata
from functools import cache


@cache
def user_agent() -> str:
    """`levyrail-python/<version>`, the version being the installed distribution's (pyproject.toml
    is its one source). A copy of the sources that is not installed has none and gives the name
    alone. Nothing of the caller or of the machine is in it."""
    try:
        return f"levyrail-python/{importlib.metadata.version('levyrail')}"
    except importlib.metadata.PackageNotFoundError:
        return "levyrail-python"
