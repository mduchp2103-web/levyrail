// The delegated path through the routes (LEV-012, ADR-007; docs/api-spec-v1.md §4.1 to §4.3, §4.7),
// on the critical API fixture: a budget and an ALLOW policy per tenant, propose, token, report.
import { budgets, insertPolicyVersion, withOrg } from "@levyrail/db";
import { expect } from "vitest";
import { json, type useApiFixture } from "./api-fixture.js";

export type F = ReturnType<ReturnType<typeof useApiFixture>>;
export type Side = "A" | "B";

const tenantOf = (f: F, side: Side) => (side === "A" ? f.A : f.B);
export const agentKey = (f: F, side: Side) => (side === "A" ? f.keys.agentA : f.keys.agentB);

/**
 * A USD budget (`limit`) and a policy: `custom.*` goes through without approval, except
 * `custom.review_post` (needs an approval) and `custom.forbidden_wire` (denied); the most restrictive
 * matching rule wins (ADR-008). The database judges a delegated action's expiry and its token's
 * on its own clock, so the app's clock is the real one here (a fixed date would turn every case
 * red once real time passes it).
 */
export async function delegatedWorld(
  f: F,
  sides: readonly Side[] = ["A", "B"],
  limit = 10_000_000n,
  policy = true,
) {
  f.setNow(new Date());
  for (const side of sides) {
    const t = tenantOf(f, side);
    await f.pg.admin.insert(budgets).values({ orgId: t.org, currency: "USD", limitMicros: limit });
    // Without a policy the default is REQUIRE_APPROVAL (ADR-008 §5.1).
    if (!policy) continue;
    await withOrg(f.pg.app, t.org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: t.org,
        document: {
          schema: "levyrail.policy.v1",
          default: "REQUIRE_APPROVAL",
          rules: [
            { id: "allow-custom", effect: "ALLOW", when: { action_type: ["custom.*"] } },
            {
              id: "review",
              effect: "REQUIRE_APPROVAL",
              when: { action_type: ["custom.review_post"] },
            },
            { id: "forbidden", effect: "DENY", when: { action_type: ["custom.forbidden_wire"] } },
          ],
        },
        documentHash: "c".repeat(64),
        createdByUserId: t.user,
      }),
    );
  }
}

export interface Proposal {
  readonly type?: string;
  readonly estimate?: bigint;
  readonly expiresInMs?: number;
}

/** `POST /v1/actions` of a delegated action of `side` (default: AUTHORIZED by the ALLOW rule). */
export const postDelegated = (f: F, side: Side, idem: string, p: Proposal = {}) =>
  Promise.resolve(
    f.post(
      "/v1/actions",
      agentKey(f, side),
      {
        type: p.type ?? "custom.send_note",
        payload: { text: idem },
        estimate: { amount_micros: String(p.estimate ?? 250_000n), currency: "USD" },
        expires_at: new Date(Date.now() + (p.expiresInMs ?? 3_600_000)).toISOString(),
      },
      idem,
    ),
  );

/** A delegated action of `side`: its id. */
export async function proposeDelegated(f: F, side: Side, idem: string, p: Proposal = {}) {
  const r = await postDelegated(f, side, idem, p);
  expect(r.status).toBe(201);
  return ((await json(r)) as { action_id: string }).action_id;
}

export const requestToken = (
  f: F,
  side: Side,
  id: string,
  idem: string,
  body: Record<string, unknown> = {},
) => Promise.resolve(f.post(`/v1/actions/${id}/execution-token`, agentKey(f, side), body, idem));

/** A delegated action with its token: `{ id, token }`. */
export async function withToken(f: F, side: Side, idem: string, ttl?: number) {
  const id = await proposeDelegated(f, side, idem);
  const r = await requestToken(
    f,
    side,
    id,
    `tok-${idem}`,
    ttl === undefined ? {} : { ttl_seconds: ttl },
  );
  expect(r.status).toBe(201);
  return { id, token: ((await json(r)) as { execution_token: string }).execution_token };
}

export const succeeded = (token: string, n: number | string = 1, amount = 100_000n) => ({
  execution_token: token,
  outcome: "succeeded",
  cost: {
    state: "reported",
    items: [
      {
        provider_id: "acme-mail",
        provider_request_id: `req-${String(n)}`,
        amount_micros: String(amount),
      },
    ],
  },
});

export const report = (f: F, side: Side, id: string, body: unknown, idem: string) =>
  Promise.resolve(f.post(`/v1/actions/${id}/result`, agentKey(f, side), body, idem));

export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Long enough for a token asked with `ttl_seconds: 1` to be past its expiry: it expires at the
 * whole second of the request plus 1, or plus 2 once the short-ttl fix of #781 is in (spec §4.2),
 * so at most 2 s after the answer either way.
 */
export const PAST_SHORT_TOKEN_MS = 3200;
