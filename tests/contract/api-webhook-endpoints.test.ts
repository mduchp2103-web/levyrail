// ADR-028 §2.1, §2.2, §2.6 (spec §4.19): the dashboard routes of outbound webhooks, `implemented`
// (served by C2's routes). Session only and CSRF on every call but the deliveries list; an endpoint
// never changes except `active`; the secret is in the create answer only; the delivery list holds
// no body, URL or secret and shows the resolver's refusals as one code.
import {
  CreateWebhookEndpointRequest,
  CreatedWebhookEndpoint,
  ListWebhookDeliveriesQuery,
  ResendWebhookDeliveryRequest,
  SetWebhookEndpointStateRequest,
  WEBHOOK_DELIVERY_ERRORS,
  WEBHOOK_EVENT_TYPES,
  WebhookDelivery,
  WebhookDeliveryList,
  WebhookEndpoint,
  WebhookEndpointList,
  WebhookEventId,
} from "../../packages/contracts/src/api/webhook-endpoints.js";
import { PROBLEMS } from "../../packages/contracts/src/problem.js";
import { describe, expect, it } from "vitest";
import { loadDoc, loadSpec, specTable } from "./doc.js";

type Obj = Record<string, unknown>;
type Op = Obj & { responses: Record<string, Obj>; parameters?: Obj[] };
const paths = () => loadDoc().paths as Record<string, Record<string, Op> | undefined>;
const op = (path: string, method: string) => paths()[path]?.[method];
const text = (v: unknown) => JSON.stringify(v);

const ID = "01900000-0000-7000-8000-0000000000e1";
const ORG = "01900000-0000-7000-8000-0000000000b1";
const endpoint = {
  id: ID,
  url: "https://hooks.example.com/levyrail?token=abc",
  event_types: ["action.execution"],
  active: true,
  disabled_reason: null,
  created_at: "2026-12-16T14:00:10.000Z",
};
const delivery = {
  event_id: `execution:${ID}`,
  type: "action.execution",
  endpoint_id: ID,
  state: "retry",
  attempt: 1,
  last_status: 429,
  error: "http",
  occurred_at: "2026-12-16T14:00:10.000Z",
  next_attempt_at: "2026-12-16T14:00:40.000Z",
};

describe("the requests (ADR-028 §2.2, AC-B3 at the contract)", () => {
  const ok = (event_types: unknown) =>
    CreateWebhookEndpointRequest.safeParse({ url: "https://hooks.example.com/h", event_types })
      .success;

  it("takes one or more of the six types, each once", () => {
    expect(WEBHOOK_EVENT_TYPES).toHaveLength(6);
    expect(ok(["action.execution"])).toBe(true);
    expect(ok([...WEBHOOK_EVENT_TYPES])).toBe(true);
  });

  it("refuses `*`, webhook.ping, an unknown type, a repeat and an empty list", () => {
    expect(ok(["*"])).toBe(false);
    expect(ok(["webhook.ping"])).toBe(false);
    expect(ok(["action.created"])).toBe(false);
    expect(ok(["action.execution", "action.execution"])).toBe(false);
    expect(ok([])).toBe(false);
  });

  it("bounds the URL at 2048 characters and refuses any other key, an org above all", () => {
    const base = { event_types: ["action.execution"] };
    const at = (n: number) => "https://h.example.com/" + "a".repeat(n - 22);
    expect(CreateWebhookEndpointRequest.safeParse({ ...base, url: at(2048) }).success).toBe(true);
    expect(CreateWebhookEndpointRequest.safeParse({ ...base, url: at(2049) }).success).toBe(false);
    expect(CreateWebhookEndpointRequest.safeParse({ ...base, url: "" }).success).toBe(false);
    for (const extra of [{ org_id: ORG }, { secret: "whsec_x" }, { active: true }])
      expect(
        CreateWebhookEndpointRequest.safeParse({ ...base, url: at(40), ...extra }).success,
        text(extra),
      ).toBe(false);
  });

  it("switches with `active` only, and resends with `endpoint_id` only", () => {
    expect(SetWebhookEndpointStateRequest.safeParse({ active: false }).success).toBe(true);
    expect(SetWebhookEndpointStateRequest.safeParse({ active: "false" }).success).toBe(false);
    expect(
      SetWebhookEndpointStateRequest.safeParse({ active: true, url: "https://x.example.com" })
        .success,
    ).toBe(false);
    expect(ResendWebhookDeliveryRequest.safeParse({ endpoint_id: ID }).success).toBe(true);
    expect(ResendWebhookDeliveryRequest.safeParse({ endpoint_id: "x" }).success).toBe(false);
    expect(ResendWebhookDeliveryRequest.safeParse({ endpoint_id: ID, org_id: ORG }).success).toBe(
      false,
    );
  });

  it("filters the deliveries by endpoint and state, paged as §1.9", () => {
    const q = (v: Obj) => ListWebhookDeliveriesQuery.safeParse(v).success;
    expect(q({})).toBe(true);
    expect(q({ endpoint_id: ID, state: "unknown", limit: "100", cursor: "abc_-1" })).toBe(true);
    expect(q({ state: "claimed" })).toBe(true);
    expect(q({ state: "lost" })).toBe(false);
    expect(q({ limit: "0" })).toBe(false);
    expect(q({ limit: "101" })).toBe(false);
    expect(q({ org_id: ORG })).toBe(false);
  });
});

