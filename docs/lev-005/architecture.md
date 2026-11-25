# Levyrail portfolio architecture

The diagrams show the specified LEV-005 release topology. The dashboard, verifier, model gateway, public receipt, and complete API and worker wiring are planned at the draft baseline. Paths marked planned identify their specified workspace locations. The agent is external and uses the contract in `packages/contracts`. WordPress is external in the live demo; `infra/` runs local WordPress instances.

## Components

```mermaid
flowchart LR
    Agent["External agent · packages/contracts (API contract)"]
    API["Action API · apps/api"]
    DB["PostgreSQL · packages/db"]
    Worker["Dispatch and reconciliation · apps/worker (planned)"]
    Verifier["Verifier jobs · apps/worker (planned)"]
    WP["WordPress · infra/ (local)"]
    Dashboard["Dashboard · apps/web (planned)"]
    Model["Model gateway · packages/model-gateway (planned)"]

    Agent -->|Scoped workflow and proposal| API
    Dashboard -->|Generated OpenAPI client: review and receipts| API
    API -->|Tenant-scoped actions, snapshots, decisions and jobs| DB
    API -->|Generation after server budget reservation| Model
    Model -->|Operation, provider usage and cost| DB
    DB -->|Dispatch and reconcile claims| Worker
    Worker -->|"packages/cms-wordpress: publish once or reconcile by reading"| WP
    Worker -->|Attempt, outcome and next job| DB
    DB -->|Verification claim and expected snapshot| Verifier
    Verifier -->|"packages/cms-wordpress REST read and anonymous permalink GET"| WP
    Verifier -->|Independent evidence and verification status| DB
```

## Successful publication and a lost-response branch

```mermaid
sequenceDiagram
    participant A as Agent · packages/contracts (API contract)
    participant P as API · apps/api
    participant M as Model gateway · packages/model-gateway (planned)
    participant D as Postgres · packages/db
    participant H as Dashboard · apps/web (planned)
    participant W as Worker · apps/worker (planned)
    participant S as WordPress · infra/ (local)
    participant V as Verifier · apps/worker (planned)

    A->>P: Open workflow with scoped key and idempotency key
    P->>D: Assign a draft and reserve model budget
    P->>M: Generate content
    M->>D: Record provider request, usage and metered cost when available
    A->>P: Propose title and body for the assigned post
    P->>S: Read original draft through packages/cms-wordpress
    P->>D: Store draft version and digest plus the proposed snapshot
    H->>P: Approver reviews and approves the exact snapshot hash
    P->>D: Commit decision, authorization event and dispatch job together
    W->>D: Claim dispatch with a lease and token
    W->>S: Read draft again outside a DB transaction
    W->>D: T1 rechecks claim, authorization, snapshot, target and draft
    D-->>W: Commit DISPATCHING and attempt
    W->>S: Send one publish request through packages/cms-wordpress
    alt Clear success
        S-->>W: Updated post response
        W->>D: T2 records SUCCEEDED and queues verify
    else WordPress writes and the response times out
        Note over W,S: No second publish request
        W->>D: T2 records UNKNOWN and queues reconcile
        W->>S: Reconcile by reading the same post ID
        S-->>W: Published post with matching content
        W->>D: Record reconciled SUCCEEDED and queue verify
    end
    V->>S: Fresh REST read and anonymous permalink check
    V->>D: Store both checks and record VERIFIED if both pass
    H->>P: Request the scoped receipt
    P->>D: Read decision, attempt, evidence and workflow cost
    P-->>H: Receipt with independent statuses and cost lines
```

The worker commits its attempt before making the write and records the response in a separate transaction. If its claim expires after the attempt, recovery opens reconciliation. A read that still shows the untouched draft leaves execution `UNKNOWN` because the first write may still land. A qualified verifier result requires its own fresh reads, even after reconciliation finds a matching publication. [Worker and verifier spec](../lev-003/spec.md) · [ADR-001a](../adr/ADR-001a-lease-expiry-and-evidence.md) · [ADR-001c](../adr/ADR-001c-unknown-exits-and-dev-mode.md)

[Blueprint](../LEVYRAIL_FINAL_VI.md) · [ADR-001](../adr/ADR-001-action-control-on-existing-repo.md) · [ADR-002](../adr/ADR-002-dashboard-stack.md) · [Action API and receipts](../lev-002/api-spec.md) · [Dashboard screens](dashboard-screens.md)
