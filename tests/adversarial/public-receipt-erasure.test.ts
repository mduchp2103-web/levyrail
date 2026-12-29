import {
  ExecutionTokenResponse,
  PublicationResponse,
  PublicReceiptV1,
  ProposeGenericActionResponse,
} from "@levyrail/contracts/api";
import {
  claimJobs,
  recordVerification,
  runActionExpiry,
  runTokenExpiry,
  withOrg,
} from "@levyrail/db";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { describePg } from "../../packages/db/test/pg.js";
import { useApiFixture } from "../critical/api-fixture.js";
import {
  agentKey,
  delegatedWorld,
  report,
  requestToken,
  type Side,
} from "../critical/delegated.js";
import { auditSessionSecret, personSession } from "./person-session-fixture.js";

describePg("public receipt revocation and account erasure", () => {
  const fixture = useApiFixture();

  it("withdraws a link immediately, rotates it, then erases only the selected tenant's public receipt", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const people = {
      A: await personSession(f.pg, f.A.org, f.A.user),
      B: await personSession(f.pg, f.B.org, f.B.user),
    };
    const app = createApp({ db: f.pg.app, session: { sessionSecret: auditSessionSecret } });
    const target = "https://shop.example.com/fixture-private-object";
    const summary = "fixture-secret <audit@example.test>";
    const create = async (side: Side) => {
      const request = await f.post(
        "/v1/actions",
        agentKey(f, side),
        {
          type: "http.request",
          payload: {
            method: "POST",
            url: target,
            summary,
            verification: {
              check: "http_check",
              url: target,
              expect: { status: 200, body_contains: "1234" },
            },
          },
          estimate: { amount_micros: "1000", currency: "USD" },
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
        "public-receipt",
      );
      expect(request.status).toBe(201);
      const p = ProposeGenericActionResponse.parse(await request.json());
      expect((await f.decide(f.keys[`human${side}`], p.action_id, p.snapshot_hash)).status).toBe(
        201,
      );
      const token = await requestToken(f, side, p.action_id, "public-token");
      expect(token.status).toBe(201);
      const { execution_token } = ExecutionTokenResponse.parse(await token.json());
      expect(
        (
          await report(
            f,
            side,
            p.action_id,
            {
              execution_token,
              outcome: "succeeded",
              cost: { state: "unknown" },
            },
            "public-result",
          )
        ).status,
      ).toBe(201);
      return p;
    };
    const [a, b] = await Promise.all([create("A"), create("B")]);
    const now = new Date(Date.now() + 1_000);
    const claimed = await claimJobs(f.pg.app, now, 600, 10, ["verify"]);
    expect(claimed.map((j) => j.actionId).sort()).toEqual([a.action_id, b.action_id].sort());
    for (const job of claimed) {
      expect(
        await withOrg(f.pg.worker, job.orgId, (tx) =>
          recordVerification(
            tx,
            job,
            [
              {
                check: "http_check",
                result: "pass",
                addressClass: "public",
                checkedAt: now,
                evidence: {
                  fetched_at: now.toISOString(),
                  url: target,
                  final_url: target,
                  redirects: [],
                  http_status: 200,
                  body_bytes: 10,
                  body_sha256: null,
                  expected: { status: 200, body_contains: true, body_sha256: false },
                  checks: { status: true, body_contains: true, body_sha256: null },
                  error: null,
                },
              },
            ],
            now,
          ),
        ),
      ).toBe("VERIFIED");
    }

    const put = (side: Side, id: string, value: boolean) =>
      app.request(`/v1/actions/${id}/publication`, {
        method: "POST",
        headers: { ...people[side].headers, "Content-Type": "application/json" },
        body: JSON.stringify({ public: value }),
      });
    const published = async (side: Side, id: string) => {
      const r = await put(side, id, true);
      expect(r.status).toBe(200);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      const p = PublicationResponse.parse(await r.json());
      expect(p.action_id).toBe(id);
      if (!p.public_id) throw new Error("Missing public receipt ID");
      expect(p.public_id).toMatch(/^[A-Za-z0-9_-]{21}[AQgw]$/);
      return { id: p.public_id, occurredAt: p.occurred_at };
    };
    const read = (id: string) => app.request(`/public/receipts/${id}`);
    const anonymous = async (id: string, action: typeof a) => {
      const r = await read(id);
      expect(r.status).toBe(200);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      const text = await r.text();
      const raw: unknown = JSON.parse(text);
      expect(PublicReceiptV1.parse(raw)).toMatchObject({
        action_id: action.action_id,
        snapshot: { hash: action.snapshot_hash },
      });
      for (const value of [
        f.A.org,
        f.B.org,
        "fixture-secret",
        "audit@example.test",
        "fixture-private-object",
      ])
        expect(text).not.toContain(value);
    };
    expect((await put("B", a.action_id, true)).status).toBe(404);
    const first = await published("A", a.action_id);
    expect(await published("A", a.action_id)).toEqual(first);
    const other = await published("B", b.action_id);
    await anonymous(first.id, a);
    await anonymous(other.id, b);
    const withdrawn = await put("A", a.action_id, false);
    expect(withdrawn.status).toBe(200);
    expect(PublicationResponse.parse(await withdrawn.json()).public_id).toBeNull();
    expect((await read(first.id)).status).toBe(404);
    const replacement = await published("A", a.action_id);
    expect(new Set([first.id, replacement.id, other.id]).size).toBe(3);
    expect((await read(first.id)).status).toBe(404);
    await anonymous(replacement.id, a);

    const later = new Date(now.getTime() + 2 * 3_600_000);
    for (const [kind, expiry] of [
      ["expire", runActionExpiry],
      ["token_expiry", runTokenExpiry],
    ] as const) {
      for (const job of await claimJobs(f.pg.app, later, 600, 10, [kind]))
        await withOrg(f.pg.app, job.orgId, (tx) => expiry(tx, job, later));
    }
    await f.pg.adminPool.query(
      "select lock_account($1::uuid, 'fixture operator', 'fixture erasure')",
      [f.A.org],
    );
    await f.pg.adminPool.query(
      "select * from erase_account($1::uuid, 'fixture operator', 'fixture erasure', false)",
      [people.A.personId],
    );
    const erased = await read(replacement.id);
    expect(erased.status).toBe(404);
    expect(erased.headers.get("Cache-Control")).toBe("no-store");
    await anonymous(other.id, b);
  });
});
