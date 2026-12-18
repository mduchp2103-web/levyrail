// ADR-020 §2.1 (api-spec §1.6, amended): an agent key's `Idempotency-Key` that starts with `user:`
// is `400 validation_failed` on every route that takes one, so an agent never reaches the namespace
// a person's keys are stored in (`user:<user id>:<key>`). Each case sends the same request with a
// key that is not refused (the control) and with a `user:` key; nothing is written for the second.
// PGlite, all migrations; tenants A and B.
import { actions, idempotencyKeys, workflows } from "@levyrail/db";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const problem = async (r: Response) => {
  expect(r.headers.get("content-type")).toContain("application/problem+json");
  return (await r.json()) as { code?: string };
};
const generic = (text: string) => ({
  type: "custom.send_note",
  payload: { text },
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: new Date(T0.getTime() + HOUR).toISOString(),
});
/** Not refused for its key: anything but a 400 (a later check may still refuse the request). */
const passesKey = (r: Response, what: string) => {
  expect(r.status, what).not.toBe(400);
};
const count = async (table: typeof actions | typeof workflows | typeof idempotencyKeys) =>
  (await t.db.select().from(table)).length;

describe("an agent key's Idempotency-Key that starts with user: (ADR-020 §2.1)", () => {
  for (const tenant of ["A", "B"] as const) {
    const org = (): Org => t[tenant];

    it(`POST /v1/actions refuses it with 400 validation_failed and writes nothing (org ${tenant})`, async () => {
      const key = await t.agentKey(org());
      for (const idem of ["user:x", "user:", `user:${randomUUID()}:k`]) {
        const r = await call(t.app, "POST", "/v1/actions", key, generic(idem), idem);
        expect(r.status, idem).toBe(400);
        expect((await problem(r)).code, idem).toBe("validation_failed");
      }
      expect(await count(actions)).toBe(0);
      expect(await count(idempotencyKeys)).toBe(0);
      // The control: the same body with a key that only contains `user:` later passes the key check.
      passesKey(
        await call(t.app, "POST", "/v1/actions", key, generic("c"), "k-user:x"),
        "k-user:x",
      );
    });

    it(`POST /v1/workflows refuses it and writes nothing (org ${tenant})`, async () => {
      const key = await t.agentKey(org());
      const body = { site_id: org().sites[0] };
      const r = await call(t.app, "POST", "/v1/workflows", key, body, "user:w");
      expect(r.status).toBe(400);
      expect((await problem(r)).code).toBe("validation_failed");
      expect(await count(workflows)).toBe(0);
      expect((await call(t.app, "POST", "/v1/workflows", key, body, "w-1")).status).toBe(201);
    });

    it(`POST /v1/actions with a managed proposal (workflow_id) refuses it and writes nothing (org ${tenant})`, async () => {
      const key = await t.agentKey(org());
      const w = (await (
        await call(t.app, "POST", "/v1/workflows", key, { site_id: org().sites[0] }, "w-m")
      ).json()) as { workflow_id: string };
      const body = {
        workflow_id: w.workflow_id,
        title: "Title",
        content: "Body",
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      };
      const r = await call(t.app, "POST", "/v1/actions", key, body, "user:m");
      expect(r.status).toBe(400);
      expect((await problem(r)).code).toBe("validation_failed");
      expect(await count(actions)).toBe(0);
      expect((await call(t.app, "POST", "/v1/actions", key, body, "m-1")).status).toBe(201);
    });

    it(`POST /v1/actions/{id}/execution-token refuses it before the id is looked at (org ${tenant})`, async () => {
      const key = await t.agentKey(org());
      const path = `/v1/actions/${randomUUID()}/execution-token`;
      // The control: an ordinary key gets past the key check (here 503: no signing keys are set).
      passesKey(await call(t.app, "POST", path, key, {}, "tok-1"), "tok-1");
      const r = await call(t.app, "POST", path, key, {}, "user:tok");
      expect(r.status).toBe(400);
      expect((await problem(r)).code).toBe("validation_failed");
    });

    it(`POST /v1/actions/{id}/result refuses it before the id is looked at (org ${tenant})`, async () => {
      const key = await t.agentKey(org());
      const path = `/v1/actions/${randomUUID()}/result`;
      const body = { execution_token: "x", outcome: "unknown", cost: { state: "unknown" } };
      passesKey(await call(t.app, "POST", path, key, body, "res-1"), "res-1");
      const r = await call(t.app, "POST", path, key, body, "user:res");
      expect(r.status).toBe(400);
      expect((await problem(r)).code).toBe("validation_failed");
    });
  }

  it("is case-sensitive and a prefix only: User:x and xuser:x are ordinary keys", async () => {
    const key = await t.agentKey(t.A);
    for (const idem of ["User:x", "xuser:x", "user-x"])
      passesKey(await call(t.app, "POST", "/v1/actions", key, generic(idem), idem), idem);
  });
});
