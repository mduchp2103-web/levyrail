"""Types of the public v1 API, generated from ``apps/api/openapi.json`` by
``tools/generate_schemas.py``. Do not edit: run the generator.

An answer of the API is a plain ``dict``; these describe it. A member that is not always there is in
the ``total=False`` part of its class, and an answer may carry members this version does not know
(spec section 1.9). Amounts are strings of micro-units, never floats.
"""

from __future__ import annotations

from typing import Any, Literal, TypedDict

class CancelActionRequest(TypedDict, total=False):
    reason: str | None

class CancelActionResponse(TypedDict):
    action_id: str
    authorization_status: Literal["CANCELLED"]
    cancelled_at: str

class DecisionRequest(TypedDict):
    decision: Literal["approve", "reject"]
    snapshot_hash: str

class DecisionResponseApprover(TypedDict):
    user_id: str
    display_name: str | None

class DecisionResponse(TypedDict):
    action_id: str
    decision: Literal["approve", "reject"]
    snapshot_hash: str
    approver: DecisionResponseApprover
    decided_at: str

class ProblemErrors(TypedDict):
    path: str
    message: str

class _ProblemRequired(TypedDict):
    type: str
    title: str
    status: int
    code: str
    retryable: bool

class _ProblemOptional(TypedDict, total=False):
    detail: str
    instance: str
    remediation: str
    errors: list[ProblemErrors]
    scope: str
    required_role: str
    current_receipt_version: int
    limit: str
    reason: Literal["execution_not_succeeded", "is_undo", "type_has_no_undo", "no_known_target", "agent_must_propose"]
    rows: int
    held: str

class Problem(_ProblemRequired, _ProblemOptional):
    pass

class ProposeGenericActionRequestEstimate(TypedDict):
    amount_micros: str
    currency: str

class _ProposeGenericActionRequestRequired(TypedDict):
    type: str
    payload: dict[str, Any]
    estimate: ProposeGenericActionRequestEstimate
    expires_at: str

class _ProposeGenericActionRequestOptional(TypedDict, total=False):
    execution_mode: Literal["managed", "delegated"]
    vat: VatFacts

class ProposeGenericActionRequest(_ProposeGenericActionRequestRequired, _ProposeGenericActionRequestOptional):
    pass

class ExecutionTokenRequest(TypedDict, total=False):
    ttl_seconds: int

class ReportResultRequestCostOption0(TypedDict):
    state: Literal["unknown"]

class _ReportResultRequestCostOption1ItemsRequired(TypedDict):
    provider_id: str
    provider_request_id: str
    amount_micros: str

class _ReportResultRequestCostOption1ItemsOptional(TypedDict, total=False):
    usage: dict[str, str | int | bool]

class ReportResultRequestCostOption1Items(_ReportResultRequestCostOption1ItemsRequired, _ReportResultRequestCostOption1ItemsOptional):
    pass

class ReportResultRequestCostOption1(TypedDict):
    state: Literal["reported"]
    items: list[ReportResultRequestCostOption1Items]

class _ReportResultRequestRequired(TypedDict):
    execution_token: str
    outcome: Literal["succeeded", "failed", "unknown"]
    cost: ReportResultRequestCostOption0 | ReportResultRequestCostOption1

class _ReportResultRequestOptional(TypedDict, total=False):
    external_action_id: str
    x402: X402Report

class ReportResultRequest(_ReportResultRequestRequired, _ReportResultRequestOptional):
    pass

class ResolveUnknownRequest(TypedDict):
    resolution: Literal["confirmed_not_written", "confirmed_executed"]
    note: str

class PublishPolicyRequest(TypedDict):
    document: PolicyDocument

class PutPolicyRequest(TypedDict):
    if_version: int | None
    document: PolicyDocument

class _PolicyDocumentRulesWhenEstimatedCostRequired(TypedDict):
    currency: str

class _PolicyDocumentRulesWhenEstimatedCostOptional(TypedDict, total=False):
    lte_micros: str
    gte_micros: str

class PolicyDocumentRulesWhenEstimatedCost(_PolicyDocumentRulesWhenEstimatedCostRequired, _PolicyDocumentRulesWhenEstimatedCostOptional):
    pass

class PolicyDocumentRulesWhenTarget(TypedDict, total=False):
    hosts: list[str]
    url_prefixes: list[str]

PolicyDocumentRulesWhenTimeUtc = TypedDict(
    "PolicyDocumentRulesWhenTimeUtc",
    {
        "days": list[Literal["mon", "tue", "wed", "thu", "fri", "sat", "sun"]],
        "from": str,
        "to": str,
    },
)

class PolicyDocumentRulesWhen(TypedDict, total=False):
    action_type: list[str]
    estimated_cost: PolicyDocumentRulesWhenEstimatedCost
    target: PolicyDocumentRulesWhenTarget
    time_utc: PolicyDocumentRulesWhenTimeUtc

class _PolicyDocumentRulesRequired(TypedDict):
    id: str
    effect: Literal["ALLOW", "DENY", "REQUIRE_APPROVAL"]

class _PolicyDocumentRulesOptional(TypedDict, total=False):
    when: PolicyDocumentRulesWhen

class PolicyDocumentRules(_PolicyDocumentRulesRequired, _PolicyDocumentRulesOptional):
    pass

class PolicyDocument(TypedDict):
    schema: Literal["levyrail.policy.v1"]
    default: Literal["REQUIRE_APPROVAL", "DENY"]
    rules: list[PolicyDocumentRules]

class _SetKillSwitchRequestRequired(TypedDict):
    scope: Literal["org", "api_key"]
    state: Literal["on", "off"]
    reason: str

class _SetKillSwitchRequestOptional(TypedDict, total=False):
    api_key_id: str | None

class SetKillSwitchRequest(_SetKillSwitchRequestRequired, _SetKillSwitchRequestOptional):
    pass

class SetAnomalySettingsRequestSpendRate(TypedDict):
    enabled: bool
    threshold: int
    auto_switch: Literal["on", "off"]

class SetAnomalySettingsRequestFailureBurst(TypedDict):
    enabled: bool
    threshold: int
    auto_switch: Literal["on", "off"]

class SetAnomalySettingsRequestOverage(TypedDict):
    enabled: bool

class SetAnomalySettingsRequest(TypedDict):
    spend_rate: SetAnomalySettingsRequestSpendRate
    failure_burst: SetAnomalySettingsRequestFailureBurst
    overage: SetAnomalySettingsRequestOverage

class _VatFactsRequired(TypedDict):
    supply_kind: Literal["electronic_service", "other_service", "goods"]
    supplier_country: str
    customer_country: str
    customer_territory: Literal["mainland", "special_territory", "unknown"]
    single_establishment: bool
    customer_kind: Literal["business", "consumer"]

