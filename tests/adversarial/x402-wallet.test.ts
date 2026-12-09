import { createHash } from "node:crypto";
import { type SetWalletLimitRequest, WalletLimitList } from "@levyrail/contracts/api";
import { proposeGenericAction, verifyApiKey, withOrg } from "@levyrail/db";
import { beforeEach, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { createRegistry } from "../../packages/actions-core/src/index.js";
import { describePg } from "../../packages/db/test/pg.js";
import { x402PaymentAdapter } from "../../packages/x402-payment/src/index.js";
import { tokenKeys, useApiFixture } from "../critical/api-fixture.js";
import { agentKey, delegatedWorld, requestToken, type Side } from "../critical/delegated.js";
import { auditSessionSecret, personSession } from "./person-session-fixture.js";

const assets = [
  { network: "eip155:8453", asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
  { network: "eip155:84532", asset: "0x036cbd53842c5426634e7929541ec2318f3dcf7e" },
] as const;
const wallet = "0x1111111111111111111111111111111111111111";
const recipient = "0x2222222222222222222222222222222222222222";
const endpoint = "/v1/wallets/limits";
const registry = createRegistry([x402PaymentAdapter]);
const pepper = "fixture-pepper".repeat(3);
const resource = "https://shop.example.test/report";

describePg("x402 wallet from signed-in limits to the spend ledger", () => {
  const fixture = useApiFixture();
  let sessions: Record<Side, Awaited<ReturnType<typeof personSession>>>;
  let api: ReturnType<typeof createApp>;

  beforeEach(async () => {
    const f = fixture();
    await delegatedWorld(f);
    sessions = { A: await personSession(f.pg, f.A.org), B: await personSession(f.pg, f.B.org) };
    api = createApp({
      db: f.pg.app,
      apiKey: { pepper },
      session: { sessionSecret: auditSessionSecret },
      tokenKeys,
    });
  });

  const limitBody = (
    limit: bigint,
    currency: (typeof assets)[number] = assets[0],
    // ADR-009a §2.2: `null` creates; a replace names the version it was read at.
    ifVersion: number | null = null,
  ): SetWalletLimitRequest => ({
    ...currency,
    wallet,
    if_version: ifVersion,
    max_per_payment: limit.toString(),
    max_per_day: limit.toString(),
    max_per_month: limit.toString(),
    allowed_recipients: [recipient],
  });
  const limits = (side: Side, body?: ReturnType<typeof limitBody>, key?: string) =>
    api.request(endpoint, {
      method: body === undefined ? "GET" : "PUT",
      headers: {
        ...(key === undefined ? sessions[side].headers : { Authorization: `Bearer ${key}` }),
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const list = async (side: Side) => {
    const response = await limits(side);
    expect(response.status).toBe(200);
    return WalletLimitList.parse(await response.json()).data;
  };
  // The merged production registry does not expose x402.payment via POST /v1/actions yet.
  // Use the ordinary DB proposal so snapshot, operation and holds are written together.
  const pay = async (
    side: Side,
    amount: bigint,
    idempotencyKey: string,
    currency: 0 | 1 = 0,
    url = resource,
  ) => {
    const f = fixture();
    const t = f[side];
    const { keyId } = await verifyApiKey(f.pg.app, agentKey(f, side), { pepper });
    const now = new Date();
    return withOrg(f.pg.app, t.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey,
          apiKeyId: keyId,
          type: "x402.payment",
          registry,
          refuseUnderKillSwitch: true,
          estimate: { amount_micros: "0", currency: "USD" },
          expiresAt: new Date(now.getTime() + 60_000),
          maxExpiresAt: new Date(now.getTime() + 3_600_000),
          payload: {
            ...assets[currency],
            wallet,
            pay_to: recipient,
            amount: amount.toString(),
            resource: url,
          },
        },
        now,
      ),
    );
  };
  const decide = async (
    side: Side,
    p: Awaited<ReturnType<typeof pay>>,
    decision: "approve" | "reject",
  ) => {
    const f = fixture();
    const { rows } = await f.pg.adminPool.query<{ snapshot_hash: string }>(
      "select snapshot_hash from actions where id = $1 and org_id = $2",
      [p.actionId, f[side].org],
    );
    const row = rows[0];
    if (!row) throw new Error("Missing proposed snapshot hash");
    return f.post(`/v1/approvals/${p.actionId}/decision`, f.keys[`human${side}`], {
      decision,
      snapshot_hash: row.snapshot_hash,
    });
  };

  it("admits equality, refuses one atomic unit above, and sums neither another asset nor another org", async () => {
    const cap = 9_007_199_254_740_993n;
    expect((await limits("A", { ...limitBody(cap), max_per_payment: null })).status).toBe(201);
    expect((await limits("A", limitBody(cap, assets[1]))).status).toBe(201);
    expect(await list("B")).toEqual([]);
    expect((await limits("B", { ...limitBody(3n), max_per_day: null })).status).toBe(201);
    await pay("A", cap, "exact");
    await expect(pay("A", 1n, "one-more")).rejects.toMatchObject({
      code: "wallet_limit_exceeded",
      limit: "per_day",
      held: cap,
    });
    await pay("A", cap, "other-asset", 1);
    await pay("B", 3n, "other-org");
    await expect(pay("B", 1n, "one-more-month")).rejects.toMatchObject({
      code: "wallet_limit_exceeded",
      limit: "per_month",
      held: 3n,
    });
    expect((await list("A")).map((row) => row.totals.held_this_month)).toEqual([
      cap.toString(),
      cap.toString(),
    ]);
    expect(await list("B")).toMatchObject([{ max_per_month: "3", totals: { held_today: "3" } }]);
  });

  it("serializes concurrent holds and restores capacity after rejection and offer expiry", async () => {
    const f = fixture();
    for (const side of ["A", "B"] as const)
      expect((await limits(side, limitBody(10n))).status).toBe(201);
    const outcomes = await Promise.allSettled([pay("A", 6n, "race-a"), pay("A", 6n, "race-b")]);
    const winning = outcomes.filter((entry) => entry.status === "fulfilled");
    const refused = outcomes.filter((entry) => entry.status === "rejected");
    expect(winning).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason as unknown).toMatchObject({
      code: "wallet_limit_exceeded",
      held: 6n,
    });
    const kept = winning[0]?.value;
    if (!kept) throw new Error("Missing winning proposal");
    await pay("B", 6n, "independent");
    expect(await list("A")).toMatchObject([{ totals: { held_today: "6" } }]);
    expect((await decide("A", kept, "reject")).status).toBe(201);
    expect(await list("A")).toMatchObject([{ totals: { held_today: "0" } }]);
    const expiring = await pay("A", 10n, "expires");
    f.setNow(new Date(Date.now() + 120_000));
    expect((await decide("A", expiring, "approve")).status).toBe(409);
    expect(await list("A")).toMatchObject([{ totals: { held_today: "0", held_this_month: "0" } }]);
    expect(await list("B")).toMatchObject([{ totals: { held_today: "6", held_this_month: "6" } }]);
  });

  it("a lower per-payment limit releases a pending hold at approval and refuses an already approved token", async () => {
    const f = fixture();
    for (const side of ["A", "B"] as const)
      expect((await limits(side, limitBody(20n))).status).toBe(201);
    const beforeApproval = await pay("A", 7n, "pending");
    const beforeToken = await pay("A", 7n, "approved");
    const otherOrg = await pay("B", 7n, "independent");
    expect((await decide("A", beforeToken, "approve")).status).toBe(201);
    const [read] = await list("A");
    if (read === undefined) throw new Error("A's limit was not stored");
    expect((await limits("A", limitBody(6n, assets[0], read.version))).status).toBe(200);
    expect((await decide("A", beforeApproval, "approve")).status).toBe(201);
    expect(await list("A")).toMatchObject([{ totals: { held_today: "7" } }]);
    for (const p of [beforeApproval, beforeToken]) {
      const token = await requestToken(f, "A", p.actionId, `token-${p.actionId}`);
      expect(token.status).toBe(409);
      expect(await token.json()).toMatchObject({ code: "action_not_executable" });
    }
    expect((await decide("B", otherOrg, "approve")).status).toBe(201);
    expect((await requestToken(f, "B", otherOrg.actionId, "tenant-b-token")).status).toBe(201);
    expect(await list("B")).toMatchObject([{ totals: { held_today: "7" } }]);
  });

  it("scopes the limit to the session and stores only a hash of the resource query", async () => {
    for (const side of ["A", "B"] as const) {
      for (const body of [undefined, limitBody(10n)]) {
        const denied = await limits(side, body, agentKey(fixture(), side));
        expect(denied.status).toBe(403);
        expect(await denied.json()).toMatchObject({ code: "wrong_principal_kind" });
      }
      expect(await list(side)).toEqual([]);
      expect((await limits(side, limitBody(10n))).status).toBe(201);
    }
    const queries = ["filter=fixture-alpha", "filter=fixture-beta"] as const;
    for (const [side, query] of [
      ["A", queries[0]],
      ["B", queries[1]],
    ] as const) {
      const p = await pay(side, 1n, "query", 0, `${resource}?${query}`);
      const f = fixture();
      const { rows } = await f.pg.adminPool.query<{ content: unknown }>(
        "select content from action_snapshots where action_id = $1 and org_id = $2",
        [p.actionId, f[side].org],
      );
      expect(rows).toMatchObject([
        {
          content: {
            payload: {
              resource,
              resource_query_sha256: createHash("sha256").update(query).digest("hex"),
            },
          },
        },
      ]);
      const key = await f.key(f[side].org, ["receipts:read"], { userId: f[side].user });
      const receipt = await f.app.request(`/v1/actions/${p.actionId}/receipt`, {
        headers: { Authorization: `Bearer ${key}` },
      });
      expect(receipt.status).toBe(200);
      const publicBody = await receipt.text();
      for (const raw of queries) {
        expect(JSON.stringify(rows)).not.toContain(raw);
        expect(publicBody).not.toContain(raw);
      }
    }
  });
});
