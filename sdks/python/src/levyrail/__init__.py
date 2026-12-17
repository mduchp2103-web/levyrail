"""Levyrail Python SDK: the public v1 API (docs/api-spec-v1.md), with the retry rule of §1.8."""

from levyrail import schemas, tools
from levyrail._canonical import CanonicalizeError, canonical_bytes, canonicalize
from levyrail._client import Client
from levyrail._public import get_public_receipt
from levyrail._receipt_payload import (
    SIGNED_RECEIPT_V1,
    SIGNED_RECEIPT_V2,
    PayloadCheck,
    check_signed_receipt_payload,
)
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
from levyrail._verify_receipt import (
    LEVYRAIL_ISSUER,
    SignatureResult,
    SignatureVerdict,
    verify_receipt,
)
from levyrail.errors import FieldError, LevyrailError, LevyrailNetworkError

__all__ = [
    "LEVYRAIL_ISSUER",
    "SIGNED_RECEIPT_V1",
    "SIGNED_RECEIPT_V2",
    "CanonicalizeError",
    "Client",
    "Failure",
    "FieldError",
    "HttpFailure",
    "LevyrailError",
    "LevyrailNetworkError",
    "NetworkFailure",
    "PayloadCheck",
    "ProblemFailure",
    "RetryAfter",
    "RetryDecision",
    "SignatureResult",
    "SignatureVerdict",
    "canonical_bytes",
    "canonicalize",
    "check_signed_receipt_payload",
    "decide_retry",
    "get_public_receipt",
    "parse_retry_after",
    "schemas",
    "tools",
    "verify_receipt",
]