class _VatFactsOptional(TypedDict, total=False):
    customer_vat_id: str
    small_supplier_threshold: Literal["applies", "does_not_apply", "unknown"]
    net_amount: str
    currency: str

class VatFacts(_VatFactsRequired, _VatFactsOptional):
    pass

class X402Report(TypedDict):
    network: str
    asset: str
    payer: str
    pay_to: str
    amount: str
    transaction: str

class UndoActionRequest(TypedDict, total=False):
    summary: str

class CreateVerificationRequestObject(TypedDict):
    id: str

class CreateVerificationRequestExternal(TypedDict, total=False):
    source: Literal["api", "mcp", "n8n", "sdk_ts", "sdk_python", "x402", "langchain", "openai_agents", "vercel_ai", "claude_agent_sdk", "other"]
    action_id: str
    trace_id: str

class _CreateVerificationRequestRequired(TypedDict):
    type: str
    expected: dict[str, Any]
    since: str
    tier: Literal["lite", "full"]
    wait: Literal["sync", "async"]

class _CreateVerificationRequestOptional(TypedDict, total=False):
    account: str
    object: CreateVerificationRequestObject
    external: CreateVerificationRequestExternal

class CreateVerificationRequest(_CreateVerificationRequestRequired, _CreateVerificationRequestOptional):
    pass

class ProposeGenericActionResponsePolicy(TypedDict):
    version: int | None
    decision: Literal["ALLOW", "DENY", "REQUIRE_APPROVAL"]

class ProposeGenericActionResponse(TypedDict):
    action_id: str
    type: str
    execution_mode: Literal["managed", "delegated"]
    snapshot_schema: str
    snapshot_hash: str
    expires_at: str
    policy: ProposeGenericActionResponsePolicy

class UndoActionResponsePolicy(TypedDict):
    version: int | None
    decision: Literal["REQUIRE_APPROVAL", "DENY"]

class UndoActionResponse(TypedDict):
    action_id: str
    type: str
    execution_mode: Literal["managed", "delegated"]
    snapshot_schema: str
    snapshot_hash: str
    expires_at: str
    policy: UndoActionResponsePolicy
    undoes: str

class VerificationV1ExternalOption0(TypedDict, total=False):
    source: Literal["api", "mcp", "n8n", "sdk_ts", "sdk_python", "x402", "langchain", "openai_agents", "vercel_ai", "claude_agent_sdk", "other"]
    action_id: str
    trace_id: str

class VerificationV1Cost(TypedDict):
    state: Literal["known"]
    amount_micros: str

class VerificationV1SignatureOption0Option1(TypedDict):
    kid: str
    jws: str

class _VerificationV1Required(TypedDict):
    verification_id: str
    state: Literal["reading", "done"]
    type: str
    provider: str
    account: str | None
    object_id: str | None
    since: str
    since_by: Literal["caller"]
    tier: Literal["lite", "full"]
    verdict: Literal["VERIFIED", "MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE"] | None
    code: str | None
    failed: str | None
    counts: dict[str, int]
    matched_by: Literal["reported", "search"] | None
    duplicate_of: str | None
    rechecks_of: str | None
    external: VerificationV1ExternalOption0 | None
    cost: VerificationV1Cost
    signature: Literal["pending"] | VerificationV1SignatureOption0Option1 | None
    created_at: str
    decided_at: str | None

class _VerificationV1Optional(TypedDict, total=False):
    hint: Literal["send an earlier since"]
    public: bool
    public_id: str | None

class VerificationV1(_VerificationV1Required, _VerificationV1Optional):
    pass

class ExecutionTokenResponseX402(TypedDict):
    nonce: str

class _ExecutionTokenResponseRequired(TypedDict):
    action_id: str
    execution_token: str
    expires_at: str
    snapshot_hash: str

class _ExecutionTokenResponseOptional(TypedDict, total=False):
    x402: ExecutionTokenResponseX402

class ExecutionTokenResponse(_ExecutionTokenResponseRequired, _ExecutionTokenResponseOptional):
    pass

class ReportResultResponseCostOption0(TypedDict):
    state: Literal["unknown"]

class ReportResultResponseCostOption1Items(TypedDict):
    provider_id: str
    provider_request_id: str
    amount_micros: str
    status: Literal["recorded", "duplicate"]

class ReportResultResponseCostOption1(TypedDict):
    state: Literal["reported"]
    items: list[ReportResultResponseCostOption1Items]

class ReportResultResponse(TypedDict):
    action_id: str
    execution_status: Literal["NOT_STARTED", "QUEUED", "DISPATCHING", "SUCCEEDED", "FAILED", "UNKNOWN"]
    evidence_level: Literal["self_reported", "observed", "verified"] | None
    late: bool
    cost: ReportResultResponseCostOption0 | ReportResultResponseCostOption1

class ResolveUnknownResponse(TypedDict):
    action_id: str
    execution_status: Literal["FAILED", "SUCCEEDED"]
    evidence_level: Literal["self_reported"]

class BudgetStatusPeriod(TypedDict):
    start: str
    end: str

class BudgetStatus(TypedDict):
    budget_id: str
    currency: str
    period: BudgetStatusPeriod
    limit_micros: str
    spent_micros: str
    held_micros: str
    available_micros: str
    blocked: bool
    blocked_reason: str | None

class PolicyVersionOption0(TypedDict):
    version: None

class PolicyVersionOption1(TypedDict):
    version: int
    document_hash: str
    created_at: str
    document: PolicyDocumentRead

PolicyVersion = PolicyVersionOption0 | PolicyVersionOption1

class PublishPolicyResponse(TypedDict):
    version: int
    document_hash: str
    created_at: str

class KillSwitchRecord(TypedDict):
    scope: Literal["org", "api_key"]
    api_key_id: str | None
    state: Literal["on", "off"]
    reason: str
    occurred_at: str

class _KillSwitchStatusOrgRequired(TypedDict):
    state: Literal["on", "off"]
    since: str | None

class _KillSwitchStatusOrgOptional(TypedDict, total=False):
    set_by: str | None
    rule: str | None

class KillSwitchStatusOrg(_KillSwitchStatusOrgRequired, _KillSwitchStatusOrgOptional):
    pass

class _KillSwitchStatusApiKeysRequired(TypedDict):
    api_key_id: str
    state: Literal["on", "off"]
    since: str

class _KillSwitchStatusApiKeysOptional(TypedDict, total=False):
    set_by: str | None
    rule: str | None

class KillSwitchStatusApiKeys(_KillSwitchStatusApiKeysRequired, _KillSwitchStatusApiKeysOptional):
    pass

class KillSwitchStatusGlobal(TypedDict):
    state: Literal["on", "off"]

KillSwitchStatus = TypedDict(
    "KillSwitchStatus",
    {
        "org": KillSwitchStatusOrg,
        "api_keys": list[KillSwitchStatusApiKeys],
        "global": KillSwitchStatusGlobal,
    },
)

