/**
 * Typed operations of the dashboard (ADR-002). Paths, request bodies and answers come from
 * `generated/openapi.ts`, which `pnpm generate` writes from `apps/api/openapi.json`; a path or a
 * field that leaves the OpenAPI document stops this file compiling. Operations that the OpenAPI
 * document does not carry yet live in `planned.ts`.
 */
import type { ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";

type Schemas = components["schemas"];
export type ActionStatus = Schemas["ActionStatusResponse"];
export type ActionReceipt = Schemas["ActionReceipt"];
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
