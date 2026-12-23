// The three steps of the WooCommerce connect flow (docs/connectors/woocommerce.md §5, ADR-011c §2),
// as functions of a port and of plain values, so the routes (`routes.ts`) are glue and the rules are
// tested here with two orgs and two stores:
//
// * `startConnect`: the person's session, the store they typed. The org and the user are the
//   session's (hard rule 2); the store is read before a flow exists; the flow row holds the org,
//   the user, the session and the host; the answer is the store's authorize URL.
// * `acceptCallback`: the store's server, no session. The state is the only credential; the org,
//   user and host come from the flow row, never from the body; **no outbound call is made**. The key
//   is sealed and kept as the flow's pending secret.
// * `finishReturn`: the person's browser, bound by the cookie. The pending key is taken out once,
//   checked against the flow's host only (key check, then the D-w1 probe), and only a key that
//   cannot write becomes an account. Any failure burns the flow.
//
// The key is a secret of one store: it appears in no result, no log line and no URL.
import {
  type ConnectorKey,
  type SealedSecret,
  openConnectorSecret,
  sealConnectorSecret,
  uuidv7,
} from "@levyrail/db";
import { newState, sameToken, sha256Hex } from "@levyrail/oauth-core";
import {
  type StoreCheckCode,
  type StoreNetwork,
  discoverRest,
  isConsumerKey,
  isConsumerSecret,
  parseStoreUrl,
  verifyReadOnlyKey,
} from "./store-checks.js";

/** A flow lives ten minutes (ADR-011 §2.1; the SQL caps it there). */
export const WOOCOMMERCE_FLOW_TTL_SECONDS = 600;

/**
 * C1's six `woocommerce_*` functions (0143) behind one port, with their meaning. The adapter is a
 * later PR; tests use a fake that follows the same rules. Every call except `find`, `begin` and
 * `abort` runs under the org of the flow.
 */
export interface WoocommerceConnectStore {
  begin(
    orgId: string,
    flow: {
      readonly userId: string;
      readonly sessionId: string;
      readonly stateHash: string;
      readonly host: string;
      readonly ttlSeconds: number;
    },
  ): Promise<"begun" | "not_allowed" | "connector_exists">;
  /** Whose flow this state is, and whether it waits for the store's callback or for the return. */
  find(stateHash: string): Promise<{
    readonly orgId: string;
    readonly host: string;
    readonly stage: "callback" | "return";
  } | null>;
  /** The state is consumed and the sealed key kept, in one statement. */
  storePending(
    orgId: string,
    input: { readonly stateHash: string; readonly sealed: SealedSecret },
  ): Promise<"stored" | "flow_invalid">;
  /** The pending key is deleted and handed back once. */
  takePending(
    orgId: string,
    stateHash: string,
  ): Promise<
    | { readonly outcome: "take"; readonly host: string; readonly sealed: SealedSecret }
    | { readonly outcome: "not_allowed" | "flow_invalid" }
  >;
  complete(
    orgId: string,
    input: {
      readonly stateHash: string;
      readonly accountId: string;
      readonly label: string;
      readonly sealed: SealedSecret;
    },
  ): Promise<"connected" | "not_allowed" | "connector_exists" | "flow_invalid">;
  /** The flow and any pending key are deleted, whatever the stage. */
  abort(stateHash: string): Promise<boolean>;
}

export interface WoocommerceConnectDeps {
  readonly store: WoocommerceConnectStore;
  /** The sealing key; null: connecting is off. */
  readonly key: ConnectorKey | null;
  /** The configured origin that serves the callback and the return, never `Host`. */
  readonly appOrigin: string;
  readonly network: StoreNetwork;
  /** The hosts of the deployment a store may not be (from configuration). */
  readonly ownHosts?: ReadonlySet<string>;
  readonly logger?: { readonly error: (message: string) => void };
}

/** What the person sees after the return: the closed list after `/connections?error=` (ADR-011 §2.1). */
export type ReturnError =
  "oauth_denied" | "oauth_failed" | "connector_exists" | "key_can_write" | "key_check_failed";

export type StartResult =
  | { readonly kind: "started"; readonly authorizeUrl: string; readonly state: string }
  | { readonly kind: "refused"; readonly code: "invalid_store" | "rest_unavailable" }
  | { readonly kind: "connector_exists" | "not_allowed" | "unavailable" };

const APP_NAME = "Levyrail";