class AnomalyAlertListDataBudgetOption0(TypedDict):
    budget_id: str
    currency: str

class AnomalyAlertListDataSpendOption0(TypedDict):
    observed_micros: str
    limit_micros: str

class AnomalyAlertListDataKillSwitchOption0(TypedDict):
    scope: Literal["org", "api_key"]
    api_key_id: str | None

class AnomalyAlertListData(TypedDict):
    id: str
    rule: str
    recorded_at: str
    window_start: str
    window_end: str
    observed: int
    threshold: int
    api_key_id: str | None
    budget: AnomalyAlertListDataBudgetOption0 | None
    spend: AnomalyAlertListDataSpendOption0 | None
    kill_switch: AnomalyAlertListDataKillSwitchOption0 | None

class AnomalyAlertList(TypedDict):
    data: list[AnomalyAlertListData]
    more: bool

class AnomalySettingsSpendRate(TypedDict):
    enabled: bool
    threshold: int
    auto_switch: Literal["on", "off"]
    source: Literal["default", "set"]

class AnomalySettingsFailureBurst(TypedDict):
    enabled: bool
    threshold: int
    auto_switch: Literal["on", "off"]
    source: Literal["default", "set"]

class AnomalySettingsOverage(TypedDict):
    enabled: bool
    source: Literal["default", "set"]

class AnomalySettings(TypedDict):
    spend_rate: AnomalySettingsSpendRate
    failure_burst: AnomalySettingsFailureBurst
    overage: AnomalySettingsOverage
    updated_at: str | None

class ListActionsResponse(TypedDict):
    data: list[ActionStatusV1]
    next_cursor: str | None

class _ActionReceiptV1TargetOption0Required(TypedDict):
    kind: Literal["cms_post"]
    site_id: str
    post_id: str
    draft_version: str

class _ActionReceiptV1TargetOption0Optional(TypedDict, total=False):
    host: str

class ActionReceiptV1TargetOption0(_ActionReceiptV1TargetOption0Required, _ActionReceiptV1TargetOption0Optional):
    pass

class _ActionReceiptV1TargetOption1Required(TypedDict):
    kind: Literal["generic"]

class _ActionReceiptV1TargetOption1Optional(TypedDict, total=False):
    host: str
    url: str

class ActionReceiptV1TargetOption1(_ActionReceiptV1TargetOption1Required, _ActionReceiptV1TargetOption1Optional):
    pass

class _ActionReceiptV1SnapshotRequired(TypedDict):
    schema: str
    hash: str
    content: Any

class _ActionReceiptV1SnapshotOptional(TypedDict, total=False):
    erased_at: str | None

class ActionReceiptV1Snapshot(_ActionReceiptV1SnapshotRequired, _ActionReceiptV1SnapshotOptional):
    pass

class ActionReceiptV1PolicyOption0(TypedDict):
    version: None
    decision: Literal["REQUIRE_APPROVAL"]
    matched_rules: list[Any]
    document_hash: None
    reason: str

class _ActionReceiptV1PolicyOption1Required(TypedDict):
    version: int
    decision: Literal["ALLOW", "DENY", "REQUIRE_APPROVAL"]
    matched_rules: list[str]
    document_hash: str

class _ActionReceiptV1PolicyOption1Optional(TypedDict, total=False):
    reason: str

class ActionReceiptV1PolicyOption1(_ActionReceiptV1PolicyOption1Required, _ActionReceiptV1PolicyOption1Optional):
    pass

class ActionReceiptV1AuthorizationApprovalOption0Approver(TypedDict):
    user_id: str
    display_name: str | None

class _ActionReceiptV1AuthorizationApprovalOption0Required(TypedDict):
    decision: Literal["approve", "reject"]
    snapshot_hash: str
    approver: ActionReceiptV1AuthorizationApprovalOption0Approver
    decided_at: str

class _ActionReceiptV1AuthorizationApprovalOption0Optional(TypedDict, total=False):
    channel: str

class ActionReceiptV1AuthorizationApprovalOption0(_ActionReceiptV1AuthorizationApprovalOption0Required, _ActionReceiptV1AuthorizationApprovalOption0Optional):
    pass

class ActionReceiptV1Authorization(TypedDict):
    status: Literal["PENDING", "AUTHORIZED", "DENIED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"]
    expires_at: str
    approval: ActionReceiptV1AuthorizationApprovalOption0 | None

class ActionReceiptV1ExecutionAttempts(TypedDict):
    attempt_no: int
    started_at: str
    outcome: Literal["succeeded", "failed", "unknown"] | None

class ActionReceiptV1ExecutionReportOption0(TypedDict):
    outcome: Literal["succeeded", "failed", "unknown"]
    late: bool
    external_action_id: str | None
    reported_at: str

class ActionReceiptV1ExecutionTokenOption0(TypedDict):
    issued_at: str
    expires_at: str
    state: Literal["live", "redeemed", "expired", "revoked"]

class ActionReceiptV1Execution(TypedDict):
    status: Literal["NOT_STARTED", "QUEUED", "DISPATCHING", "SUCCEEDED", "FAILED", "UNKNOWN"]
    closed_at: str | None
    reconciliation_pending: bool
    manual_check_required: bool
    attempts: list[ActionReceiptV1ExecutionAttempts]
    report: ActionReceiptV1ExecutionReportOption0 | None
    token: ActionReceiptV1ExecutionTokenOption0 | None

class ActionReceiptV1VerificationResultsOption0EvidenceChecksOption0(TypedDict):
    post_id: bool
    published: bool
    content: bool

class ActionReceiptV1VerificationResultsOption0Evidence(TypedDict):
    fetched_at: str
    post_id: str | None
    status: str | None
    modified_gmt: str | None
    content_hash: str | None
    expected_content_hash: str | None
    checks: ActionReceiptV1VerificationResultsOption0EvidenceChecksOption0 | None
    link: str | None
    error: Literal["read_failed", "incomplete_readback", "unrecognised"] | None

class ActionReceiptV1VerificationResultsOption0(TypedDict):
    result_id: str
    check: str
    result: Literal["pass", "fail", "unknown"]
    checked_at: str
    evidence: ActionReceiptV1VerificationResultsOption0Evidence

class ActionReceiptV1VerificationResultsOption1EvidenceRedirects(TypedDict):
    status: int
    location: str | None

class ActionReceiptV1VerificationResultsOption1EvidenceMarkersOption0(TypedDict):
    postid_class: bool | Literal["other"]
    title: bool

