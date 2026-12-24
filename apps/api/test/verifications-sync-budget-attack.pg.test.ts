// REAL POSTGRES, independent tester (C10): a verify-only call whose read is still running when the
// sync wait ends answers `202`, never `503` (ADR-032 §3.2: "A read that has not ended by then
// answers 202; the answer is never a guess"). The route's sync wait and the API's time budget per
// request are both 10 seconds by default, and the budget's timer starts first, so the 503 of a
// request that ran out of time (`app.ts`) can win the race. The test uses the same relation at a
// small scale (equal values), with no worker, so the read never ends.
import { createRegistry } from "@levyrail/actions-core";
import { notionCreatePageAdapter } from "@levyrail/connectors-verified";
import { VerificationV1 } from "@levyrail/contracts/api";
import { createApiKey } from "@levyrail/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const PAGE = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b";
const OBJ = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a30";

describePg(
  "a sync verification that is still reading when the wait ends (ADR-032 §3.2, real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let w: ReturnType<typeof verificationWorld>;
    beforeAll(async () => {
      pgx = await freshPostgres();
      w = verificationWorld(pgx, "Sb");
    });
    afterAll(async () => {
      await pgx.close();
    });
    const build = (timeoutMs: number, syncWaitMs: number) =>
      createApp({
        db: pgx.app,
        apiKey: { pepper: PEPPER },
        now: () => new Date(),
        registry: createRegistry([notionCreatePageAdapter]),
        verifyWait: { syncWaitMs, pollMs: 10 },
        verifyHashKey: new Uint8Array(32).fill(7),
        timeoutMs,
      });
    const key = async (o: Org) =>
      (
        await createApiKey(pgx.admin, o.org, ["actions:write", "actions:read"], {
          pepper: PEPPER,
          agentId: o.agent,
        })
      ).key;
    const body = (o: Org) => ({
      type: "notion.create_page",
      account: o.notion,
      expected: { parent: { page_id: PAGE }, title: "Launch notes" },
      object: { id: OBJ },
      since: new Date(Date.now() - 5 * 60_000).toISOString(),
    });

    it.each([
      ["the request budget equals the sync wait (the defaults: 10 s and 10 s)", 400, 400],
      ["the request budget is a little longer than the sync wait", 600, 400],
    ])("%s: the answer is 202 reading, not 503", async (_n, budget, wait) => {
      const [a] = await w.pair();
      const app = build(budget, wait);
      const sent = body(a);
      const r = await call(
        app,
        "POST",
        "/v1/verifications",
        await key(a),
        sent,
        `sb-${String(budget)}-${String(wait)}`,
      );
      const text = await r.text();
      expect(r.status, text).toBe(202);
      const v = VerificationV1.parse(JSON.parse(text));
      expect(v.state).toBe("reading");
      expect(v.verdict).toBeNull();
      // a replay is the same record, and it is still not a guess
      const again = await call(
        app,
        "POST",
        "/v1/verifications",
        await key(a),
        sent,
        `sb-${String(budget)}-${String(wait)}`,
      );
      expect(again.status).toBe(200);
      expect(VerificationV1.parse(await again.json()).verification_id).toBe(v.verification_id);
    });
  },
);