/**
 * The account's label: the store's host, at most 80 characters (`connector_accounts_label`, 0059).
 * A host is up to 200; a longer one is cut to 79 characters and an ellipsis. The full host stays in
 * the account's `host`.
 */
export const accountLabel = (host: string): string =>
  host.length <= 80 ? host : `${host.slice(0, 79)}…`;

/** The network settings with the deployment's own hosts, which the checks refuse again themselves. */
const networkOf = (deps: WoocommerceConnectDeps): StoreNetwork =>
  deps.ownHosts === undefined ? deps.network : { ...deps.network, ownHosts: deps.ownHosts };

/** The authorize URL of a store (spec §5 step 1): a read key for the application, nothing else. */
export function authorizeUrl(host: string, appOrigin: string, state: string): string {
  const q = new URLSearchParams({
    app_name: APP_NAME,
    scope: "read",
    user_id: state,
    return_url: `${appOrigin}/v1/connectors/woocommerce/return`,
    callback_url: `${appOrigin}/v1/connectors/woocommerce/callback`,
  });
  return `https://${host}/wc-auth/v1/authorize?${q.toString()}`;
}

export async function startConnect(
  deps: WoocommerceConnectDeps,
  session: { readonly orgId: string; readonly userId: string; readonly sessionId: string },
  storeInput: unknown,
): Promise<StartResult> {
  if (deps.key === null) return { kind: "unavailable" };
  const parsed = parseStoreUrl(storeInput, deps.ownHosts);
  if (!parsed.ok) return { kind: "refused", code: "invalid_store" };
  const { host } = parsed.value;
  const rest = await discoverRest(host, networkOf(deps));
  if (!rest.ok) return { kind: "refused", code: "rest_unavailable" };

  const { state, stateHash } = newState();
  const begun = await deps.store.begin(session.orgId, {
    userId: session.userId,
    sessionId: session.sessionId,
    stateHash,
    host,
    ttlSeconds: WOOCOMMERCE_FLOW_TTL_SECONDS,
  });
  if (begun !== "begun") return { kind: begun };
  return { kind: "started", authorizeUrl: authorizeUrl(host, deps.appOrigin, state), state };
}

/** The state as the store sends it back: what `newState()` makes (32 bytes, base64url). */
const STATE = /^[A-Za-z0-9_-]{43}$/;
const BODY_KEYS = ["consumer_key", "consumer_secret", "key_id", "key_permissions", "user_id"];

/**
 * The pending key's seal is bound to its flow: the account id of the binding is derived from the
 * state's hash, so a ciphertext moved to another flow, org or store does not open. It is opened once,
 * at the return, and sealed again for the account's own id.
 */
export function pendingBinding(orgId: string, host: string, stateHash: string) {
  const h = sha256Hex(`levyrail:woocommerce:pending|${stateHash}`);
  const accountId = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  // `pending:` in front of the host keeps this seal apart from every account's (whose host never
  // starts so, spec §1): a pending ciphertext moved into `connector_secrets` does not open there.
  return { orgId, accountId, provider: "woocommerce", host: `pending:${host}` } as const;
}

/**
 * The store's callback (spec §5 step 2). `true`: the key is pending, the answer is `200`. `false`:
 * the answer is one `400` for every refusal, so the store learns nothing from which one it was. No
 * outbound call is made, here or before the state is consumed.
 */
export async function acceptCallback(deps: WoocommerceConnectDeps, text: string): Promise<boolean> {
  if (deps.key === null) return false;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const keys = Object.keys(body).sort();
  if (JSON.stringify(keys) !== JSON.stringify(BODY_KEYS)) return false;
  const b = body as Record<string, unknown>;
  const state = b.user_id;
  if (typeof state !== "string" || !STATE.test(state)) return false;
  if (typeof b.key_id !== "number" && typeof b.key_id !== "string") return false;
  if (!isConsumerKey(b.consumer_key) || !isConsumerSecret(b.consumer_secret)) return false;
  const stateHash = sha256Hex(state);

  try {
    // The flow's org and host, never the body's (hard rule 2). A callback only works while the flow
    // waits for it.
    const flow = await deps.store.find(stateHash);
    if (flow === null || flow.stage !== "callback") return false;
    // A key that can write is no use to Levyrail: the flow is burnt, nothing is stored.
    if (b.key_permissions !== "read") {
      await deps.store.abort(stateHash);
      return false;
    }
    const sealed = sealConnectorSecret(
      deps.key,
      pendingBinding(flow.orgId, flow.host, stateHash),
      `${b.consumer_key}:${b.consumer_secret}`,
    );
    return (await deps.store.storePending(flow.orgId, { stateHash, sealed })) === "stored";
  } catch {
    // Never the cause: an error text could hold a value.
    deps.logger?.error("woocommerce callback: database error");
    return false;
  }
}

