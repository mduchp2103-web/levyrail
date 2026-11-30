"""Types of the public v1 API, generated from `apps/api/openapi.json` by
`tools/generate_schemas.py`. Do not edit: run the generator.

An answer of the API is a plain `dict`; these describe it. A member that is not always there is in
the `total=False` part of its class, and an answer may carry members this version does not know
(spec section 1.9).
"""

from __future__ import annotations

from typing import Any, Literal, TypedDict

class ActionStatusResponseStatus(TypedDict):
    authorization: str
    execution: str
    verification: str

class ActionStatusResponse(TypedDict):
    action_id: str
    workflow_id: str
    type: str
    site_id: str
    post_id: str
    status: ActionStatusResponseStatus
    snapshot_hash: str
    expires_at: str
    closed_at: str | None

class ActionReceiptTarget(TypedDict):
    site_id: str
    post_id: str
    draft_version: str

class ActionReceiptSnapshot(TypedDict):
    schema: str
    hash: str
    content: Any

class ActionReceiptAuthorizationApprovalOption0Approver(TypedDict):
    user_id: str
    display_name: str

class ActionReceiptAuthorizationApprovalOption0(TypedDict):
    decision: Literal["approve", "reject"]
    snapshot_hash: str
    approver: ActionReceiptAuthorizationApprovalOption0Approver
    decided_at: str

class ActionReceiptAuthorization(TypedDict):
    status: str
    expires_at: str
    approval: ActionReceiptAuthorizationApprovalOption0 | None

class ActionReceiptExecutionAttempts(TypedDict):
    attempt_no: int
    started_at: str
    outcome: Literal["succeeded", "failed", "unknown"] | None

class ActionReceiptExecution(TypedDict):
    status: str
    closed_at: str | None
    reconciliation_pending: bool
    manual_check_required: bool
    attempts: list[ActionReceiptExecutionAttempts]

class ActionReceiptVerificationResultsOption0EvidenceChecksOption0(TypedDict):
    post_id: bool
    published: bool
    content: bool

class ActionReceiptVerificationResultsOption0Evidence(TypedDict):
    fetched_at: str
    post_id: str | None
    status: str | None
    modified_gmt: str | None
    content_hash: str | None
    expected_content_hash: str | None
    checks: ActionReceiptVerificationResultsOption0EvidenceChecksOption0 | None
    link: str | None
    error: Literal["read_failed", "incomplete_readback", "unrecognised"] | None

class ActionReceiptVerificationResultsOption0(TypedDict):
    result_id: str
    check: Literal["rest_readback"]
    result: Literal["pass", "fail", "unknown"]
    checked_at: str
    evidence: ActionReceiptVerificationResultsOption0Evidence

class ActionReceiptVerificationResultsOption1EvidenceRedirects(TypedDict):
    status: int
    location: str | None

class ActionReceiptVerificationResultsOption1EvidenceMarkersOption0(TypedDict):
    postid_class: bool | Literal["other"]
    title: bool

class ActionReceiptVerificationResultsOption1Evidence(TypedDict):
    fetched_at: str
    url: str | None
    final_url: str | None
    redirects: list[ActionReceiptVerificationResultsOption1EvidenceRedirects]
    http_status: int | None
    address_class: Literal["public", "dev_allowed"] | None
    body_bytes: int | None
    body_sha256: str | None
    markers: ActionReceiptVerificationResultsOption1EvidenceMarkersOption0 | None
    error: Literal["blocked_host", "blocked_address", "redirect_limit", "timeout", "too_large", "http_error", "transport", "invalid_url", "no_link_from_readback", "unrecognised"] | None

class ActionReceiptVerificationResultsOption1(TypedDict):
    result_id: str
    check: Literal["public_url"]
    result: Literal["pass", "fail", "unknown"]
    checked_at: str
    evidence: ActionReceiptVerificationResultsOption1Evidence

class ActionReceiptVerification(TypedDict):
    status: str
    results: list[ActionReceiptVerificationResultsOption0 | ActionReceiptVerificationResultsOption1]

class _ActionReceiptCostLinesAmountOption0Required(TypedDict):
    state: Literal["known"]
    amount_micros: str
    basis: Literal["provider_usage", "provider_billing"]

class ActionReceiptCostLinesAmountOption0(_ActionReceiptCostLinesAmountOption0Required, total=False):
    level: str

class _ActionReceiptCostLinesAmountOption1Required(TypedDict):
    state: Literal["pending"]

class ActionReceiptCostLinesAmountOption1(_ActionReceiptCostLinesAmountOption1Required, total=False):
    reserved_micros: str