class ActionReceiptV1VerificationResultsOption1Evidence(TypedDict):
    fetched_at: str
    url: str | None
    final_url: str | None
    redirects: list[ActionReceiptV1VerificationResultsOption1EvidenceRedirects]
    http_status: int | None
    address_class: Literal["public", "dev_allowed"] | None
    body_bytes: int | None
    body_sha256: str | None
    markers: ActionReceiptV1VerificationResultsOption1EvidenceMarkersOption0 | None
    error: Literal["blocked_host", "blocked_address", "redirect_limit", "timeout", "too_large", "http_error", "transport", "invalid_url", "no_link_from_readback", "unrecognised"] | None

class ActionReceiptV1VerificationResultsOption1(TypedDict):
    result_id: str
    check: str
    result: Literal["pass", "fail", "unknown"]
    checked_at: str
    evidence: ActionReceiptV1VerificationResultsOption1Evidence

class ActionReceiptV1VerificationResultsOption2EvidenceRedirects(TypedDict):
    status: int
    location: str | None

class ActionReceiptV1VerificationResultsOption2EvidenceExpected(TypedDict):
    status: int
    body_contains: bool
    body_sha256: bool

class ActionReceiptV1VerificationResultsOption2EvidenceChecks(TypedDict):
    status: bool | None
    body_contains: bool | None
    body_sha256: bool | None

class ActionReceiptV1VerificationResultsOption2Evidence(TypedDict):
    fetched_at: str
    url: str | None
    final_url: str | None
    redirects: list[ActionReceiptV1VerificationResultsOption2EvidenceRedirects]
    http_status: int | None
    address_class: Literal["public", "dev_allowed"] | None
    body_bytes: int | None
    body_sha256: str | None
    expected: ActionReceiptV1VerificationResultsOption2EvidenceExpected
    checks: ActionReceiptV1VerificationResultsOption2EvidenceChecks
    error: Literal["blocked_host", "blocked_address", "redirect_limit", "timeout", "too_large", "http_error", "transport", "invalid_url", "unrecognised"] | None

class ActionReceiptV1VerificationResultsOption2(TypedDict):
    result_id: str
    check: str
    result: Literal["pass", "fail", "unknown"]
    checked_at: str
    evidence: ActionReceiptV1VerificationResultsOption2Evidence

class _ActionReceiptV1VerificationResultsOption3EvidenceRequired(TypedDict):
    fetched_at: str
    provider: Literal["stripe", "shopify", "notion", "slack", "webflow", "search_console", "discord", "bluesky", "teams", "mailchimp", "woocommerce"]
    verdict: Literal["pass", "mismatch", "unknown"]
    object_id: str | None
    object_status: str | None
    amount_minor: str | None
    currency: str | None
    created_at: str | None
    last_edited_time: str | None
    posted_at: str | None
    properties_checked: str | None
    failed: Literal["wrong_parent", "status", "currency", "amount", "object_older_than_token", "object_reused", "text", "properties", "title", "author", "unrecognised"] | None
    matched_by: Literal["reported", "search"] | None
    error: Literal["no_credential", "provider_unavailable", "read_failed", "account_mismatch", "invalid_plan", "list_truncated", "read_truncated", "page_not_found", "pending", "ambiguous", "no_match", "reported_not_in_payment", "reported_not_in_channel", "same_second_as_token", "item_not_found", "not_published", "malformed", "reported_missing", "scope_missing", "clock_skew", "no_unpublish_event", "credential_can_write", "unrecognised"] | None

class _ActionReceiptV1VerificationResultsOption3EvidenceOptional(TypedDict, total=False):
    submitted_at: str | None
    downloaded_at: str | None
    errors_count: str | None
    warnings_count: str | None

class ActionReceiptV1VerificationResultsOption3Evidence(_ActionReceiptV1VerificationResultsOption3EvidenceRequired, _ActionReceiptV1VerificationResultsOption3EvidenceOptional):
    pass

class ActionReceiptV1VerificationResultsOption3(TypedDict):
    result_id: str
    check: str
    result: Literal["pass", "fail", "unknown"]
    checked_at: str
    evidence: ActionReceiptV1VerificationResultsOption3Evidence

class ActionReceiptV1VerificationResultsOption4EvidenceBlockOption0(TypedDict):
    number: str
    hash: str | None

class ActionReceiptV1VerificationResultsOption4EvidenceChainSpecificOption0Option0BuilderCodesOption0(TypedDict):
    source: str
    read: Literal["ok", "unavailable"]
    present: bool | None
    levyrail_in_s: bool | None

class ActionReceiptV1VerificationResultsOption4EvidenceChainSpecificOption0Option0(TypedDict):
    family: Literal["evm"]
    log_index: int
    builder_codes: ActionReceiptV1VerificationResultsOption4EvidenceChainSpecificOption0Option0BuilderCodesOption0 | None

class ActionReceiptV1VerificationResultsOption4EvidenceChainSpecificOption0Option1(TypedDict):
    family: Literal["solana"]
    outer: int
    inner: int | None
    recent_blockhash: str

class ActionReceiptV1VerificationResultsOption4EvidenceSources(TypedDict):
    label: str
    reading_version: int | None
    reading_sha256: str | None

class ActionReceiptV1VerificationResultsOption4Evidence(TypedDict):
    network: str
    transaction: str | None
    block: ActionReceiptV1VerificationResultsOption4EvidenceBlockOption0 | None
    chain_specific: ActionReceiptV1VerificationResultsOption4EvidenceChainSpecificOption0Option0 | ActionReceiptV1VerificationResultsOption4EvidenceChainSpecificOption0Option1 | None
    payer: str | None
    payee: str | None
    asset: str | None
    amount: str | None
    nonce: str
    nonce_matched: bool | None
    final: bool | None
    sources: list[ActionReceiptV1VerificationResultsOption4EvidenceSources]
    reason: str | None
    failed: list[Literal["payee", "amount", "failed_transaction"]]
    fetched_at: str

class ActionReceiptV1VerificationResultsOption4(TypedDict):
    result_id: str
    check: str
    result: Literal["pass", "fail", "unknown"]
    checked_at: str
    evidence: ActionReceiptV1VerificationResultsOption4Evidence

class ActionReceiptV1VerificationResultsOption5EvidenceChecksOption0(TypedDict):
    post_id: bool
    draft: bool
    content: bool
    after_token: bool

class ActionReceiptV1VerificationResultsOption5Evidence(TypedDict):
    fetched_at: str
    post_id: str | None
    status: str | None
    modified_gmt: str | None
    token_at: str | None
    checks: ActionReceiptV1VerificationResultsOption5EvidenceChecksOption0 | None
    error: Literal["read_failed", "incomplete_readback", "same_second_as_token", "no_undo_target", "unrecognised"] | None

class ActionReceiptV1VerificationResultsOption5(TypedDict):
    result_id: str
    check: str
    result: Literal["pass", "fail", "unknown"]
    checked_at: str
    evidence: ActionReceiptV1VerificationResultsOption5Evidence

