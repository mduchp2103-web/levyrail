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

class ActionReceiptAuthorizationApprovalApprover(TypedDict):
    user_id: str
    display_name: str

class ActionReceiptAuthorizationApproval(TypedDict):
    decision: Literal["approve", "reject"]
    snapshot_hash: str
    approver: ActionReceiptAuthorizationApprovalApprover
    decided_at: str

class ActionReceiptAuthorization(TypedDict):
    status: str
    expires_at: str
    approval: ActionReceiptAuthorizationApproval | None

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

class ActionReceiptVerificationResultsEvidenceChecks(TypedDict):
    post_id: bool
    published: bool
    content: bool

class ActionReceiptVerificationResultsEvidence(TypedDict):
    fetched_at: str
    post_id: str | None
    status: str | None
    modified_gmt: str | None
    content_hash: str | None
    expected_content_hash: str | None
    checks: ActionReceiptVerificationResultsEvidenceChecks | None
    link: str | None
    error: Literal["read_failed", "incomplete_readback", "unrecognised"] | None

class ActionReceiptVerificationResults(TypedDict):
    result_id: str
    check: Literal["rest_readback"]
    result: Literal["pass", "fail", "unknown"]
    checked_at: str
    evidence: ActionReceiptVerificationResultsEvidence

class ActionReceiptVerificationResultsEvidenceRedirects(TypedDict):
    status: int
    location: str | None

class ActionReceiptVerificationResultsEvidenceMarkers(TypedDict):
    postid_class: bool | Literal["other"]
    title: bool

class ActionReceiptVerification(TypedDict):
    status: str
    results: list[ActionReceiptVerificationResults]

class _ActionReceiptCostLinesAmountRequired(TypedDict):
    state: Literal["known"]
    amount_micros: str
    basis: Literal["provider_usage", "provider_billing"]

class ActionReceiptCostLinesAmount(_ActionReceiptCostLinesAmountRequired, total=False):
    level: str

class ActionReceiptCostLines(TypedDict):
    kind: Literal["publish", "generation"]
    operation_id: str | None
    cost_status: Literal["NOT_APPLICABLE", "RESERVED", "PENDING", "METERED", "RECONCILED", "RELEASED"]
    amount: ActionReceiptCostLinesAmount

class ActionReceiptCostTotal(TypedDict):
    state: Literal["known"]
    amount_micros: str

class ActionReceiptCost(TypedDict):
    currency: str
    lines: list[ActionReceiptCostLines]
    total: ActionReceiptCostTotal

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

class ReportResultRequestCost(TypedDict):
    state: Literal["unknown"]

class _ReportResultRequestCostItemsRequired(TypedDict):
    provider_id: str
    provider_request_id: str
    amount_micros: str

class ReportResultRequestCostItems(_ReportResultRequestCostItemsRequired, total=False):
    usage: dict[str, str | int | bool]

class _ReportResultRequestRequired(TypedDict):
    execution_token: str
    outcome: Literal["succeeded", "failed", "unknown"]
    cost: ReportResultRequestCost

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

class CreateApiKeyRequest(TypedDict):
    kind: Literal["agent"]
    agent_name: str

CreateApiKeyRequest = CreateApiKeyRequest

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

class ReportResultResponseCost(TypedDict):
    state: Literal["unknown"]

class ReportResultResponseCostItems(TypedDict):
    provider_id: str
    provider_request_id: str
    amount_micros: str
    status: Literal["recorded", "duplicate"]

class ReportResultResponse(TypedDict):
    action_id: str
    execution_status: Literal["NOT_STARTED", "QUEUED", "DISPATCHING", "SUCCEEDED", "FAILED", "UNKNOWN"]
    evidence_level: Literal["self_reported", "observed", "verified"] | None
    late: bool
    cost: ReportResultResponseCost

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

class PolicyVersion(TypedDict):
    version: None

PolicyVersion = PolicyVersion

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

class ActionReceiptV1Target(TypedDict):
    kind: Literal["cms_post"]
    site_id: str
    post_id: str
    draft_version: str

class ActionReceiptV1Snapshot(TypedDict):
    schema: str
    hash: str
    content: JsonValue

class ActionReceiptV1Policy(TypedDict):
    version: None
    decision: Literal["REQUIRE_APPROVAL"]
    matched_rules: list[Any]
    document_hash: None
    reason: Literal["no_policy"]

class ActionReceiptV1AuthorizationApprovalApprover(TypedDict):
    user_id: str
    display_name: str

