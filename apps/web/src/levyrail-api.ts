/**
 * Typed operations of the dashboard (ADR-002). Paths, request bodies and answers come from
 * `generated/openapi.ts`, which `pnpm generate` writes from `apps/api/openapi.json`; a path or a
 * field that leaves the OpenAPI document stops this file compiling. Operations that the OpenAPI
 * document does not carry yet live in `planned.ts`.
 */
import type { ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";
import type { CostValues, Exact, ReceiptAmount } from "./planned.js";

type Schemas = components["schemas"];
/**
 * The status and the receipt as the screens read them. The API is moving from the managed
 * demo's shapes to `ActionStatusV1` / `ActionReceiptV1` (issue #351, api-spec §4.9): a delegated
 * action has no workflow, site or post, and its target is `generic`. These types accept both, so
 * the screens are ready before the OpenAPI document flips; on the flip the aliases become the
 * generated V1 schemas.
 */
export type ActionStatus = Omit<
  Schemas["ActionStatusResponse"],
  "workflow_id" | "site_id" | "post_id"
> & {
  workflow_id: string | null;
  site_id: string | null;
  post_id: string | null;
};
export type ReceiptTarget =
  | { kind?: "cms_post"; site_id: string; post_id: string; draft_version: string }
  | { kind: "generic"; host?: string; url?: string };
/**
 * One check of the verification axis. `check` is an open set. `evidence` is what the check
 * stored; a result without it is not evidence (hard rule 6, see `evidenced`).
 */
export interface VerificationResult {
  result_id: string;
  check: string;
  result: string;
  checked_at: string;
  /** `null` only on the receipt of an erased action (ADR-010 §2.5); see `evidenced`. */
  evidence: Readonly<Record<string, unknown>> | null;
}
export interface ReceiptCost {
  currency: string;
  /** `kind` and each amount's `basis` are open sets (api-spec §1.9). */
  lines: (CostValues & {
    kind: string;
    operation_id: string | null;
    cost_status: string;
    amount: ReceiptAmount;
  })[];
  total:
    | { state: "known"; amount_micros: string; exact?: Exact }
    | { state: "pending"; known_micros: string };
}
/** The decision on a receipt; V1 may have no display name for the approver (api-spec §4.9). */
export interface ReceiptApproval {
  decision: "approve" | "reject";
  snapshot_hash: string;
  approver: { user_id: string; display_name: string | null };
  decided_at: string;
}
export type ActionReceipt = Omit<
  Schemas["ActionReceipt"],
  "workflow_id" | "target" | "verification" | "cost" | "authorization" | "snapshot"
> & {
  /** `erased_at` is a time when the content was erased at the customer's request (ADR-010 §2.5). */
  snapshot: Schemas["ActionReceipt"]["snapshot"] & { erased_at?: string | null };
  workflow_id: string | null;
  authorization: Omit<Schemas["ActionReceipt"]["authorization"], "approval"> & {
    approval: ReceiptApproval | null;
  };
  target: ReceiptTarget;
  verification: { status: string; results: VerificationResult[] };
  cost: ReceiptCost;
};

/**
 * The two delegated parts of the real answer's execution (`ActionReceiptV1`, ADR-007 §2.3, §2.4).
 * The demo shape above has neither, and the fake does not send them, so both stay optional here.
 */
export type DelegatedExecution = Partial<
  Pick<Schemas["ActionReceiptV1"]["execution"], "token" | "report">
>;

/**
 * Whether this page knows how to show the target. The answer is not validated against a schema,
 * so a kind added later must not read as a site and a post, and must not be approved unseen.
 */
export function targetKnown(target: ReceiptTarget): boolean {
  // The answer is not validated against a schema, so a null or a scalar can arrive.
  const raw: unknown = target;
  if (typeof raw !== "object" || raw === null) return false;
  const t: Record<string, unknown> = { ...raw };
  const text = (v: unknown) => typeof v === "string";
  const optional = (v: unknown) => v === undefined || v === null || text(v);
  if (t["kind"] === "generic") return optional(t["host"]) && optional(t["url"]);
  // A site and a post, as the page prints them: with a field missing it is not a site and a post.
  return (
    (t["kind"] === undefined || t["kind"] === "cms_post") &&
    text(t["site_id"]) &&
    text(t["post_id"]) &&
    text(t["draft_version"])
  );
}

function kindOf(target: unknown): unknown {
  return typeof target === "object" && target !== null && "kind" in target
    ? target.kind
    : undefined;
}

/** What a target is, as label and text; a URL is text here, never a link. */
export function describeTarget(target: ReceiptTarget): readonly (readonly [string, string])[] {
  if (!targetKnown(target))
    return [["Target", `unknown target kind ${JSON.stringify(kindOf(target))}: not shown`]];
  if (target.kind === "generic")
    return [
      ["Target", target.host ?? "not reported"],
      ...(target.url === undefined ? [] : ([["URL", target.url]] as const)),
    ];
  return [
    ["Site", target.site_id],
    ["Post", target.post_id],
    ["Draft version", target.draft_version],
  ];
}
export type DecisionRequest = Schemas["DecisionRequest"];
export type DecisionResponse = Schemas["DecisionResponse"];
export type CancelActionResponse = Schemas["CancelActionResponse"];

type Method = "get" | "post";
type PathWith<M extends Method> = {
  [P in keyof paths]: paths[P] extends Record<M, { responses: unknown }> ? P : never;
}[keyof paths];
type Op<P extends keyof paths, M extends Method> = paths[P] extends Record<M, infer O> ? O : never;
type PathParams<O> = O extends { parameters: { path: infer P } } ? P : never;
type Body<O> = O extends { requestBody?: never }
  ? undefined
  : O extends { requestBody?: { content: { "application/json": infer B } } }
    ? B
    : never;
type JsonOf<R> = R extends { content: { "application/json": infer B } } ? B : never;
/** `never` is assignable to anything, so an operation without a JSON 200/201 must not yield it. */
type Ok<T> = [T] extends [never] ? { readonly error: "no 200/201 application/json answer" } : T;
export type Answer<O> = Ok<
  O extends { responses: infer R } ? JsonOf<R[keyof R & (200 | 201)]> : never
>;

/**
 * `/v1/actions/{id}` + `{ id }` → the path, each value percent-encoded as one segment. "." and
 * ".." are refused: percent-encoding leaves them alone and the URL parser would resolve them
 * into another route.
 */
export function fillPath(template: string, params: Readonly<Record<string, string>>): string {
  return template.replace(/\{([^}]+)\}/g, (_, name: string) => {
    const value = params[name];
    if (value === "." || value === "..") throw new Error(`invalid path parameter ${name}`);
    if (value === undefined || value === "") throw new Error(`missing path parameter ${name}`);
    return encodeURIComponent(value);
  });
}

