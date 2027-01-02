/**
 * The public v1 API as typed calls (docs/api-spec-v1.md). Each method is one row of the route
 * table below: the method and path, whether the route takes an `Idempotency-Key` (§1.6: only a
 * create does, so only a create is ever sent again, §1.8), and the types come from the OpenAPI
 * document by operation id (`pnpm --filter @levyrail/sdk generate`), so a route that changes there
 * stops compiling here (the test walks openapi.json for the paths and methods). The public
 * projection is here, except what the dashboard uses (spec §6) and `GET /public/receipts/{public_id}`,
 * which takes no credential and so no client: `getPublicReceipt` (./public.ts).
 */
import type { components, operations } from "./generated/openapi.js";
import { LevyrailError } from "./errors.js";
import { createSender, type SenderOptions } from "./send.js";
import type { CallOptions } from "./transport.js";

type Op = keyof operations;
type Json<T> = T extends { content: { "application/json": infer J } } ? J : never;
type Success = 200 | 201 | 202;
/** The body of the success answer of an operation (a 200 and a 201 have the same one). */
type Reply<K extends Op> = {
  [S in keyof operations[K]["responses"] & Success]: Json<operations[K]["responses"][S]>;
}[keyof operations[K]["responses"] & Success];
type Body<K extends Op> = operations[K] extends { requestBody?: infer R }
  ? Json<NonNullable<R>>
  : never;
type Query<K extends Op> = operations[K]["parameters"]["query"] & object;

export type ClientOptions = SenderOptions;
export type { CallOptions };
/** The delegated body of the public API (spec §4.1); the managed demo body is internal and not here. */
export type ProposeBody = components["schemas"]["ProposeGenericActionRequest"];
export type ProposeReply = components["schemas"]["ProposeGenericActionResponse"];
export type ListActionsQuery = Query<"listActions">;
export type ActionsPage = Reply<"listActions">;
export interface ListAllOptions {
  /** The most pages to read, 1 or more (default 1000). A longer list ends with `page_limit_reached`. */
  readonly maxPages?: number;
}

