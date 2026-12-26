// REAL POSTGRES, ADR-017 §2.2 drift test for the `approver` row (A14-3): the decision and a person's
// cancel need `approver`. A `viewer` gets `403 insufficient_role`, `required_role: approver`, with a
// body that would otherwise fail validation (so the role is read before the body, spec §6.3b), by a
// session and by a person's key, and the action stays PENDING. An approver goes through; an agent
// still cancels its own action. Two tenants: org B's approver reaches only org B's actions.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type Db, createApiKey, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Tenant,
  T0,
  action,
  tenant,
  workflow,
} from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const ADR = new URL("../../../docs/adr/ADR-017-teams-and-roles.md", import.meta.url);

/** The routes of the `approver` row, as the table spells them. */
function approverRow(): string[] {
  const line = readFileSync(ADR, "utf8")
    .split("\n")
    .find((l) => l.startsWith("| `approver`"));
  if (line === undefined) throw new Error("ADR-017 §2.2 has no approver row");
  return [...line.matchAll(/`((?:GET|POST|PUT|DELETE|PATCH) \/[^`]*)`/g)].map((m) => m[1] ?? "");
}

type Act = { id: string; snapshotHash: string };
interface Probe {
  path: (a: Act) => string;
  /** A body the route accepts from an approver. */
  ok: (a: Act) => unknown;
  okStatus: number;
}
const PROBES: Record<string, Probe> = {
  "POST /v1/approvals/:action_id/decision": {
    path: (a) => `/v1/approvals/${a.id}/decision`,
    ok: (a) => ({ decision: "approve", snapshot_hash: a.snapshotHash }),
    okStatus: 201,
  },
  "POST /v1/actions/:id/cancel": {
    path: (a) => `/v1/actions/${a.id}/cancel`,
    ok: () => ({ reason: "not needed" }),
    okStatus: 200,
  },
};
/** Fails validation on both routes: an approver's refusal would be 400, a viewer's must be 403. */
const BAD_BODY = { bogus: 1 };

describe("the approver row of ADR-017 §2.2", () => {
  it("is exactly the routes swept here", () => {
    expect(approverRow().sort()).toEqual(Object.keys(PROBES).sort());
  });
});

describePg("a viewer is refused on the approver row, an approver is not (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;
  const ten: Record<"A" | "B", Tenant> = {} as Record<"A" | "B", Tenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      now: () => T0,
    });
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, `Ap${k}`);
      ten[k] = await withOrg(pgx.app, org, (tx) => tenant(tx, `Ap${k}`, 30, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const newAction = async (t: Tenant): Promise<Act> => {
    const k = `ap${String(++n)}`;
    return withOrg(pgx.app, t.org, async (tx: Db) => action(tx, t, await workflow(tx, t, k), k, k));
  };
  const stateOf = async (a: Act) =>
    (
      await queryRows<{ s: string }>(
        pgx.admin,
        sql`select authorization_status as s from actions where id = ${a.id}::uuid`,
      )
    )[0]?.s;
  /** A person of `t` with `role`: their user id and a signed-in session's headers. */
  const person = async (t: Tenant, role: string) => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${t.org}::uuid, ${role}, ${personId}::uuid, ${role})`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    const session = {
      Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      "X-CSRF-Token": csrfToken(SECRET, id),
    };
    const key = (
      (await createApiKey(pgx.admin, t.org, ["approvals:decide"], {
        pepper: PEPPER,
        userId: user,
      })) as { key: string }
    ).key;
    return { session, bearer: { Authorization: `Bearer ${key}` } };
  };
  const post = async (headers: Record<string, string>, path: string, body: unknown) => {
    const r = await app.request(path, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json()) as { code?: string; required_role?: string } }; // prettier-ignore
  };

  it.each(Object.keys(PROBES))(
    "%s: a viewer's session and key get 403 before the body, the action stays PENDING; an approver's go through, in each org",
    async (route) => {
      const probe = PROBES[route];
      if (probe === undefined) throw new Error("no probe");
      for (const k of ["A", "B"] as const) {
        const t = ten[k];
        const [viewer, approver] = [await person(t, "viewer"), await person(t, "approver")];
        for (const [how, headers] of [
          ["session", viewer.session],
          ["key", viewer.bearer],
        ] as const) {
          const a = await newAction(t);
          for (const body of [BAD_BODY, probe.ok(a)]) {
            const r = await post(headers, probe.path(a), body);
            expect([k, how, r.status, r.body.code, r.body.required_role]).toEqual([
              k,
              how,
              403,
              "insufficient_role",
              "approver",
            ]);
          }
          expect(await stateOf(a)).toBe("PENDING");
        }
        // A user with no person reads as viewer (0109), whatever its role column says (`owner`).
        const orphan = (
          (await createApiKey(pgx.admin, t.org, ["approvals:decide"], {
            pepper: PEPPER,
            userId: t.user,
          })) as { key: string }
        ).key;
        const lone = await newAction(t);
        const refused = await post(
          { Authorization: `Bearer ${orphan}` },
          probe.path(lone),
          probe.ok(lone),
        );
        expect([k, "no person", refused.status, refused.body.code]).toEqual([
          k,
          "no person",
          403,
          "insufficient_role",
        ]);
        expect(await stateOf(lone)).toBe("PENDING");
        // Every role from approver up goes through (a check for "exactly approver" would fail here).
        const [admin, owner] = [await person(t, "admin"), await person(t, "owner")];
        for (const [how, headers] of [
          ["session", approver.session],
          ["key", approver.bearer],
          ["admin key", admin.bearer],
          ["owner session", owner.session],
        ] as const) {
          const a = await newAction(t);
          const r = await post(headers, probe.path(a), probe.ok(a));
          expect([k, how, r.status]).toEqual([k, how, probe.okStatus]);
        }
      }
    },
  );

  it("org B's approver reaches none of org A's actions: the generic 404", async () => {
    const approverB = await person(ten.B, "approver");
    for (const probe of Object.values(PROBES)) {
      const a = await newAction(ten.A);
      for (const headers of [approverB.session, approverB.bearer]) {
        const r = await post(headers, probe.path(a), probe.ok(a));
        expect([r.status, r.body.code]).toEqual([404, "not_found"]);
      }
      expect(await stateOf(a)).toBe("PENDING");
    }
  });

  it("an agent still cancels its own action: an agent holds no person role", async () => {
    for (const k of ["A", "B"] as const) {
      const t = ten[k];
      const a = await newAction(t);
      const key = (
        (await createApiKey(pgx.admin, t.org, ["actions:write"], {
          pepper: PEPPER,
          agentId: t.agent,
        })) as { key: string }
      ).key;
      const r = await post({ Authorization: `Bearer ${key}` }, `/v1/actions/${a.id}/cancel`, {});
      expect([k, r.status]).toEqual([k, 200]);
      expect(await stateOf(a)).toBe("CANCELLED");
    }
  });
});