class ActionReceiptV1VerificationResultsOption6(TypedDict):
    result_id: str
    check: str
    result: Literal["pass", "fail", "unknown"]
    checked_at: str
    evidence: None

class ActionReceiptV1VerificationResultsOption7(TypedDict):
    result_id: str
    check: str
    result: Literal["pass", "fail", "unknown"]
    checked_at: str
    evidence: dict[str, Any]

ActionReceiptV1VerificationResultsOption7.__doc__ = "A result of a check this document does not name yet. A client shows it and does not fail on it (spec \u00a71.9)."

class ActionReceiptV1VerificationMismatchOption0(TypedDict):
    claimed_by: Literal["report", "dispatch"]
    recorded_at: str

class _ActionReceiptV1VerificationRequired(TypedDict):
    status: Literal["NOT_CHECKED", "VERIFIED", "FAILED", "UNKNOWN"]
    planned_checks: list[str]
    results: list[ActionReceiptV1VerificationResultsOption0 | ActionReceiptV1VerificationResultsOption1 | ActionReceiptV1VerificationResultsOption2 | ActionReceiptV1VerificationResultsOption3 | ActionReceiptV1VerificationResultsOption4 | ActionReceiptV1VerificationResultsOption5 | ActionReceiptV1VerificationResultsOption6 | ActionReceiptV1VerificationResultsOption7]

class _ActionReceiptV1VerificationOptional(TypedDict, total=False):
    mismatch: ActionReceiptV1VerificationMismatchOption0 | None

class ActionReceiptV1Verification(_ActionReceiptV1VerificationRequired, _ActionReceiptV1VerificationOptional):
    pass

class ActionReceiptV1EventsActor(TypedDict):
    kind: str
    id: str | None

ActionReceiptV1Events = TypedDict(
    "ActionReceiptV1Events",
    {
        "seq": int,
        "axis": Literal["authorization", "execution", "verification"],
        "from": str,
        "to": str,
        "actor": ActionReceiptV1EventsActor,
        "source": str,
        "reason": str | None,
        "occurred_at": str,
    },
)

class ActionReceiptV1AnchorsChains(TypedDict):
    chain: Literal["eip155:8453", "eip155:84532", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]
    tx: str | None
    status: Literal["pending", "anchored", "unknown"]
    block: str | None
    block_time: str | None

class ActionReceiptV1AnchorsTimestamp(TypedDict):
    status: Literal["pending", "stamped", "failed"]
    gen_time: str | None
    tsa: str | None
    token_sha256: str | None

class _ActionReceiptV1AnchorsRequired(TypedDict):
    schema: Literal["levyrail.receipt_anchor.v1"]
    receipt_version: int
    kid: str
    period: str
    tree_size: int
    leaf_index: int
    salt: str
    path: list[str]
    root: str
    chains: list[ActionReceiptV1AnchorsChains]

class _ActionReceiptV1AnchorsOptional(TypedDict, total=False):
    timestamp: ActionReceiptV1AnchorsTimestamp

class ActionReceiptV1Anchors(_ActionReceiptV1AnchorsRequired, _ActionReceiptV1AnchorsOptional):
    pass

class _ActionReceiptV1Required(TypedDict):
    schema: Literal["levyrail.receipt.v1"]
    receipt_id: str
    action_id: str
    workflow_id: str | None
    type: str
    execution_mode: Literal["managed", "delegated"]
    sandbox: bool
    evidence_level: Literal["self_reported", "observed", "verified"] | None
    target: ActionReceiptV1TargetOption0 | ActionReceiptV1TargetOption1
    snapshot: ActionReceiptV1Snapshot
    policy: ActionReceiptV1PolicyOption0 | ActionReceiptV1PolicyOption1
    authorization: ActionReceiptV1Authorization
    execution: ActionReceiptV1Execution
    verification: ActionReceiptV1Verification
    cost: CostV1
    events: list[ActionReceiptV1Events]

class _ActionReceiptV1Optional(TypedDict, total=False):
    vat: ReceiptVat | None
    x402: ReceiptX402 | None
    signatures: list[ReceiptSignature]
    unsigned_reason: str | None
    anchors: list[ActionReceiptV1Anchors]

class ActionReceiptV1(_ActionReceiptV1Required, _ActionReceiptV1Optional):
    pass

class UsageResponseActions(TypedDict):
    limit: int
    used: int
    remaining: int
    resets_at: str

class UsageResponseVerifications(TypedDict):
    limit: int
    used: int
    remaining: int
    resets_at: str

class UsageResponseApiKeys(TypedDict):
    limit: int
    live: int

class _UsageResponseRequired(TypedDict):
    plan: str
    day: str
    actions: UsageResponseActions

class _UsageResponseOptional(TypedDict, total=False):
    verifications: UsageResponseVerifications
    api_keys: UsageResponseApiKeys

class UsageResponse(_UsageResponseRequired, _UsageResponseOptional):
    pass

class _PublicReceiptV1SnapshotRequired(TypedDict):
    hash: str

class _PublicReceiptV1SnapshotOptional(TypedDict, total=False):
    schema: Literal["levyrail.cms_publish.v1"]
    title: str

class PublicReceiptV1Snapshot(_PublicReceiptV1SnapshotRequired, _PublicReceiptV1SnapshotOptional):
    pass

class _PublicReceiptV1TargetRequired(TypedDict):
    host: str

class _PublicReceiptV1TargetOptional(TypedDict, total=False):
    post_id: str
    link: str

class PublicReceiptV1Target(_PublicReceiptV1TargetRequired, _PublicReceiptV1TargetOptional):
    pass

class PublicReceiptV1AuthorizationApprovalOption0(TypedDict):
    decision: Literal["approve"]
    decided_at: str
    approved_by: Literal["client_approver"]

class PublicReceiptV1Authorization(TypedDict):
    status: Literal["AUTHORIZED"]
    approval: PublicReceiptV1AuthorizationApprovalOption0 | None

class PublicReceiptV1ExecutionAttempts(TypedDict):
    started_at: str
    outcome: Literal["succeeded", "failed", "unknown"] | None

class _PublicReceiptV1ExecutionRequired(TypedDict):
    closed_at: str

class _PublicReceiptV1ExecutionOptional(TypedDict, total=False):
    status: Literal["SUCCEEDED"]
    attempts: list[PublicReceiptV1ExecutionAttempts]

class PublicReceiptV1Execution(_PublicReceiptV1ExecutionRequired, _PublicReceiptV1ExecutionOptional):
    pass

class _PublicReceiptV1VerificationChecksRequired(TypedDict):
    check: str
    result: Literal["pass"]
    checked_at: str

class _PublicReceiptV1VerificationChecksOptional(TypedDict, total=False):
    url: str
    content_match: bool