function call<M extends Method, P extends PathWith<M>>(
  client: ApiClient,
  method: M,
  path: P,
  params: PathParams<Op<P, M>>,
  body?: Body<Op<P, M>>,
): Promise<Answer<Op<P, M>>> {
  return client.request(
    method.toUpperCase(),
    fillPath(path, params as Record<string, string>),
    body,
  );
}

export interface LevyrailApi {
  getAction(id: string): Promise<ActionStatus>;
  getActionReceipt(id: string): Promise<ActionReceipt>;
  /** The caller passes the hash of the snapshot the person was shown (hard rule 4). */
  decideApproval(actionId: string, body: DecisionRequest): Promise<DecisionResponse>;
  cancelAction(id: string, reason?: string): Promise<CancelActionResponse>;
}

export function createLevyrailApi(client: ApiClient): LevyrailApi {
  return {
    getAction: (id) => call(client, "get", "/v1/actions/{id}", { id }),
    getActionReceipt: (id) => call(client, "get", "/v1/actions/{id}/receipt", { id }),
    decideApproval: (actionId, body) =>
      call(client, "post", "/v1/approvals/{action_id}/decision", { action_id: actionId }, body),
    cancelAction: (id, reason) =>
      call(
        client,
        "post",
        "/v1/actions/{id}/cancel",
        { id },
        reason === undefined ? undefined : { reason },
      ),
  };
}

type MustHold<T extends true> = T;
/**
 * Compile-time only (no runtime): the V1 shapes of the OpenAPI document (api-spec §4.9) are what
 * the screens accept, so the flip of `getAction` / `getActionReceipt` to V1 needs no screen change.
 */
export type GeneratedV1Fits = [
  MustHold<[Schemas["ActionStatusV1"]] extends [ActionStatus] ? true : false>,
  MustHold<[Schemas["ActionReceiptV1"]] extends [ActionReceipt] ? true : false>,
];
