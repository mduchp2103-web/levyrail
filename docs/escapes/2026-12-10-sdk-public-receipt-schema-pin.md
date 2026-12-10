# 2026-12-10: the Python schema test lets `PublicReceiptV1` be generated

Not an escape (no bug): a record under hard rule 9, because a merged test was edited.

- **What changed.** `sdks/python/tests/test_schemas.py`, in `test_only_the_public_projection_is_there`:
  the line `assert "PublicReceiptV1" not in names and "CreateApiKeyRequest" not in names` keeps only
  `assert "CreateApiKeyRequest" not in names`, and the comment above it drops "the public receipt
  (issue #666)". Allowed by C4 on #278 (7580899076). The `gone` list, the `CreateApiKeyRequest`
  check and the `workflow_id` line are untouched.
- **Why.** Issue #666 adds `get_public_receipt` to the Python SDK (spec §6.6, no credential). It
  returns the generated `PublicReceiptV1`, so `tools/generate_schemas.py` no longer leaves
  `getPublicReceipt` out, and the line that pinned the type as absent is wrong by design now.
- **What guards it instead.** `sdks/python/tests/test_public.py` asserts that `PublicReceiptV1` is
  generated and that the dashboard's publication schemas (`PublicationRequest`,
  `PublicationResponse`) and `MagicLinkRequest` are not.
- Own commit, named lines only.