class PublicReceiptV1VerificationChecks(_PublicReceiptV1VerificationChecksRequired, _PublicReceiptV1VerificationChecksOptional):
    pass

class _PublicReceiptV1VerificationRequired(TypedDict):
    checks: list[PublicReceiptV1VerificationChecks]

class _PublicReceiptV1VerificationOptional(TypedDict, total=False):
    status: Literal["VERIFIED"]
    evidence_level: Literal["verified"]

class PublicReceiptV1Verification(_PublicReceiptV1VerificationRequired, _PublicReceiptV1VerificationOptional):
    pass

class PublicReceiptV1CostLines(TypedDict):
    kind: str
    cost_status: Literal["NOT_APPLICABLE", "RESERVED", "PENDING", "METERED", "RECONCILED", "RELEASED"]
    amount: MoneyAmountV1

class PublicReceiptV1Cost(TypedDict):
    currency: str
    lines: list[PublicReceiptV1CostLines]
    total: CostTotalV1

class PublicReceiptV1EventsActor(TypedDict):
    kind: str

PublicReceiptV1Events = TypedDict(
    "PublicReceiptV1Events",
    {
        "seq": int,
        "axis": Literal["authorization", "execution", "verification"],
        "from": str,
        "to": str,
        "actor": PublicReceiptV1EventsActor,
        "source": str,
        "reason": str | None,
        "occurred_at": str,
    },
)

class PublicReceiptV1AnchorsChains(TypedDict):
    chain: Literal["eip155:8453", "eip155:84532", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]
    tx: str | None
    status: Literal["pending", "anchored", "unknown"]
    block: str | None
    block_time: str | None

class PublicReceiptV1AnchorsTimestamp(TypedDict):
    status: Literal["pending", "stamped", "failed"]
    gen_time: str | None
    tsa: str | None
    token_sha256: str | None

class _PublicReceiptV1AnchorsRequired(TypedDict):
    schema: Literal["levyrail.receipt_anchor.v1"]
    receipt_version: int
    kid: str
    period: str
    tree_size: int
    leaf_index: int
    salt: str
    path: list[str]
    root: str
    chains: list[PublicReceiptV1AnchorsChains]

class _PublicReceiptV1AnchorsOptional(TypedDict, total=False):
    timestamp: PublicReceiptV1AnchorsTimestamp

class PublicReceiptV1Anchors(_PublicReceiptV1AnchorsRequired, _PublicReceiptV1AnchorsOptional):
    pass

class PublicReceiptV1ConfirmationsOption0DataSignatures(TypedDict):
    kid: str
    jws: str
    signed_at: str

class PublicReceiptV1ConfirmationsOption0DataAnchorsChains(TypedDict):
    chain: Literal["eip155:8453", "eip155:84532", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]
    tx: str | None
    status: Literal["pending", "anchored", "unknown"]
    block: str | None
    block_time: str | None

class PublicReceiptV1ConfirmationsOption0DataAnchorsTimestamp(TypedDict):
    status: Literal["pending", "stamped", "failed"]
    gen_time: str | None
    tsa: str | None
    token_sha256: str | None

class _PublicReceiptV1ConfirmationsOption0DataAnchorsRequired(TypedDict):
    schema: Literal["levyrail.confirmation_anchor.v1"]
    confirmation_id: str
    kid: str
    period: str
    tree_size: int
    leaf_index: int
    salt: str
    path: list[str]
    root: str
    chains: list[PublicReceiptV1ConfirmationsOption0DataAnchorsChains]

class _PublicReceiptV1ConfirmationsOption0DataAnchorsOptional(TypedDict, total=False):
    timestamp: PublicReceiptV1ConfirmationsOption0DataAnchorsTimestamp

class PublicReceiptV1ConfirmationsOption0DataAnchors(_PublicReceiptV1ConfirmationsOption0DataAnchorsRequired, _PublicReceiptV1ConfirmationsOption0DataAnchorsOptional):
    pass

PublicReceiptV1ConfirmationsOption0Data = TypedDict(
    "PublicReceiptV1ConfirmationsOption0Data",
    {
        "id": str,
        "receipt_kind": Literal["action", "verification"],
        "receipt_id": str,
        "receipt_version": int,
        "as": Literal["agency", "client"],
        "channel": Literal["session", "email_link", "agency_registered_email"],
        "withdraws": str | None,
        "confirmed_at": str,
        "signature_status": Literal["pending", "signed"],
        "signatures": list[PublicReceiptV1ConfirmationsOption0DataSignatures],
        "anchors": list[PublicReceiptV1ConfirmationsOption0DataAnchors],
        "address_changed_since_confirmation": bool,
    },
)

PublicReceiptV1ConfirmationsOption0State = TypedDict(
    "PublicReceiptV1ConfirmationsOption0State",
    {
        "confirmation_id": str,
        "as": Literal["agency", "client"],
        "status": Literal["active", "withdrawn"],
    },
)

class PublicReceiptV1ConfirmationsOption0(TypedDict):
    data: list[PublicReceiptV1ConfirmationsOption0Data]
    state: list[PublicReceiptV1ConfirmationsOption0State]

PublicReceiptV1ConfirmationsOption1 = TypedDict(
    "PublicReceiptV1ConfirmationsOption1",
    {
        "as": Literal["agency", "client"],
        "confirmed_at": str,
        "status": Literal["active", "withdrawn"],
        "address_changed_since_confirmation": bool,
    },
)

class PublicReceiptV1UndoneOption0(TypedDict):
    at: str

class _PublicReceiptV1Required(TypedDict):
    schema: Literal["levyrail.public_receipt.v1"]
    action_id: str
    type: str
    snapshot: PublicReceiptV1Snapshot
    verification: PublicReceiptV1Verification

class _PublicReceiptV1Optional(TypedDict, total=False):
    provider: str
    target: PublicReceiptV1Target
    authorization: PublicReceiptV1Authorization
    execution: PublicReceiptV1Execution
    cost: PublicReceiptV1Cost
    events: list[PublicReceiptV1Events]
    signatures: list[ReceiptSignature]
    unsigned_reason: str | None
    anchors: list[PublicReceiptV1Anchors]
    confirmations: PublicReceiptV1ConfirmationsOption0 | list[PublicReceiptV1ConfirmationsOption1]
    undone: PublicReceiptV1UndoneOption0 | None

class PublicReceiptV1(_PublicReceiptV1Required, _PublicReceiptV1Optional):
    pass

class PublicVerificationV1Checks(TypedDict):
    check: str
    result: Literal["pass", "fail", "unknown"]
    checked_at: str

class PublicVerificationV1Signature(TypedDict):
    kid: str
    jws: str