export function createClient(options: ClientOptions) {
  const { send } = createSender(options);
  const pack = (path: string, id: string) =>
    send<Uint8Array>({ method: "GET", path, id, file: "application/zip" });
  /** A route: `creates` marks those that take an `Idempotency-Key`. */
  const get = <T>(path: string, query?: object, id?: string) =>
    send<T>({
      method: "GET",
      path,
      ...(query === undefined ? {} : { query }),
      ...(id === undefined ? {} : { id }),
    });
  const post = <T>(path: string, body?: unknown, id?: string, creates?: CallOptions | true) =>
    send<T>({
      method: "POST",
      path,
      ...(body === undefined ? {} : { body }),
      ...(id === undefined ? {} : { id }),
      ...(creates === undefined ? {} : { creates: true }),
      ...(creates === undefined || creates === true ? {} : { options: creates }),
    });

  /** A state-setting write with no key (idempotent by state, spec §1.6): never sent again by itself. */
  const put = <T>(path: string, body: unknown) => send<T>({ method: "PUT", path, body });

  async function* allPages(query: Omit<ListActionsQuery, "cursor">, maxPages: number) {
    const followed = new Set<string>();
    let cursor: string | undefined;
    for (let read = 0; read < maxPages; read++) {
      const page = checkPage(
        await get<ActionsPage>("/v1/actions", {
          ...query,
          ...(cursor === undefined ? {} : { cursor }),
        }),
      );
      yield* page.data;
      cursor = page.next_cursor ?? undefined;
      if (cursor === undefined) return;
      // An empty cursor, or one already followed, would loop for ever: the server is wrong.
      if (cursor === "" || followed.has(cursor)) throw notAPage();
      followed.add(cursor);
    }
    throw pageLimitReached(maxPages);
  }

  return {
    actions: {
      /** Propose an action (spec §4.1). The SDK makes the `Idempotency-Key`; give your own to resend by hand. */
      propose: (body: ProposeBody, options: CallOptions = {}) =>
        post<ProposeReply>("/v1/actions", body, undefined, options),
      get: (actionId: string) => get<Reply<"getAction">>("/v1/actions/{id}", undefined, actionId),
      list: (query: ListActionsQuery = {}) => get<ActionsPage>("/v1/actions", query),
      /**
       * Every page of `list`, following `next_cursor`. Stops with `invalid_response` at a cursor the
       * server repeats or leaves empty, and at an answer that is no page, after handing over what the
       * earlier pages held.
       *
       * It reads at most `maxPages` pages (1000). When the list goes on after the last of them it
       * throws `page_limit_reached`, after handing over all that they held: a loop that ends without
       * an error has seen the whole list. `maxPages` is a whole number, 1 or more; anything else is a
       * `TypeError` at the call.
       */
      listAll: (
        query: Omit<ListActionsQuery, "cursor"> = {},
        { maxPages = 1000 }: ListAllOptions = {},
      ) => {
        if (!Number.isInteger(maxPages) || maxPages < 1)
          throw new TypeError("maxPages must be a whole number, 1 or more");
        // apart, since the body of a generator, its checks too, runs only at the first item
        return allPages(query, maxPages);
      },
      receipt: (actionId: string) =>
        get<Reply<"getActionReceipt">>("/v1/actions/{id}/receipt", undefined, actionId),
      /**
       * Which side confirmed the receipt (spec §6.6j, ADR-034 §3): every confirmation and
       * withdrawal, oldest first, and the state of each confirmation. A confirmation is a person's
       * statement that Levyrail recorded; it adds no verification. `active` means not withdrawn: it
       * is of the row's `receipt_version`, which may not be the receipt's current one (the README
       * says how to compare). A withdrawn
       * one still has a valid signature. No API key can make one.
       */
      confirmations: (actionId: string) =>
        get<Reply<"listActionConfirmations">>(
          "/v1/actions/{id}/confirmations",
          undefined,
          actionId,
        ),

      /**
       * The receipt's evidence pack (spec §6.6i, ADR-034 §4): the ZIP's bytes, at most
       * 25 MiB, as the API sent them. Nothing in it is checked here.
       */
      evidencePack: (actionId: string) => pack("/v1/actions/{id}/evidence-pack", actionId),
      /** No key (cancel is idempotent by its action): so no automatic resend. */
      cancel: (actionId: string, body?: Body<"cancelAction">) =>
        post<Reply<"cancelAction">>("/v1/actions/{id}/cancel", body, actionId),
      /**
       * Propose the undo of an action (spec §4.1b, ADR-020): a new action that reverses
       * it, through approval and verification like any other. An agent key, for its own actions; a
       * person's key for managed ones. `summary` is shown to the approver. Takes a key, like propose.
       */
      undo: (actionId: string, body?: Body<"undoAction">, options: CallOptions = {}) =>
        post<Reply<"undoAction">>("/v1/actions/{id}/undo", body, actionId, options),
      /** A human key. Approve or reject the snapshot hash the approver was shown. */
      decide: (actionId: string, body: Body<"decideApproval">) =>
        post<Reply<"decideApproval">>("/v1/approvals/{id}/decision", body, actionId),
      /** Permission to execute: one token per action, ever (spec §4.2). */
      issueExecutionToken: (
        actionId: string,
        body?: Body<"issueExecutionToken">,
        options: CallOptions = {},
      ) =>
        post<Reply<"issueExecutionToken">>(
          "/v1/actions/{id}/execution-token",
          body,
          actionId,
          options,
        ),
      /** What happened, by the execution token (spec §4.3). A timeout is settled by reading, not by repeating the work. */
      reportResult: (
        actionId: string,
        body: Body<"reportActionResult">,
        options: CallOptions = {},
      ) => post<Reply<"reportActionResult">>("/v1/actions/{id}/result", body, actionId, options),
      /** A human key settles an `UNKNOWN` outcome (spec §4.7). */
      resolveUnknown: (actionId: string, body: Body<"resolveUnknownAction">) =>
        post<Reply<"resolveUnknownAction">>("/v1/actions/{id}/resolution", body, actionId),
    },
    budget: {
      get: (query: Query<"getBudget"> = {}) => get<Reply<"getBudget">>("/v1/budget", query),
    },
    policy: {
      get: () => get<Reply<"getPolicy">>("/v1/policy"),
      /** A human key with `policies:write`. No key: a second publish would be a second version. */
      publish: (body: Body<"publishPolicy">) =>
        post<Reply<"publishPolicy">>("/v1/policy/versions", body),
      /**
       * Publish only if the org is still at `if_version` (`null`: no policy yet); a person only
       * (spec §4.5b). A `409 policy_version_conflict` wrote nothing: read the policy and
       * decide again. Never sent again by itself.
       */
      put: (body: Body<"putPolicy">) => put<Reply<"putPolicy">>("/v1/policy", body),
    },
    killSwitch: {
      get: () => get<Reply<"getKillSwitch">>("/v1/kill-switch"),
      /** A human key with `kill_switch:write`. Not sent again without a key (spec §1.8, the safe side). */
      set: (body: Body<"setKillSwitch">) => post<Reply<"setKillSwitch">>("/v1/kill-switch", body),
    },
    usage: {
      get: () => get<Reply<"getUsage">>("/v1/usage"),
    },
    /** A person's key (spec §4.6a): the alerts of the org and the settings of the guard that raises them. */
    anomaly: {
      alerts: () => get<Reply<"listAnomalyAlerts">>("/v1/anomaly/alerts"),
      settings: () => get<Reply<"getAnomalySettings">>("/v1/anomaly/settings"),
      /** The whole object; the last save wins. A human key with `kill_switch:write`. */
      setSettings: (body: Body<"setAnomalySettings">) =>
        put<Reply<"setAnomalySettings">>("/v1/anomaly/settings", body),
    },
    /**
     * Verify only (spec §4.20, ADR-032 §5): the agent acted with its own tools, Levyrail
     * reads the source and answers a verdict. Only `VERIFIED` means it happened as claimed; never
     * repeat the write after another answer. `201` with the verdict, or `202` (`state: "reading"`):
     * read it again with `getVerification`. The SDK makes the `Idempotency-Key`.
     */
    verify: (body: Body<"createVerification">, options: CallOptions = {}) =>
      post<Reply<"createVerification">>(
        "/v1/verifications",
        // ADR-032 §3.2: the library names itself, unless the caller already did
        { ...body, external: { ...body.external, source: body.external?.source ?? "sdk_ts" } },
        undefined,
        options,
      ),
    getVerification: (verificationId: string) =>
      get<Reply<"getVerification">>("/v1/verifications/{id}", undefined, verificationId),
    /** A verification's confirmations, as `actions.confirmations`. */
    getVerificationConfirmations: (verificationId: string) =>
      get<Reply<"listVerificationConfirmations">>(
        "/v1/verifications/{id}/confirmations",
        undefined,
        verificationId,
      ),

    /** A verification's evidence pack, as `actions.evidencePack`. */
    getVerificationEvidencePack: (verificationId: string) =>
      pack("/v1/verifications/{id}/evidence-pack", verificationId),
    /** The same two calls as one port, for the verify-after core (ADR-033 §2.1). */
    verifications: {
      create: (body: Body<"createVerification">, options: CallOptions = {}) =>
        post<Reply<"createVerification">>("/v1/verifications", body, undefined, options),
      get: (verificationId: string) =>
        get<Reply<"getVerification">>("/v1/verifications/{id}", undefined, verificationId),
    },
  };
}

export type LevyrailClient = ReturnType<typeof createClient>;

const notAPage = () =>
  new LevyrailError({ status: 200, code: "invalid_response", retryable: false, attempts: 1 });

const pageLimitReached = (maxPages: number) => {
  const title = `listAll stopped at its limit, maxPages=${String(maxPages)}, and the list is not complete.`;
  const remediation = "Pass a larger maxPages to read more.";
  return new LevyrailError({
    status: 200,
    code: "page_limit_reached",
    retryable: false,
    attempts: 1,
    title,
    remediation,
    message: `page_limit_reached: ${title} ${remediation}`,
  });
};

/** The answer, if it is an object with a list in `data` and a text or no cursor. */
function checkPage(answer: ActionsPage): ActionsPage {
  const page: unknown = answer;
  if (typeof page !== "object" || page === null) throw notAPage();
  const { data, next_cursor: next } = page as { data?: unknown; next_cursor?: unknown };
  if (!Array.isArray(data) || (typeof next !== "string" && (next ?? null) !== null))
    throw notAPage();
  return answer;
}
