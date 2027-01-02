"""Every request of the SDK names what sent it: `levyrail-python/<version>`, with the version of the
installed distribution. A public RPC can refuse urllib's own name with a 403, and the on-chain check
of an anchor then gives `source_error`. Two-tenant data: N/A (nothing is stored)."""

from __future__ import annotations

import importlib.metadata
from collections.abc import Callable, Iterator

import pytest

from conftest import Fake, reply
from levyrail import Client, check_anchor_on_chain, get_public_receipt
from levyrail._user_agent import user_agent
from test_anchor_onchain import ADDR, ANCHOR, BASE, FROM, TX


@pytest.fixture(autouse=True)
def _read_afresh() -> Iterator[None]:
    user_agent.cache_clear()
    yield
    user_agent.cache_clear()


def _on_chain(fake: Fake) -> None:
    entry = {"chain": BASE, "tx": TX, "status": "anchored", "block": "1", "block_time": FROM}
    check_anchor_on_chain(
        ANCHOR, entry, rpc_url=fake.url, expected_anchor_address=ADDR, from_=FROM, timeout=5
    )


def _client(fake: Fake) -> None:
    Client(api_key="lr_test", base_url=fake.url).actions.get("01900000-0000-7000-8000-000000000001")


def _public(fake: Fake) -> None:
    get_public_receipt("AbCdEfGhIjKlMnOpQrSt_w", base_url=fake.url)


@pytest.mark.parametrize("send", [_on_chain, _client, _public])
def test_each_way_out_sends_the_name_and_the_installed_version(
    fake: Fake, monkeypatch: pytest.MonkeyPatch, send: Callable[[Fake], None]
) -> None:
    asked: list[str] = []

    def version(name: str) -> str:
        asked.append(name)
        return "7.8.9"

    monkeypatch.setattr(importlib.metadata, "version", version)
    fake.default = reply(200, {})
    send(fake)
    sent = {k.lower(): v for k, v in fake.seen[0].headers.items()}
    assert sent["user-agent"] == "levyrail-python/7.8.9"
    assert asked == ["levyrail"]


def test_a_copy_that_is_not_installed_gives_no_version(monkeypatch: pytest.MonkeyPatch) -> None:
    def version(name: str) -> str:
        raise importlib.metadata.PackageNotFoundError(name)

    monkeypatch.setattr(importlib.metadata, "version", version)
    assert user_agent() == "levyrail-python"