class _PublicVerificationV1Required(TypedDict):
    schema: Literal["levyrail.public_verification.v1"]
    verification_id: str
    type: str
    provider: str
    verdict: Literal["VERIFIED"]
    since: str
    checks: list[PublicVerificationV1Checks]
    tier: Literal["lite", "full"]
    object_sha256: str
    signature: PublicVerificationV1Signature
    published_at: str

class _PublicVerificationV1Optional(TypedDict, total=False):
    host: str

class PublicVerificationV1(_PublicVerificationV1Required, _PublicVerificationV1Optional):
    pass

class ActionStatusV1Status(TypedDict):
    authorization: Literal["PENDING", "AUTHORIZED", "DENIED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"]
    execution: Literal["NOT_STARTED", "QUEUED", "DISPATCHING", "SUCCEEDED", "FAILED", "UNKNOWN"]
    verification: Literal["NOT_CHECKED", "VERIFIED", "FAILED", "UNKNOWN"]

class ActionStatusV1(TypedDict):
    action_id: str
    type: str
    execution_mode: Literal["managed", "delegated"]
    sandbox: bool
    workflow_id: str | None
    site_id: str | None
    post_id: str | None
    status: ActionStatusV1Status
    evidence_level: Literal["self_reported", "observed", "verified"] | None
    snapshot_hash: str
    expires_at: str
    closed_at: str | None
    undoes: str | None
    undo: str | None
    undone_by: str | None

class MoneyAmountV1Option0Exact(TypedDict):
    num: str
    den: str

class _MoneyAmountV1Option0Required(TypedDict):
    state: Literal["known"]
    amount_micros: str
    basis: str

class _MoneyAmountV1Option0Optional(TypedDict, total=False):
    level: str
    exact: MoneyAmountV1Option0Exact

class MoneyAmountV1Option0(_MoneyAmountV1Option0Required, _MoneyAmountV1Option0Optional):
    pass

class _MoneyAmountV1Option1Required(TypedDict):
    state: Literal["pending"]

class _MoneyAmountV1Option1Optional(TypedDict, total=False):
    reserved_micros: str

class MoneyAmountV1Option1(_MoneyAmountV1Option1Required, _MoneyAmountV1Option1Optional):
    pass

class MoneyAmountV1Option2(TypedDict):
    state: Literal["not_applicable"]
    note: str

MoneyAmountV1 = MoneyAmountV1Option0 | MoneyAmountV1Option1 | MoneyAmountV1Option2

class CostLineV1Duplicates(TypedDict):
    provider_id: str
    provider_request_id: str
    amount_micros: str

class _CostLineV1Required(TypedDict):
    kind: str
    operation_id: str | None
    cost_status: Literal["NOT_APPLICABLE", "RESERVED", "PENDING", "METERED", "RECONCILED", "RELEASED"]
    amount: MoneyAmountV1

class _CostLineV1Optional(TypedDict, total=False):
    estimated: MoneyAmountV1
    reserved: MoneyAmountV1
    metered: MoneyAmountV1
    reconciled: MoneyAmountV1
    duplicates: list[CostLineV1Duplicates]

class CostLineV1(_CostLineV1Required, _CostLineV1Optional):
    pass

class CostTotalV1Option0Exact(TypedDict):
    num: str
    den: str

class _CostTotalV1Option0Required(TypedDict):
    state: Literal["known"]
    amount_micros: str

class _CostTotalV1Option0Optional(TypedDict, total=False):
    exact: CostTotalV1Option0Exact

class CostTotalV1Option0(_CostTotalV1Option0Required, _CostTotalV1Option0Optional):
    pass

class CostTotalV1Option1Exact(TypedDict):
    num: str
    den: str

class _CostTotalV1Option1Required(TypedDict):
    state: Literal["pending"]
    known_micros: str

class _CostTotalV1Option1Optional(TypedDict, total=False):
    exact: CostTotalV1Option1Exact

class CostTotalV1Option1(_CostTotalV1Option1Required, _CostTotalV1Option1Optional):
    pass

CostTotalV1 = CostTotalV1Option0 | CostTotalV1Option1

class CostV1(TypedDict):
    currency: str
    lines: list[CostLineV1]
    total: CostTotalV1

class VatInfoCandidateRatesOption0(TypedDict):
    country: str
    rate: str

class VatInfoViesOption0(TypedDict):
    result: str
    checked_at: str
    consultation_number: str | None

class VatInfoRatesTable(TypedDict):
    snapshot_id: str
    date: str

class VatInfo(TypedDict):
    version: int
    outcome: Literal["domestic", "reverse_charge", "taxed_in_customer_country", "taxed_in_supplier_country", "not_checked", "needs_review"]
    reason: str | None
    rule_row: int
    taxed_in: str | None
    rate: str | None
    candidate_rates: list[VatInfoCandidateRatesOption0] | None
    net_amount: str | None
    currency: str | None
    tax_exact: str | None
    tax_display: str | None
    vies: VatInfoViesOption0 | None
    rates_table: VatInfoRatesTable
    as_of: str
    note: str

class ReceiptVatOption1(TypedDict):
    status: Literal["pending"]

ReceiptVat = VatInfo | ReceiptVatOption1

class ReceiptX402Limit(TypedDict):
    max_per_payment: str | None
    max_per_day: str | None
    max_per_month: str | None
    left_today: str | None
    left_this_month: str | None

class ReceiptX402ReportedOption0(TypedDict):
    network: str
    asset: str
    payer: str
    pay_to: str
    amount: str
    transaction: str

class _ReceiptX402Required(TypedDict):
    wallet: str
    network: str
    asset: str
    pay_to: str
    resource: str
    amount: str
    amount_display: str
    asset_symbol: str
    limit: ReceiptX402Limit
    counted_day: str
    state: Literal["held", "spent", "released"]
    reported: ReceiptX402ReportedOption0 | None
    mismatch: list[str]
    note: str

class _ReceiptX402Optional(TypedDict, total=False):
    resource_query_sha256: str | None
    testnet: bool

class ReceiptX402(_ReceiptX402Required, _ReceiptX402Optional):
    pass

class ConfirmationListDataSignatures(TypedDict):
    kid: str
    jws: str
    signed_at: str

class ConfirmationListDataAnchorsChains(TypedDict):
    chain: Literal["eip155:8453", "eip155:84532", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]
    tx: str | None
    status: Literal["pending", "anchored", "unknown"]
    block: str | None
    block_time: str | None

class ConfirmationListDataAnchorsTimestamp(TypedDict):
    status: Literal["pending", "stamped", "failed"]
    gen_time: str | None
    tsa: str | None
    token_sha256: str | None

class _ConfirmationListDataAnchorsRequired(TypedDict):
    schema: Literal["levyrail.confirmation_anchor.v1"]
    confirmation_id: str
    kid: str
    period: str
    tree_size: int
    leaf_index: int
    salt: str
    path: list[str]
    root: str
    chains: list[ConfirmationListDataAnchorsChains]