export type ReturnResult =
  { readonly kind: "connected" } | { readonly kind: "failed"; readonly error: ReturnError };

const failed = (error: ReturnError): ReturnResult => ({ kind: "failed", error });
const KEY_PAIR = /^(ck_[0-9a-f]{40}):(cs_[0-9a-f]{40})$/;

/**
 * The person's return (spec §5 step 3). `cookie` is the binding cookie of the browser that started
 * the flow; `state` and `success` are the two query values WooCommerce sends back (`user_id`, the
 * state as the store echoes it, and `success`), the only ones read. The two are compared in constant
 * time before any database read: a store that changes the state on its way back, or a browser that
 * did not start the flow, ends here.
 */
export async function finishReturn(
  deps: WoocommerceConnectDeps,
  input: {
    readonly cookie: string | undefined;
    readonly state: string | undefined;
    readonly success: string | undefined;
  },
): Promise<ReturnResult> {
  const { cookie, state } = input;
  if (deps.key === null) return failed("oauth_failed");
  if (
    cookie === undefined ||
    state === undefined ||
    !sameToken(cookie, state) ||
    !STATE.test(cookie)
  ) {
    // Another browser, no cookie, or a state the store changed on its way back (spec §9 case 14):
    // nothing is live. A well-formed state names a flow; it is burnt with any pending key, after the
    // comparison has failed and with no other read, so the person starts again.
    if (state !== undefined && STATE.test(state)) {
      try {
        await deps.store.abort(sha256Hex(state));
      } catch {
        deps.logger?.error("woocommerce return: error");
      }
    }
    return failed("oauth_failed");
  }
  const stateHash = sha256Hex(cookie);

  try {
    // The person pressed "Deny": the flow is burnt, with any key the store may already have sent.
    if (input.success !== "1") {
      await deps.store.abort(stateHash);
      return failed("oauth_denied");
    }
    const flow = await deps.store.find(stateHash);
    // No such flow, or the store has not called back (nothing pending): nothing to take. The flow of
    // a store that never called back is burnt, so a late callback cannot bind a key afterwards.
    if (flow === null) return failed("oauth_failed");
    if (flow.stage !== "return") {
      await deps.store.abort(stateHash);
      return failed("oauth_failed");
    }
    const taken = await deps.store.takePending(flow.orgId, stateHash);
    // Never abort on `flow_invalid`: it is also what the loser of two concurrent returns gets.
    if (taken.outcome !== "take") return failed("oauth_failed");

    // From here the pending key is gone from the database; any failure burns the flow.
    const opened = openConnectorSecret(
      deps.key,
      pendingBinding(flow.orgId, taken.host, stateHash),
      taken.sealed,
    );
    const pair = opened === null ? null : KEY_PAIR.exec(opened);
    if (pair === null || taken.host !== flow.host) {
      await deps.store.abort(stateHash);
      return failed("key_check_failed");
    }
    const checked = await verifyReadOnlyKey(
      taken.host,
      { consumerKey: pair[1] ?? "", consumerSecret: pair[2] ?? "" },
      networkOf(deps),
    );
    if (!checked.ok) {
      await deps.store.abort(stateHash);
      return failed(checked.code === "key_can_write" ? "key_can_write" : "key_check_failed");
    }

    const accountId = uuidv7();
    const sealed = sealConnectorSecret(
      deps.key,
      { orgId: flow.orgId, accountId, provider: "woocommerce", host: taken.host },
      opened ?? "",
    );
    const outcome = await deps.store.complete(flow.orgId, {
      stateHash,
      accountId,
      label: accountLabel(taken.host),
      sealed,
    });
    if (outcome === "connected") return { kind: "connected" };
    if (outcome === "connector_exists") return failed("connector_exists");
    return failed("oauth_failed");
  } catch {
    deps.logger?.error("woocommerce return: error");
    // The flow may hold nothing yet, or a key that was taken: burn it, and say nothing of the cause.
    try {
      await deps.store.abort(stateHash);
    } catch {
      // The sweep removes it within ten minutes.
    }
    return failed("oauth_failed");
  }
}

export type { StoreCheckCode };
