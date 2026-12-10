// ADR-009a §2.1–2.2 (issue #1075): a wallet-limit save names the version it was made from. A stale
// or missing version never overwrites a newer row, writes nothing (no row change, no event), and
// says nothing of the stored row. Two tenants hold the same wallet key: their versions never meet.
import { type SetWalletLimitRequest, WalletLimitList } from "@levyrail/contracts/api";
import { beforeEach, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { describePg } from "../../packages/db/test/pg.js";
import { tokenKeys, useApiFixture } from "../critical/api-fixture.js";
import { delegatedWorld, type Side } from "../critical/delegated.js";
import { auditSessionSecret, personSession } from "./person-session-fixture.js";

const currency = { network: "eip155:8453", asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" };
const wallet = "0x1111111111111111111111111111111111111111";
const recipient = "0x2222222222222222222222222222222222222222";
const endpoint = "/v1/wallets/limits";
const pepper = "fixture-pepper".repeat(3);

describePg("x402 wallet limits: a stale if_version writes nothing (ADR-009a §2.2)", () => {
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

  const body = (perDay: string, ifVersion: number | null): SetWalletLimitRequest => ({
    ...currency,
    wallet,
    if_version: ifVersion,
    max_per_payment: "5",
    max_per_day: perDay,
    max_per_month: null,
    allowed_recipients: [recipient],
  });
  const put = (side: Side, b: unknown) =>
    api.request(endpoint, {
      method: "PUT",
      headers: { ...sessions[side].headers, "content-type": "application/json" },
      body: JSON.stringify(b),
    });
  const read = async (side: Side) => {
    const r = await api.request(endpoint, { headers: sessions[side].headers });
    expect(r.status).toBe(200);
    return WalletLimitList.parse(await r.json()).data;
  };
  /** The owner's view of one org's row and history: what a refused save must leave as it was. */
  const stored = async (side: Side) => {
    const f = fixture();
    const org = f[side].org;
    const rows = await f.pg.adminPool.query<{ day: string | null; version: number }>(
      "select max_per_day::text as day, version from wallet_limits where org_id = $1",
      [org],
    );
    const events = await f.pg.adminPool.query<{ n: string }>(
      "select count(*)::text as n from wallet_limit_events where org_id = $1",
      [org],
    );
    return { rows: rows.rows, events: events.rows[0]?.n };
  };
  const expectConflict = async (r: Response) => {
    const text = await r.text();
    expect(r.status, text).toBe(409);
    expect(JSON.parse(text)).toMatchObject({ code: "version_conflict", retryable: false });
    // Nothing of the stored row: no limit, wallet, recipient or version.
    for (const value of ["99", "77", wallet, recipient, '"version"'])
      expect(text).not.toContain(value);
  };

  it("a replace from an old version, after another replace, is 409 and leaves the newer row and history", async () => {
    for (const side of ["A", "B"] as const)
      expect((await put(side, body("99", null))).status).toBe(201);
    const [a1] = await read("A");
    if (a1 === undefined) throw new Error("A's row is missing");
    // One tab saves from the version it read; the second tab, from the same read, is stale.
    expect((await put("A", body("77", a1.version))).status).toBe(200);
    const before = await stored("A");
    await expectConflict(await put("A", body("1", a1.version)));
    expect(await stored("A")).toEqual(before);
    expect(before.rows).toEqual([{ day: "77", version: a1.version + 1 }]);
    // B holds the same wallet key at its own version: A's history never decides B's save.
    const [b1] = await read("B");
    expect(b1?.version).toBe(a1.version);
    expect((await put("B", body("88", b1?.version ?? null))).status).toBe(200);
    expect(await stored("A")).toEqual(before);
  });

  it("a create over an existing row (if_version null) is 409; a version from the future is 409; nothing is written", async () => {
    for (const side of ["A", "B"] as const)
      expect((await put(side, body("99", null))).status).toBe(201);
    const before = { A: await stored("A"), B: await stored("B") };
    const [a1] = await read("A");
    if (a1 === undefined) throw new Error("A's row is missing");
    await expectConflict(await put("A", body("1", null)));
    await expectConflict(await put("A", body("1", a1.version + 1)));
    expect({ A: await stored("A"), B: await stored("B") }).toEqual(before);
  });

  it("if_version is required: a body without it is 400 and writes nothing, for either tenant", async () => {
    for (const side of ["A", "B"] as const) {
      const noVersion: Record<string, unknown> = { ...body("99", null) };
      delete noVersion.if_version;
      const r = await put(side, noVersion);
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ code: "validation_failed" });
      expect(await stored(side)).toEqual({ rows: [], events: "0" });
    }
  });
});