class ActionReceiptCostLinesAmountOption2(TypedDict):
    state: Literal["not_applicable"]
    note: str

class ActionReceiptCostLines(TypedDict):
    kind: Literal["publish", "generation"]
    operation_id: str | None
    cost_status: Literal["NOT_APPLICABLE", "RESERVED", "PENDING", "METERED", "RECONCILED", "RELEASED"]
    amount: ActionReceiptCostLinesAmountOption0 | ActionReceiptCostLinesAmountOption1 | ActionReceiptCostLinesAmountOption2

class ActionReceiptCostTotalOption0(TypedDict):
    state: Literal["known"]
    amount_micros: str

class ActionReceiptCostTotalOption1(TypedDict):
    state: Literal["pending"]
    known_micros: str

class ActionReceiptCost(TypedDict):
    currency: str
    lines: list[ActionReceiptCostLines]
    total: ActionReceiptCostTotalOption0 | ActionReceiptCostTotalOption1

class ActionReceiptEventsActor(TypedDict):
    kind: str
    id: str | None

_ActionReceiptEventsRequired = TypedDict(
    "_ActionReceiptEventsRequired",
    {
        "seq": int,
        "axis": str,
        "from": str,
        "to": str,
        "actor": ActionReceiptEventsActor,
        "source": str,
        "reason": str | None,
        "occurred_at": str,
    },
)

class ActionReceiptEvents(_ActionReceiptEventsRequired):
    pass


class ActionReceipt(TypedDict):
    schema: Literal["levyrail.receipt.v1"]
    action_id: str
    workflow_id: str
    type: str
    target: ActionReceiptTarget
    snapshot: ActionReceiptSnapshot
    authorization: ActionReceiptAuthorization
    execution: ActionReceiptExecution
    verification: ActionReceiptVerification
    cost: ActionReceiptCost
    events: list[ActionReceiptEvents]

class OpenWorkflowRequest(TypedDict):
    site_id: str

class OpenWorkflowResponse(TypedDict):
    workflow_id: str
    site_id: str
    post_id: str

class ProposeActionRequest(TypedDict):
    workflow_id: str
    title: str
    content: str
    expires_at: str

class ProposeActionResponse(TypedDict):
    action_id: str
    workflow_id: str
    type: Literal["cms.publish_post"]
    site_id: str
    post_id: str
    snapshot_schema: str
    snapshot_hash: str
    expires_at: str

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
    display_name: str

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

class Problem(_ProblemRequired, total=False):
    detail: str
    instance: str
    remediation: str
    errors: list[ProblemErrors]
    scope: str

class ProposeGenericActionRequestEstimate(TypedDict):
    amount_micros: str
    currency: str

class _ProposeGenericActionRequestRequired(TypedDict):
    type: str
    payload: dict[str, Any]
    estimate: ProposeGenericActionRequestEstimate
    expires_at: str

class ProposeGenericActionRequest(_ProposeGenericActionRequestRequired, total=False):
    execution_mode: Literal["managed", "delegated"]

class ExecutionTokenRequest(TypedDict, total=False):
    ttl_seconds: int

class ReportResultRequestCostOption0(TypedDict):
    state: Literal["unknown"]

class _ReportResultRequestCostOption1ItemsRequired(TypedDict):
    provider_id: str
    provider_request_id: str
    amount_micros: str

class ReportResultRequestCostOption1Items(_ReportResultRequestCostOption1ItemsRequired, total=False):
    usage: dict[str, str | int | bool]

class ReportResultRequestCostOption1(TypedDict):
    state: Literal["reported"]
    items: list[ReportResultRequestCostOption1Items]

class _ReportResultRequestRequired(TypedDict):
    execution_token: str
    outcome: Literal["succeeded", "failed", "unknown"]
    cost: ReportResultRequestCostOption0 | ReportResultRequestCostOption1

class ReportResultRequest(_ReportResultRequestRequired, total=False):
    external_action_id: str

class ResolveUnknownRequest(TypedDict):
    resolution: Literal["confirmed_not_written", "confirmed_executed"]
    note: str

class PublishPolicyRequest(TypedDict):
    document: PolicyDocument

class _PolicyDocumentRulesWhenEstimatedCostRequired(TypedDict):
    currency: str

class PolicyDocumentRulesWhenEstimatedCost(_PolicyDocumentRulesWhenEstimatedCostRequired, total=False):
    lte_micros: str
    gte_micros: str

class PolicyDocumentRulesWhenTarget(TypedDict, total=False):
    hosts: list[str]
    url_prefixes: list[str]