class _ConfirmationListDataAnchorsOptional(TypedDict, total=False):
    timestamp: ConfirmationListDataAnchorsTimestamp

class ConfirmationListDataAnchors(_ConfirmationListDataAnchorsRequired, _ConfirmationListDataAnchorsOptional):
    pass

ConfirmationListData = TypedDict(
    "ConfirmationListData",
    {
        "id": str,
        "receipt_kind": Literal["action", "verification"],
        "receipt_id": str,
        "receipt_version": int,
        "as": Literal["agency", "client"],
        "channel": Literal["session", "email_link", "agency_registered_email"],
        "withdraws": str | None,
        "confirmed_at": str,
        "signature_status": Literal["pending", "signed"],
        "signatures": list[ConfirmationListDataSignatures],
        "anchors": list[ConfirmationListDataAnchors],
        "address_changed_since_confirmation": bool,
    },
)

ConfirmationListState = TypedDict(
    "ConfirmationListState",
    {
        "confirmation_id": str,
        "as": Literal["agency", "client"],
        "status": Literal["active", "withdrawn"],
    },
)

class ConfirmationList(TypedDict):
    data: list[ConfirmationListData]
    state: list[ConfirmationListState]

class ReceiptSignature(TypedDict):
    receipt_version: int
    kid: str
    jws: str
    signed_at: str

class ReceiptKeysResponseKeys(TypedDict):
    kty: Literal["OKP"]
    crv: Literal["Ed25519"]
    alg: Literal["EdDSA"]
    use: Literal["sig"]
    kid: str
    x: str
    status: str
    created_at: str
    activated_at: str
    retired_at: str | None
    revoked_at: str | None
    untrusted_from: str | None

class ReceiptKeysResponse(TypedDict):
    issuer: str
    keys: list[ReceiptKeysResponseKeys]

AnchorAddressesResponseAddresses = TypedDict(
    "AnchorAddressesResponseAddresses",
    {
        "chain": Literal["eip155:8453", "eip155:84532", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
        "address": str,
        "from": str,
        "until": str | None,
    },
)

class AnchorAddressesResponse(TypedDict):
    issuer: str
    addresses: list[AnchorAddressesResponseAddresses]

class PublicAnchorsResponsePeriodsChains(TypedDict):
    chain: Literal["eip155:8453", "eip155:84532", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]
    tx: str | None
    status: Literal["pending", "anchored", "unknown"]
    block: str | None
    block_time: str | None

class PublicAnchorsResponsePeriodsTimestamp(TypedDict):
    status: Literal["pending", "stamped", "failed"]
    gen_time: str | None
    tsa: str | None
    token_sha256: str | None

class _PublicAnchorsResponsePeriodsRequired(TypedDict):
    period: str
    tree_size: int
    root: str
    chains: list[PublicAnchorsResponsePeriodsChains]

class _PublicAnchorsResponsePeriodsOptional(TypedDict, total=False):
    timestamp: PublicAnchorsResponsePeriodsTimestamp

class PublicAnchorsResponsePeriods(_PublicAnchorsResponsePeriodsRequired, _PublicAnchorsResponsePeriodsOptional):
    pass

class PublicAnchorsResponse(TypedDict):
    periods: list[PublicAnchorsResponsePeriods]

class PublicAnchorPeriodChains(TypedDict):
    chain: Literal["eip155:8453", "eip155:84532", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]
    tx: str | None
    status: Literal["pending", "anchored", "unknown"]
    block: str | None
    block_time: str | None

class PublicAnchorPeriodTimestamp(TypedDict):
    status: Literal["pending", "stamped", "failed"]
    gen_time: str | None
    tsa: str | None
    token_sha256: str | None

class _PublicAnchorPeriodRequired(TypedDict):
    period: str
    tree_size: int
    root: str
    chains: list[PublicAnchorPeriodChains]

class _PublicAnchorPeriodOptional(TypedDict, total=False):
    timestamp: PublicAnchorPeriodTimestamp

class PublicAnchorPeriod(_PublicAnchorPeriodRequired, _PublicAnchorPeriodOptional):
    pass

class PublicOpenApiDocumentInfo(TypedDict):
    title: str
    version: str

class PublicOpenApiDocument(TypedDict):
    openapi: str
    info: PublicOpenApiDocumentInfo
    paths: dict[str, Any]

class _PolicyDocumentReadRulesWhenEstimatedCostRequired(TypedDict):
    currency: str

class _PolicyDocumentReadRulesWhenEstimatedCostOptional(TypedDict, total=False):
    lte_micros: str
    gte_micros: str

class PolicyDocumentReadRulesWhenEstimatedCost(_PolicyDocumentReadRulesWhenEstimatedCostRequired, _PolicyDocumentReadRulesWhenEstimatedCostOptional):
    pass

class PolicyDocumentReadRulesWhenTarget(TypedDict, total=False):
    hosts: list[str]
    url_prefixes: list[str]

PolicyDocumentReadRulesWhenTimeUtc = TypedDict(
    "PolicyDocumentReadRulesWhenTimeUtc",
    {
        "days": list[Literal["mon", "tue", "wed", "thu", "fri", "sat", "sun"]],
        "from": str,
        "to": str,
    },
)

class PolicyDocumentReadRulesWhen(TypedDict, total=False):
    action_type: list[str]
    estimated_cost: PolicyDocumentReadRulesWhenEstimatedCost
    target: PolicyDocumentReadRulesWhenTarget
    time_utc: PolicyDocumentReadRulesWhenTimeUtc

class _PolicyDocumentReadRulesRequired(TypedDict):
    id: str
    effect: Literal["ALLOW", "DENY", "REQUIRE_APPROVAL"]

class _PolicyDocumentReadRulesOptional(TypedDict, total=False):
    when: PolicyDocumentReadRulesWhen

class PolicyDocumentReadRules(_PolicyDocumentReadRulesRequired, _PolicyDocumentReadRulesOptional):
    pass

class PolicyDocumentRead(TypedDict):
    schema: Literal["levyrail.policy.v1"]
    default: Literal["REQUIRE_APPROVAL", "DENY"]
    rules: list[PolicyDocumentReadRules]

class ListActionsQuery(TypedDict, total=False):
    authorization_status: Literal["PENDING", "AUTHORIZED", "DENIED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"]
    execution_status: Literal["NOT_STARTED", "QUEUED", "DISPATCHING", "SUCCEEDED", "FAILED", "UNKNOWN"]
    verification_status: Literal["NOT_CHECKED", "VERIFIED", "FAILED", "UNKNOWN"]
    type: str
    execution_mode: Literal["managed", "delegated"]
    limit: int
    cursor: str

class GetBudgetQuery(TypedDict, total=False):
    currency: str

class ListPublicAnchorsQuery(TypedDict, total=False):
    before: str
    limit: int
