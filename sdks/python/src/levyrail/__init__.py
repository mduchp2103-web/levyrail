"""Levyrail Python SDK: the public v1 API (docs/api-spec-v1.md), with the retry rule of §1.8."""

from levyrail import schemas, tools
from levyrail._client import Client
from levyrail._public import get_public_receipt
from levyrail._retry import (
    Failure,
    HttpFailure,
    NetworkFailure,
    ProblemFailure,
    RetryAfter,
    RetryDecision,
    decide_retry,
    parse_retry_after,
)
from levyrail.errors import FieldError, LevyrailError, LevyrailNetworkError

__all__ = [
    "Client",
    "Failure",
    "FieldError",
    "HttpFailure",
    "LevyrailError",
    "LevyrailNetworkError",
    "NetworkFailure",
    "ProblemFailure",
    "RetryAfter",
    "RetryDecision",
    "decide_retry",
    "get_public_receipt",
    "parse_retry_after",
    "schemas",
    "tools",
]