_PolicyDocumentRulesWhenTimeUtcRequired = TypedDict(
    "_PolicyDocumentRulesWhenTimeUtcRequired",
    {
        "days": list[Literal["mon", "tue", "wed", "thu", "fri", "sat", "sun"]],
        "from": str,
        "to": str,
    },
)

class PolicyDocumentRulesWhenTimeUtc(_PolicyDocumentRulesWhenTimeUtcRequired):
    pass


class PolicyDocumentRulesWhen(TypedDict, total=False):
    action_type: list[str]
    estimated_cost: PolicyDocumentRulesWhenEstimatedCost
    target: PolicyDocumentRulesWhenTarget
    time_utc: PolicyDocumentRulesWhenTimeUtc

class _PolicyDocumentRulesRequired(TypedDict):
    id: str
    effect: Literal["ALLOW", "DENY", "REQUIRE_APPROVAL"]

class PolicyDocumentRules(_PolicyDocumentRulesRequired, total=False):
    when: PolicyDocumentRulesWhen

class PolicyDocument(TypedDict):
    schema: Literal["levyrail.policy.v1"]
    default: Literal["REQUIRE_APPROVAL", "DENY"]
    rules: list[PolicyDocumentRules]

class _SetKillSwitchRequestRequired(TypedDict):
    scope: Literal["org", "api_key"]
    state: Literal["on", "off"]
    reason: str

class SetKillSwitchRequest(_SetKillSwitchRequestRequired, total=False):
    api_key_id: str | None

class MagicLinkRequest(TypedDict):
    email: str
    turnstile_token: str

class VerifyRequest(TypedDict):
    token: str

class CreateApiKeyRequestOption0(TypedDict):
    kind: Literal["agent"]
    agent_name: str

class CreateApiKeyRequestOption1(TypedDict):
    kind: Literal["human"]

CreateApiKeyRequest = CreateApiKeyRequestOption0 | CreateApiKeyRequestOption1

class PublicationRequest(TypedDict):
    public: bool

class ProposeGenericActionResponsePolicy(TypedDict):
    version: int | None
    decision: Literal["ALLOW", "DENY", "REQUIRE_APPROVAL"]

class ProposeGenericActionResponse(TypedDict):
    action_id: str
    type: str
    execution_mode: Literal["managed", "delegated"]
    snapshot_schema: Literal["levyrail.action.v1"]
    snapshot_hash: str
    expires_at: str
    policy: ProposeGenericActionResponsePolicy

class ExecutionTokenResponse(TypedDict):
    action_id: str
    execution_token: str
    expires_at: str
    snapshot_hash: str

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

class KillSwitchStatusOrg(TypedDict):
    state: Literal["on", "off"]
    since: str | None

class KillSwitchStatusApiKeys(TypedDict):
    api_key_id: str
    state: Literal["on", "off"]
    since: str

class KillSwitchStatusGlobal(TypedDict):
    state: Literal["on", "off"]

_KillSwitchStatusRequired = TypedDict(
    "_KillSwitchStatusRequired",
    {
        "org": KillSwitchStatusOrg,
        "api_keys": list[KillSwitchStatusApiKeys],
        "global": KillSwitchStatusGlobal,
    },
)

class KillSwitchStatus(_KillSwitchStatusRequired):
    pass


class ListActionsResponse(TypedDict):
    data: list[ActionStatusV1]
    next_cursor: str | None

class ActionReceiptV1TargetOption0(TypedDict):
    kind: Literal["cms_post"]
    site_id: str
    post_id: str
    draft_version: str

class _ActionReceiptV1TargetOption1Required(TypedDict):
    kind: Literal["generic"]

class ActionReceiptV1TargetOption1(_ActionReceiptV1TargetOption1Required, total=False):
    host: str
    url: str

class ActionReceiptV1Snapshot(TypedDict):
    schema: str
    hash: str
    content: JsonValue

class ActionReceiptV1PolicyOption0(TypedDict):
    version: None
    decision: Literal["REQUIRE_APPROVAL"]
    matched_rules: list[Any]
    document_hash: None
    reason: Literal["no_policy"]

class _ActionReceiptV1PolicyOption1Required(TypedDict):
    version: int
    decision: Literal["ALLOW", "DENY", "REQUIRE_APPROVAL"]
    matched_rules: list[str]
    document_hash: str

class ActionReceiptV1PolicyOption1(_ActionReceiptV1PolicyOption1Required, total=False):
    reason: Literal["policy_unreadable"]

class ActionReceiptV1AuthorizationApprovalOption0Approver(TypedDict):
    user_id: str
    display_name: str

