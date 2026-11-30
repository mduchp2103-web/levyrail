// OpenAPI paths of the action routes (docs/lev-002/api-spec.md §2, §5).
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (name: string) => ({ "application/json": { schema: ref(name) } });
const problems = (description: string) => ({
  description,
  content: { "application/problem+json": { schema: ref("Problem") } },
});
const idempotencyKey = {
  name: "Idempotency-Key",
  in: "header",
  required: true,
  description:
    "RFC 9651 string. Same key and same input → 200 with the original body; other input → 409 idempotency_key_mismatch.",
  schema: { type: "string" },
};
const pathId = (name: string) => ({
  name,
  in: "path",
  required: true,
  schema: { type: "string", format: "uuid" },
});
const common = {
  "400": problems("validation_failed or idempotency_key_missing"),
  "401": problems("unauthorized"),
  "403": problems("forbidden_scope or wrong_principal_kind"),
  "404": problems("not_found (generic body: other tenant, other agent, agency key or no such id)"),
};

export const actionPaths = {
  "/v1/actions/{id}": {
    get: {
      operationId: "getAction",
      "x-levyrail-status": "implemented",
      summary: "Current state of an action (agent key: own actions; human key: the org's)",
      security: [{ apiKey: ["actions:read"] }],
      parameters: [pathId("id")],
      responses: {
        "200": { description: "State", content: json("ActionStatusResponse") },
        "401": common["401"],
        "403": common["403"],
        "404": common["404"],
      },
    },
  },
  "/v1/actions/{id}/receipt": {
    get: {
      operationId: "getActionReceipt",
      "x-levyrail-status": "implemented",
      summary: "Receipt: four separate axes, events, approver; money as micro-unit strings",
      security: [{ apiKey: ["receipts:read"] }],
      parameters: [pathId("id")],
      responses: {
        "200": { description: "Receipt", content: json("ActionReceipt") },
        "401": common["401"],
        "403": common["403"],
        "404": common["404"],
      },
    },
  },
  "/v1/workflows": {
    post: {
      operationId: "openWorkflow",
      "x-levyrail-status": "internal",
      summary: "Open a workflow and take one free draft of the site (agent key)",
      security: [{ apiKey: ["workflows:write"] }],
      parameters: [idempotencyKey],
      requestBody: { required: true, content: json("OpenWorkflowRequest") },
      responses: {
        "201": { description: "Created", content: json("OpenWorkflowResponse") },
        "200": { description: "Replay", content: json("OpenWorkflowResponse") },
        ...common,
        "409": problems("idempotency_key_mismatch or no_draft_available"),
      },
    },
  },
  "/v1/actions": {
    post: {
      operationId: "proposeAction",
      "x-levyrail-status": "planned",
      summary:
        "Propose an action (agent key). Delegated, generic: the public contract, planned (spec §4.1). The managed cms.publish_post body is the internal demo and runs today.",
      security: [{ apiKey: ["actions:write"] }],
      parameters: [idempotencyKey],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: { oneOf: [ref("ProposeGenericActionRequest"), ref("ProposeActionRequest")] },
          },
        },
      },
      responses: {
        "201": {
          description: "Created",
          content: {
            "application/json": {
              schema: {
                oneOf: [ref("ProposeGenericActionResponse"), ref("ProposeActionResponse")],
              },
            },
          },
        },
        "200": {
          description: "Replay",
          content: {
            "application/json": {
              schema: {
                oneOf: [ref("ProposeGenericActionResponse"), ref("ProposeActionResponse")],
              },
            },
          },
        },
        ...common,
        "409": problems(
          "idempotency_key_mismatch, draft_not_editable, action_already_open, budget_exceeded or budget_blocked",
        ),
        "422": problems(
          "invalid_expiry, unknown_action_type, invalid_payload or budget_unavailable",
        ),
        "429": problems("rate_limited or quota_exceeded"),
        "502": problems("cms_unavailable"),
      },
    },
  },
  "/v1/actions/{id}/cancel": {
    post: {
      operationId: "cancelAction",
      "x-levyrail-status": "implemented",
      summary: "Cancel before the dispatch claim (agent key: own actions; human key)",
      security: [{ apiKey: ["actions:write"] }, { apiKey: ["approvals:decide"] }],
      parameters: [pathId("id")],
      requestBody: { required: false, content: json("CancelActionRequest") },
      responses: {
        "200": {
          description: "Cancelled, or already cancelled",
          content: json("CancelActionResponse"),
        },
        ...common,
        "409": problems("too_late"),
      },
    },
  },
  "/v1/approvals/{action_id}/decision": {
    post: {
      operationId: "decideApproval",
      "x-levyrail-status": "implemented",
      summary: "Approve or reject the snapshot the approver was shown (human key)",
      security: [{ apiKey: ["approvals:decide"] }],
      parameters: [pathId("action_id")],
      requestBody: { required: true, content: json("DecisionRequest") },
      responses: {
        "201": { description: "Decision recorded", content: json("DecisionResponse") },
        "200": { description: "Same decision already recorded", content: json("DecisionResponse") },
        ...common,
        "409": problems("snapshot_mismatch, not_pending or action_expired"),
      },
    },
  },
} as const;