class ActionReceiptV1AuthorizationApproval(TypedDict):
    decision: Literal["approve", "reject"]
    snapshot_hash: str
    approver: ActionReceiptV1AuthorizationApprovalApprover
    decided_at: str

class ActionReceiptV1Authorization(TypedDict):
    status: Literal["PENDING", "AUTHORIZED", "DENIED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"]
    expires_at: str
    approval: ActionReceiptV1AuthorizationApproval | None

class ActionReceiptV1ExecutionAttempts(TypedDict):
    attempt_no: int
    started_at: str
    outcome: Literal["succeeded", "failed", "unknown"] | None

class ActionReceiptV1ExecutionReport(TypedDict):
    outcome: Literal["succeeded", "failed", "unknown"]
    late: bool
    external_action_id: str | None
    reported_at: str

class ActionReceiptV1ExecutionToken(TypedDict):
    issued_at: str
    expires_at: str
    state: Literal["live", "redeemed", "expired", "revoked"]

class ActionReceiptV1Execution(TypedDict):
    status: Literal["NOT_STARTED", "QUEUED", "DISPATCHING", "SUCCEEDED", "FAILED", "UNKNOWN"]
    closed_at: str | None
    reconciliation_pending: bool
    manual_check_required: bool
    attempts: list[ActionReceiptV1ExecutionAttempts]
    report: ActionReceiptV1ExecutionReport | None
    token: ActionReceiptV1ExecutionToken | None

class ActionReceiptV1VerificationResultsEvidenceChecks(TypedDict):
    post_id: bool
    published: bool
    content: bool

class ActionReceiptV1VerificationResultsEvidence(TypedDict):
    fetched_at: str
    post_id: str | None
    status: str | None
    modified_gmt: str | None
    content_hash: str | None
    expected_content_hash: str | None
    checks: ActionReceiptV1VerificationResultsEvidenceChecks | None
    link: str | None
    error: Literal["read_failed", "incomplete_readback", "unrecognised"] | None

class ActionReceiptV1VerificationResults(TypedDict):
    result_id: str
    check: str
    result: Literal["pass", "fail", "unknown"]
    checked_at: str
    evidence: ActionReceiptV1VerificationResultsEvidence

class ActionReceiptV1VerificationResultsEvidenceRedirects(TypedDict):
    status: int
    location: str | None

class ActionReceiptV1VerificationResultsEvidenceMarkers(TypedDict):
    postid_class: bool | Literal["other"]
    title: bool

class ActionReceiptV1VerificationResultsEvidenceExpected(TypedDict):
    status: int
    body_contains: bool
    body_sha256: bool

class ActionReceiptV1Verification(TypedDict):
    status: Literal["NOT_CHECKED", "VERIFIED", "FAILED", "UNKNOWN"]
    planned_checks: list[str]
    results: list[ActionReceiptV1VerificationResults]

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
    target: ActionReceiptV1Target
    snapshot: ActionReceiptV1Snapshot
    policy: ActionReceiptV1Policy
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

class CreateApiKeyResponse(TypedDict):
    id: str
    prefix: str
    created_at: str
    revoked_at: None
    kind: Literal["agent"]
    agent_name: str
    scopes: list[Literal["actions:write", "actions:read", "receipts:read"]]
    key: str

class CreateApiKeyResponseUser(TypedDict):
    id: str
    display_name: str

CreateApiKeyResponse = CreateApiKeyResponse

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

class ApiKeyV1(TypedDict):
    id: str
    prefix: str
    created_at: str
    revoked_at: str | None
    kind: Literal["agent"]
    agent_name: str
    scopes: list[Literal["actions:write", "actions:read", "receipts:read"]]

class ApiKeyV1User(TypedDict):
    id: str
    display_name: str

ApiKeyV1 = ApiKeyV1

class MoneyAmountV1Exact(TypedDict):
    num: str
    den: str

class _MoneyAmountV1Required(TypedDict):
    state: Literal["known"]
    amount_micros: str
    basis: str

class MoneyAmountV1(_MoneyAmountV1Required, total=False):
    level: str
    exact: MoneyAmountV1Exact

MoneyAmountV1 = MoneyAmountV1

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

class CostTotalV1Exact(TypedDict):
    num: str
    den: str

class _CostTotalV1Required(TypedDict):
    state: Literal["known"]
    amount_micros: str

class CostTotalV1(_CostTotalV1Required, total=False):
    exact: CostTotalV1Exact

CostTotalV1 = CostTotalV1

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