describe("the answers", () => {
  it("an endpoint has no secret, and one that is on has no disabled_reason", () => {
    expect(WebhookEndpoint.safeParse(endpoint).success).toBe(true);
    expect(WebhookEndpoint.safeParse({ ...endpoint, secret: "whsec_x" }).success).toBe(false);
    expect(WebhookEndpoint.safeParse({ ...endpoint, disabled_reason: "person" }).success).toBe(
      false,
    );
    for (const r of ["person", "failing", null])
      expect(
        WebhookEndpoint.safeParse({ ...endpoint, active: false, disabled_reason: r }).success,
        String(r),
      ).toBe(true);
    expect(
      WebhookEndpoint.safeParse({ ...endpoint, active: false, disabled_reason: "erased" }).success,
    ).toBe(false);
  });

  it("the secret is whsec_ and 32 bytes in base64, in the create answer only", () => {
    const secret = "whsec_" + Buffer.alloc(32, 7).toString("base64");
    expect(CreatedWebhookEndpoint.safeParse({ endpoint, secret }).success).toBe(true);
    for (const bad of [
      "whsec_" + Buffer.alloc(31, 7).toString("base64"),
      "whsec_" + Buffer.alloc(33, 7).toString("base64"),
      Buffer.alloc(32, 7).toString("base64"),
      // 32 bytes leave the last character's low 4 bits zero: `B` is not canonical base64
      "whsec_" + Buffer.alloc(32, 7).toString("base64").slice(0, 42) + "B=",
    ])
      expect(CreatedWebhookEndpoint.safeParse({ endpoint, secret: bad }).success, bad).toBe(false);
    const doc = loadDoc().components.schemas as Record<string, unknown>;
    for (const name of [
      "WebhookEndpoint",
      "WebhookEndpointList",
      "WebhookDelivery",
      "WebhookDeliveryList",
    ])
      expect(text(doc[name]), name).not.toContain("secret");
  });

  it("a delivery holds no body, URL or secret, and only pending and retry have a next attempt", () => {
    expect(WebhookDelivery.safeParse(delivery).success).toBe(true);
    for (const extra of [{ url: "https://h.example.com" }, { body: "{}" }, { secret: "whsec_x" }])
      expect(WebhookDelivery.safeParse({ ...delivery, ...extra }).success, text(extra)).toBe(false);
    expect(WebhookDelivery.safeParse({ ...delivery, next_attempt_at: null }).success).toBe(false);
    for (const state of ["delivered", "failed", "unknown", "claimed"]) {
      const d = { ...delivery, state };
      expect(WebhookDelivery.safeParse(d).success, state).toBe(false);
      expect(WebhookDelivery.safeParse({ ...d, next_attempt_at: null }).success, state).toBe(true);
    }
  });

  it("takes any three-digit status the receiver sent, and bounds attempt and the list", () => {
    for (const status of [100, 599, 999, null])
      expect(
        WebhookDelivery.safeParse({ ...delivery, last_status: status }).success,
        text(status),
      ).toBe(true);
    for (const status of [99, 1000, 200.5])
      expect(
        WebhookDelivery.safeParse({ ...delivery, last_status: status }).success,
        text(status),
      ).toBe(false);
    expect(WebhookDelivery.safeParse({ ...delivery, attempt: -1 }).success).toBe(false);
    expect(WebhookDelivery.safeParse({ ...delivery, type: "webhook.ping" }).success).toBe(true);
    expect(WebhookDelivery.safeParse({ ...delivery, type: "webhook.other" }).success).toBe(false);
    expect(WebhookDelivery.safeParse({ ...delivery, error: "other" }).success).toBe(true);
    const list = { data: [delivery], next_cursor: null };
    expect(WebhookDeliveryList.safeParse(list).success).toBe(true);
    expect(WebhookDeliveryList.safeParse({ ...list, next_cursor: "a".repeat(512) }).success).toBe(
      true,
    );
    expect(WebhookDeliveryList.safeParse({ ...list, next_cursor: "a".repeat(513) }).success).toBe(
      false,
    );
    expect(WebhookDeliveryList.safeParse({ ...list, extra: 1 }).success).toBe(false);
    expect(WebhookEndpointList.safeParse({ endpoints: [endpoint] }).success).toBe(true);
    expect(WebhookEndpointList.safeParse({ endpoints: [endpoint], extra: 1 }).success).toBe(false);
    expect(WebhookEndpoint.safeParse({ ...endpoint, event_types: ["*"] }).success).toBe(true);
    expect(WebhookEndpoint.safeParse({ ...endpoint, event_types: ["action.other"] }).success).toBe(
      false,
    );
  });

  it("documents the endpoint types, delivery type and error as open sets (§1.9)", () => {
    const doc = loadDoc().components.schemas as Record<
      string,
      { properties: Record<string, unknown> }
    >;
    const open = { type: "string", "x-levyrail-open-set": true };
    expect(doc.WebhookEndpoint?.properties["event_types"]).toEqual({ type: "array", items: open });
    expect(doc.WebhookDelivery?.properties["type"]).toEqual(open);
    expect(doc.WebhookDelivery?.properties["error"]).toEqual({ anyOf: [open, { type: "null" }] });
    const spec = loadSpec();
    expect(spec).toContain("fifteen sets are open");
    expect(spec).toContain("the `type` and `error` of a webhook");
  });

  it("shows a refused host, a refused address and DNS as destination_refused only (§2.6)", () => {
    expect(WEBHOOK_DELIVERY_ERRORS).toContain("destination_refused");
    for (const hidden of ["blocked_host", "blocked_address", "dns"]) {
      expect(WEBHOOK_DELIVERY_ERRORS as readonly string[], hidden).not.toContain(hidden);
      expect(WebhookDelivery.safeParse({ ...delivery, error: hidden }).success, hidden).toBe(false);
    }
    expect(WebhookDelivery.safeParse({ ...delivery, error: "connection reset" }).success).toBe(
      false,
    );
  });

  it("event ids follow §2.2: one prefix per type, no `.` and no space", () => {
    for (const id of [
      `approval:${ID}`,
      `authorization:${ID}`,
      `execution:${ID}`,
      `verification:${ID}`,
      `mismatch:${ID}`,
      `kill_switch:${ID}:${ORG}`,
      `ping:${ID}`,
    ]) {
      expect(WebhookEventId.safeParse(id).success, id).toBe(true);
      expect(id).not.toMatch(/[. ]/);
    }
    for (const id of [
      `kill_switch:${ID}`,
      `execution:${ID}:${ORG}`,
      `action.execution:${ID}`,
      `execution:${ID.toUpperCase()}`,
      ID,
    ])
      expect(WebhookEventId.safeParse(id).success, id).toBe(false);
  });
});