class ActionReceiptV1AuthorizationApprovalOption0(TypedDict):
    decision: Literal["approve", "reject"]
    snapshot_hash: str
    approver: ActionReceiptV1AuthorizationApprovalOption0Approver
    decided_at: str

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

class ActionReceiptV1Verification(TypedDict):
    status: Literal["NOT_CHECKED", "VERIFIED", "FAILED", "UNKNOWN"]
    planned_checks: list[str]
    results: list[ActionReceiptV1VerificationResultsOption0 | ActionReceiptV1VerificationResultsOption1 | ActionReceiptV1VerificationResultsOption2]

class ActionReceiptV1EventsActor(TypedDict):
    kind: Literal["user", "agent", "system"]
    id: str | None

_ActionReceiptV1EventsRequired = TypedDict(
    "_ActionReceiptV1EventsRequired",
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

class ActionReceiptV1Events(_ActionReceiptV1EventsRequired):
    pass


class ActionReceiptV1(TypedDict):
    schema: Literal["levyrail.receipt.v1"]
    receipt_id: str
    action_id: str
    workflow_id: str | None
    type: str
    execution_mode: Literal["managed", "delegated"]
    evidence_level: Literal["self_reported", "observed", "verified"] | None
    target: ActionReceiptV1TargetOption0 | ActionReceiptV1TargetOption1
    snapshot: ActionReceiptV1Snapshot
    policy: ActionReceiptV1PolicyOption0 | ActionReceiptV1PolicyOption1
    authorization: ActionReceiptV1Authorization
    execution: ActionReceiptV1Execution
    verification: ActionReceiptV1Verification
    cost: CostV1
    events: list[ActionReceiptV1Events]

class MagicLinkResponse(TypedDict):
    status: Literal["sent"]

class VerifyResponseUser(TypedDict):
    id: str
    display_name: str
    email: str

class VerifyResponseOrg(TypedDict):
    id: str
    name: str

class VerifyResponse(TypedDict):
    user: VerifyResponseUser
    org: VerifyResponseOrg
    csrf_token: str
    expires_at: str

class SessionResponseUser(TypedDict):
    id: str
    display_name: str
    email: str

class SessionResponseOrg(TypedDict):
    id: str
    name: str

class SessionResponse(TypedDict):
    user: SessionResponseUser
    org: SessionResponseOrg
    expires_at: str
    locked: bool

class ListApiKeysResponse(TypedDict):
    data: list[ApiKeyV1]
    next_cursor: str | None

class CreateApiKeyResponseOption0(TypedDict):
    id: str
    prefix: str
    created_at: str
    revoked_at: None
    kind: Literal["agent"]
    agent_name: str
    scopes: list[Literal["actions:write", "actions:read", "receipts:read"]]
    key: str

class CreateApiKeyResponseOption1User(TypedDict):
    id: str
    display_name: str

class CreateApiKeyResponseOption1(TypedDict):
    id: str
    prefix: str
    created_at: str
    revoked_at: None
    kind: Literal["human"]
    user: CreateApiKeyResponseOption1User
    scopes: list[Literal["actions:read", "receipts:read", "approvals:decide", "policies:write", "kill_switch:write"]]
    key: str

CreateApiKeyResponse = CreateApiKeyResponseOption0 | CreateApiKeyResponseOption1

class UsageResponseActions(TypedDict):
    limit: int
    used: int
    remaining: int
    resets_at: str

class UsageResponse(TypedDict):
    plan: str
    day: str
    actions: UsageResponseActions

class PublicationResponse(TypedDict):
    action_id: str
    public: bool
    public_id: str | None
    occurred_at: str

class PublicReceiptV1Snapshot(TypedDict):
    hash: str

class PublicReceiptV1Target(TypedDict):
    host: str

class PublicReceiptV1VerificationChecks(TypedDict):
    check: str
    result: Literal["pass"]
    checked_at: str

class PublicReceiptV1Verification(TypedDict):
    checks: list[PublicReceiptV1VerificationChecks]

class _PublicReceiptV1Required(TypedDict):
    schema: Literal["levyrail.public_receipt.v1"]
    action_id: str
    type: str
    snapshot: PublicReceiptV1Snapshot
    verification: PublicReceiptV1Verification

class PublicReceiptV1(_PublicReceiptV1Required, total=False):
    target: PublicReceiptV1Target

class ActionStatusV1Status(TypedDict):
    authorization: Literal["PENDING", "AUTHORIZED", "DENIED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"]
    execution: Literal["NOT_STARTED", "QUEUED", "DISPATCHING", "SUCCEEDED", "FAILED", "UNKNOWN"]
    verification: Literal["NOT_CHECKED", "VERIFIED", "FAILED", "UNKNOWN"]

class ActionStatusV1(TypedDict):
    action_id: str
    type: str
    execution_mode: Literal["managed", "delegated"]
    workflow_id: str | None
    site_id: str | None
    post_id: str | None
    status: ActionStatusV1Status
    evidence_level: Literal["self_reported", "observed", "verified"] | None
    snapshot_hash: str
    expires_at: str
    closed_at: str | None

class ApiKeyV1Option0(TypedDict):
    id: str
    prefix: str
    created_at: str
    revoked_at: str | None
    kind: Literal["agent"]
    agent_name: str
    scopes: list[Literal["actions:write", "actions:read", "receipts:read"]]

class ApiKeyV1Option1User(TypedDict):
    id: str
    display_name: str

class ApiKeyV1Option1(TypedDict):
    id: str
    prefix: str
    created_at: str
    revoked_at: str | None
    kind: Literal["human"]
    user: ApiKeyV1Option1User
    scopes: list[Literal["actions:read", "receipts:read", "approvals:decide", "policies:write", "kill_switch:write"]]

ApiKeyV1 = ApiKeyV1Option0 | ApiKeyV1Option1

class MoneyAmountV1Option0Exact(TypedDict):
    num: str
    den: str

class _MoneyAmountV1Option0Required(TypedDict):
    state: Literal["known"]
    amount_micros: str
    basis: str

class MoneyAmountV1Option0(_MoneyAmountV1Option0Required, total=False):
    level: str
    exact: MoneyAmountV1Option0Exact

class _MoneyAmountV1Option1Required(TypedDict):
    state: Literal["pending"]

class MoneyAmountV1Option1(_MoneyAmountV1Option1Required, total=False):
    reserved_micros: str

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

class CostLineV1(_CostLineV1Required, total=False):
    estimated: MoneyAmountV1
    reserved: MoneyAmountV1
    metered: MoneyAmountV1
    reconciled: MoneyAmountV1
    duplicates: list[CostLineV1Duplicates]

class CostTotalV1Option0Exact(TypedDict):
    num: str
    den: str

class _CostTotalV1Option0Required(TypedDict):
    state: Literal["known"]
    amount_micros: str

class CostTotalV1Option0(_CostTotalV1Option0Required, total=False):
    exact: CostTotalV1Option0Exact

class CostTotalV1Option1Exact(TypedDict):
    num: str
    den: str

class _CostTotalV1Option1Required(TypedDict):
    state: Literal["pending"]
    known_micros: str

class CostTotalV1Option1(_CostTotalV1Option1Required, total=False):
    exact: CostTotalV1Option1Exact

CostTotalV1 = CostTotalV1Option0 | CostTotalV1Option1

class CostV1(TypedDict):
    currency: str
    lines: list[CostLineV1]
    total: CostTotalV1

class _PolicyDocumentReadRulesWhenEstimatedCostRequired(TypedDict):
    currency: str

class PolicyDocumentReadRulesWhenEstimatedCost(_PolicyDocumentReadRulesWhenEstimatedCostRequired, total=False):
    lte_micros: str
    gte_micros: str

class PolicyDocumentReadRulesWhenTarget(TypedDict, total=False):
    hosts: list[str]
    url_prefixes: list[str]

_PolicyDocumentReadRulesWhenTimeUtcRequired = TypedDict(
    "_PolicyDocumentReadRulesWhenTimeUtcRequired",
    {
        "days": list[Literal["mon", "tue", "wed", "thu", "fri", "sat", "sun"]],
        "from": str,
        "to": str,
    },
)

class PolicyDocumentReadRulesWhenTimeUtc(_PolicyDocumentReadRulesWhenTimeUtcRequired):
    pass


class PolicyDocumentReadRulesWhen(TypedDict, total=False):
    action_type: list[str]
    estimated_cost: PolicyDocumentReadRulesWhenEstimatedCost
    target: PolicyDocumentReadRulesWhenTarget
    time_utc: PolicyDocumentReadRulesWhenTimeUtc

class _PolicyDocumentReadRulesRequired(TypedDict):
    id: str
    effect: Literal["ALLOW", "DENY", "REQUIRE_APPROVAL"]

class PolicyDocumentReadRules(_PolicyDocumentReadRulesRequired, total=False):
    when: PolicyDocumentReadRulesWhen

class PolicyDocumentRead(TypedDict):
    schema: Literal["levyrail.policy.v1"]
    default: Literal["REQUIRE_APPROVAL", "DENY"]
    rules: list[PolicyDocumentReadRules]

JsonValue = Any
