// F13-9: the amounts of one report, added up, stay within the range the ledger can hold. Each item is
// within it (the contract), so two items of the largest amount passed the contract and failed in the
// database: `500`, and a report the agent could not repair. Now it is `400 validation_failed`, nothing
// is written, and the right report is taken afterwards. PGlite; tenants A and B.
import { actions, budgets, usageRecords } from "@levyrail/db";
import { loadTokenKeys } from "@levyrail/actions-core";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { HOUR, PEPPER, T0, call, setupActions } from "./actions-harness.js";
import { withOrg, insertPolicyVersion } from "@levyrail/db";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const b64 = (n: number) => Buffer.alloc(32, n).toString("base64url");
const KEYS = loadTokenKeys({
  LEVYRAIL_TOKEN_KEYS: `k1=${b64(1)}`,
  LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
});
const appWith = (tokenKeys?: typeof KEYS) =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
    now: () => T0,
    ...(tokenKeys === undefined ? {} : { tokenKeys }),
  });

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const budget = (o: Org, limit = 1_000_000n) =>
  t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: limit });
const allow = (o: Org) =>
  withOrg(t.db, o.org, (tx) =>
    insertPolicyVersion(tx, {
      orgId: o.org,
      document: {
        schema: "levyrail.policy.v1",
        default: "REQUIRE_APPROVAL",
        rules: [{ id: "allow-custom", effect: "ALLOW", when: { action_type: ["custom.*"] } }],
      },
      documentHash: "a".repeat(64),
      createdByUserId: o.user,
    }),
  );

/** An action of `o` with its execution token: proposed (ALLOW), then the token requested. */
async function withToken(
  o: Org,
  idem: string,
  opts: { agent?: string; ttl?: number; app?: ReturnType<typeof appWith> } = {},
) {
  const app = opts.app ?? appWith(KEYS);
  const key = await t.agentKey(o, opts.agent ?? o.agent);
  const p = await json(
    await call(
      app,
      "POST",
      "/v1/actions",
      key,
      {
        type: "custom.send_note",
        payload: { text: idem },
        estimate: { amount_micros: "250000", currency: "USD" },
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      idem,
    ),
  );
  const id = String(p.action_id);
  const tk = await json(
    await call(
      app,
      "POST",
      `/v1/actions/${id}/execution-token`,
      key,
      opts.ttl === undefined ? {} : { ttl_seconds: opts.ttl },
      `tok-${idem}`,
    ),
  );
  return { id, token: String(tk.execution_token), key, app };
}

const item = (n: number, amount = "100000") => ({
  provider_id: "acme-mail",
  provider_request_id: `req-${n}`,
  amount_micros: amount,
});
const report = (
  a: { id: string; key: string; app: ReturnType<typeof appWith> },
  body: Record<string, unknown>,
  idem = "r1",
) => call(a.app, "POST", `/v1/actions/${a.id}/result`, a.key, body, idem);

const MAX = "9223372036854775807";
const send = (a: Awaited<ReturnType<typeof withToken>>, amounts: string[], idem: string) =>
  report(
    a,
    {
      execution_token: a.token,
      outcome: "succeeded",
      cost: { state: "reported", items: amounts.map((x, n) => item(n, x)) },
    },
    idem,
  );

describe("the sum of a report's amounts (F13-9)", () => {
  it("past the range of the ledger: 400, nothing written, and the report can still be made", async () => {
    for (const o of [t.A, t.B]) {
      await budget(o);
      await allow(o);
    }
    const a = await withToken(t.A, "a");
    const b = await withToken(t.B, "b");
    for (const amounts of [
      [MAX, MAX],
      [MAX, "1"],
    ]) {
      const r = await send(a, amounts, "r1");
      expect(r.status).toBe(400);
      expect(await json(r)).toMatchObject({ code: "validation_failed" });
    }
    expect(await t.db.select().from(usageRecords)).toEqual([]);
    const [row] = await t.db.select().from(actions).where(eq(actions.id, a.id));
    expect(row?.executionStatus).toBe("DISPATCHING");
    expect((await send(a, ["100000"], "r1")).status).toBe(201);
    // The largest sum there is still counts.
    expect((await send(b, [MAX, "0"], "r1")).status).toBe(201);
  });

  it("another tenant's token is the same 404 as before, whatever the amounts", async () => {
    await budget(t.A);
    await allow(t.A);
    const a = await withToken(t.A, "a");
    expect((await send({ ...a, key: await t.agentKey(t.B) }, [MAX, MAX], "r1")).status).toBe(404);
  });
});