describe("the problem codes", () => {
  it("are 409s that are not retryable", () => {
    for (const code of [
      "too_many_endpoints",
      "delivery_not_resendable",
      "endpoint_inactive",
    ] as const)
      expect(PROBLEMS[code], code).toMatchObject({ status: 409, retryable: false });
  });
});

describe("the operations in the OpenAPI document", () => {
  const ROUTES: readonly (readonly [string, string, string])[] = [
    ["/v1/webhooks/endpoints", "get", "listWebhookEndpoints"],
    ["/v1/webhooks/endpoints", "post", "createWebhookEndpoint"],
    ["/v1/webhooks/endpoints/{id}/state", "post", "setWebhookEndpointState"],
    ["/v1/webhooks/endpoints/{id}/test", "post", "testWebhookEndpoint"],
    ["/v1/webhooks/deliveries", "get", "listWebhookDeliveries"],
    ["/v1/webhooks/deliveries/{event_id}/resend", "post", "resendWebhookDelivery"],
  ];

  it("are implemented dashboard operations of a session", () => {
    for (const [path, method, id] of ROUTES) {
      const o = op(path, method);
      expect(o?.["operationId"], id).toBe(id);
      expect(o?.["x-levyrail-status"], id).toBe("implemented");
      expect(o?.["x-levyrail-audience"], id).toBe("dashboard");
      expect(o?.["security"], id).toEqual([{ sessionCookie: [] }]);
    }
  });

  it("are the only webhook operations: nothing edits or deletes an endpoint (AC-R5)", () => {
    const found = Object.entries(paths())
      .filter(([p]) => p.startsWith("/v1/webhooks"))
      .flatMap(([p, ops]) => Object.keys(ops ?? {}).map((m) => `${m} ${p}`))
      .sort();
    expect(found).toEqual(ROUTES.map(([p, m]) => `${m} ${p}`).sort());
  });

  it("ask for the CSRF token on every call but the deliveries list", () => {
    for (const [path, method, id] of ROUTES) {
      const csrf = (op(path, method)?.parameters ?? []).find((p) => p["name"] === "X-CSRF-Token");
      expect(csrf === undefined, id).toBe(id === "listWebhookDeliveries");
      const forbidden = String(op(path, method)?.responses["403"]?.["description"]);
      expect(forbidden.includes("csrf_failed"), id).toBe(id !== "listWebhookDeliveries");
      for (const c of ["wrong_principal_kind", "session_required", "account_locked"])
        expect(forbidden, `${id} ${c}`).toContain(c);
      expect(forbidden.includes("insufficient_role"), id).toBe(method === "post");
    }
  });

  it("name their 409s, and a limit on test and resend only", () => {
    const r = (path: string, method: string) => op(path, method)?.responses ?? {};
    expect(text(r("/v1/webhooks/endpoints", "post")["409"])).toContain("too_many_endpoints");
    expect(text(r("/v1/webhooks/endpoints/{id}/state", "post")["409"])).toContain(
      "too_many_endpoints",
    );
    expect(text(r("/v1/webhooks/endpoints/{id}/test", "post")["409"])).toContain(
      "endpoint_inactive",
    );
    expect(text(r("/v1/webhooks/deliveries/{event_id}/resend", "post")["409"])).toContain(
      "delivery_not_resendable",
    );
    for (const [path, method, id] of ROUTES) {
      const limited = id === "testWebhookEndpoint" || id === "resendWebhookDelivery";
      expect(text(r(path, method)["429"]).includes("10 a minute per org"), id).toBe(limited);
      expect(r(path, method)["503"] !== undefined, id).toBe(limited);
    }
  });

  it("answer with the contract's components, and the secret only on creation", () => {
    // the exact component, with its closing quote: `WebhookEndpoint` must not pass for the list
    const ref = (path: string, method: string, code: string) =>
      text(op(path, method)?.responses[code]?.["content"]);
    const is = (name: string) => `"#/components/schemas/${name}"`;
    expect(ref("/v1/webhooks/endpoints", "get", "200")).toContain(is("WebhookEndpointList"));
    expect(ref("/v1/webhooks/endpoints", "post", "201")).toContain(is("CreatedWebhookEndpoint"));
    expect(ref("/v1/webhooks/endpoints/{id}/state", "post", "200")).toContain(
      is("WebhookEndpoint"),
    );
    expect(ref("/v1/webhooks/endpoints/{id}/test", "post", "202")).toContain(is("WebhookDelivery"));
    expect(ref("/v1/webhooks/deliveries", "get", "200")).toContain(is("WebhookDeliveryList"));
    expect(ref("/v1/webhooks/deliveries/{event_id}/resend", "post", "202")).toContain(
      is("WebhookDelivery"),
    );
    const create = op("/v1/webhooks/endpoints", "post");
    expect(text(create?.parameters)).not.toContain("Idempotency-Key");
  });
});

