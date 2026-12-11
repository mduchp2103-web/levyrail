import { ListActionsResponse } from "@levyrail/contracts/api";
import { expect, it } from "vitest";
import { describePg } from "../../packages/db/test/pg.js";
import { useApiFixture } from "../critical/api-fixture.js";
import { delegatedWorld, proposeDelegated } from "../critical/delegated.js";

describePg("GET /v1/actions cursor boundaries with PostgreSQL", () => {
  const fixture = useApiFixture();

  it("pages tied timestamps exactly once and only within the agent's own actions", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const [a1, a2, b1, b2] = await Promise.all([
      proposeDelegated(f, "A", "cursor-a1"),
      proposeDelegated(f, "A", "cursor-a2"),
      proposeDelegated(f, "B", "cursor-b1"),
      proposeDelegated(f, "B", "cursor-b2"),
    ]);
    const { rows } = await f.pg.adminPool.query<{ id: string }>(
      "select id from action_agents where org_id = $1 and name = 'second writer'",
      [f.A.org],
    );
    const secondAgent = rows[0];
    if (!secondAgent) throw new Error("Missing test agent");
    const otherA = await f.key(f.A.org, ["actions:read"], { agentId: secondAgent.id });
    await f.pg.admin.transaction(async (tx) => {
      // Only fixture timestamps change. The proposals and holds passed through the normal API.
      await tx.execute("set local session_replication_role = replica");
      await tx.execute("update actions set created_at = date_trunc('second', now())");
    });
    const keys = {
      A: await f.key(f.A.org, ["actions:read"], { agentId: f.A.agent }),
      B: await f.key(f.B.org, ["actions:read"], { agentId: f.B.agent }),
    };
    const list = (key: string, query: URLSearchParams) =>
      f.app.request(`/v1/actions?${query.toString()}`, {
        headers: { Authorization: `Bearer ${key}` },
      });
    const page = async (key: string, query: URLSearchParams) => {
      const r = await list(key, query);
      expect(r.status).toBe(200);
      return ListActionsResponse.parse(await r.json());
    };
    for (const [key, ids] of [
      [keys.A, [a1, a2]],
      [keys.B, [b1, b2]],
    ] as const) {
      const first = await page(key, new URLSearchParams({ limit: "1" }));
      if (!first.next_cursor) throw new Error("Missing cursor for the second page");
      const next = await page(key, new URLSearchParams({ limit: "1", cursor: first.next_cursor }));
      expect([...first.data, ...next.data].map((a) => a.action_id)).toEqual(
        [...ids].sort().reverse(),
      );
      expect(next.next_cursor).toBeNull();
      expect((await page(key, new URLSearchParams({ limit: "100" }))).data).toHaveLength(2);
      for (const input of [
        { limit: "0" },
        { limit: "101" },
        { cursor: "invalid-cursor" },
        {
          cursor: Buffer.from(JSON.stringify(["2027-02-29 12:00:00+00", ids[0]])).toString(
            "base64url",
          ),
        },
      ]) {
        const r = await list(key, new URLSearchParams(Object.entries(input)));
        expect(r.status).toBe(400);
        expect(await r.json()).toMatchObject({ code: "validation_failed" });
      }
    }
    expect(await page(otherA, new URLSearchParams())).toEqual({ data: [], next_cursor: null });
  });
});
