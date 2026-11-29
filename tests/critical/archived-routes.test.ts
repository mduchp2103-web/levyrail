// C4 adversarial cases for LEV-005a part 1 (PR #196): the tax routes are gone from the API.
// Nothing may still answer under their paths, old tax scopes open nothing, and removing the
// app-level body limit left no action route unbounded. Real Postgres, two tenants, two sites.
import { actions, workflows } from "@levyrail/db";
import { expect, it } from "vitest";
import { describePg } from "../adversarial/fixture.js";
import { missingId, useApiFixture } from "./api-fixture.js";

const ARCHIVED = [
  "/v1/quotes",
  `/v1/quotes/qt_${missingId}/bind`,
  "/.well-known/levyrail-jwks.json",
  `/v1/receipts/rcpt_${missingId}`,
  "/v1/connectors/x402/webhooks",
  "/v1/connectors/generic/events",
];

describePg("archived tax routes (LEV-005a)", () => {
  const fixture = useApiFixture();

  it("answer the generic 404 of an unknown path for every method, with and without a valid key", async () => {
    const f = fixture();
    const unknown = await f.app.request("/v1/no-such-route");
    expect(unknown.status).toBe(404);
    const expected = await unknown.text();
    for (const path of ARCHIVED)
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"])
        for (const bearer of [undefined, f.keys.agentA, f.keys.humanB]) {
          const res = await f.app.request(path, {
            method,
            headers: {
              "Content-Type": "application/json",
              ...(bearer === undefined ? {} : { Authorization: `Bearer ${bearer}` }),
            },
            body: method === "GET" || method === "DELETE" ? null : "{}",
          });
          expect([method, path, res.status]).toEqual([method, path, 404]);
          expect((await res.text()).replace(path, "/v1/no-such-route")).toBe(expected);
        }
  });

  it("a key that holds only the old tax scopes opens no action route and writes nothing", async () => {
    const f = fixture();
    const a = await f.prepare("A");
    const before = [
      (await f.pg.admin.select().from(actions)).length,
      (await f.pg.admin.select().from(workflows)).length,
    ];
    const taxKey = await f.key(f.A.org, ["quotes:write", "quotes:bind", "connectors:write"], {
      agentId: f.A.agent,
    });
    const get = (path: string) =>
      f.app.request(path, { headers: { Authorization: `Bearer ${taxKey}` } });
    const answers = [
      await f.open(taxKey, f.A.site, "tax-key workflow"),
      await f.post("/v1/actions", taxKey, f.proposalBody(a.workflow_id), "tax-key proposal"),
      await f.cancel(taxKey, a.action_id),
      await f.decide(taxKey, a.action_id, a.snapshot_hash),
      await get(`/v1/actions/${a.action_id}`),
      await get(`/v1/actions/${a.action_id}/receipt`),
    ];
    expect(answers.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403]);
    expect([
      (await f.pg.admin.select().from(actions)).length,
      (await f.pg.admin.select().from(workflows)).length,
    ]).toEqual(before);
    const [row] = await f.pg.admin.select().from(actions);
    expect(row).toMatchObject({ authorizationStatus: "PENDING", executionStatus: "NOT_STARTED" });
  });

  it("an oversized body on a write route is refused before anything is stored", async () => {
    const f = fixture();
    const big = "x".repeat(700 * 1024);
    for (const [path, body] of [
      ["/v1/workflows", { site_id: f.A.site, pad: big }],
      ["/v1/actions", { ...f.proposalBody(missingId), content: big }],
    ] as const) {
      const res = await f.post(path, f.keys.agentA, body, `big ${path}`);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    }
    expect(await f.pg.admin.select().from(actions)).toEqual([]);
    expect(await f.pg.admin.select().from(workflows)).toEqual([]);
  });
});