describe("the spec (§4.19, §6.1 and the index)", () => {
  const spec = loadSpec();
  const section = spec.slice(spec.indexOf("### 4.19 "), spec.indexOf("## 5. Still open"));
  const t = section.replace(/\s+/g, " ");

  it("lists the six routes as implemented session routes", () => {
    const rows = specTable(spec, "## 2. Endpoint index").map((r) => r.slice(0, 4).join(" | "));
    for (const row of [
      "`GET /v1/webhooks/endpoints` | session | CSRF | `implemented`",
      "`POST /v1/webhooks/endpoints` | session | CSRF | `implemented`",
      "`POST /v1/webhooks/endpoints/{id}/state` | session | CSRF | `implemented`",
      "`POST /v1/webhooks/endpoints/{id}/test` | session | CSRF | `implemented`",
      "`GET /v1/webhooks/deliveries` | session | – | `implemented`",
      "`POST /v1/webhooks/deliveries/{event_id}/resend` | session | CSRF | `implemented`",
    ])
      expect(rows, row).toContain(row);
  });

  it("names the endpoint list among the reads that ask for the CSRF token (§6.1, AC-R6)", () => {
    const s61 = spec.slice(spec.indexOf("### 6.1 "), spec.indexOf("### 6.2 ")).replace(/\s+/g, " ");
    expect(s61).toContain("`GET /v1/members` and `GET /v1/webhooks/endpoints` too");
    expect(s61).toContain("| `/v1/webhooks/**` (§4.19) | session only |");
  });

  it("states the rules of ADR-028 that a client relies on", () => {
    for (const s of [
      "never evidence and never a receipt",
      "the role **`admin` or above**",
      "**An endpoint never changes except `active`.**",
      "**At most 5 active endpoints and 50 rows** per org",
      "`https://127.1/` and `https://0x7f.1/` parse to one",
      '`400 validation_failed` with `errors: [{ path: "$.url", message }]`',
      "**the URL is a secret**",
      "`*`, `webhook.ping`, an unknown type, a repeat and an empty list are `400 validation_failed`",
      "in the `201` answer only, this once",
      "There is no `Idempotency-Key`",
      "queues exactly one `webhook.ping` delivery for that endpoint",
      "`destination_refused` (a refused host or address, or DNS, shown as one",
      "**`unknown` is never sent again by Levyrail on its own** (hard rule 5)",
      "**`resend`** is the only way it is sent again",
      "10 requests a minute per org",
      "`User-Agent: Levyrail-Webhooks/1`",
      "more than 5 minutes from its clock",
      "`kill_switch:<switch id>:<org id>`",
      "at most 4 KiB, with these fields and no others",
      "No body holds a payload, content, title, target host or URL, cost",
      "`409 too_many_endpoints`",
      "`409 delivery_not_resendable`",
      "`409 endpoint_inactive`",
    ])
      expect(t, s).toContain(s);
  });
});
