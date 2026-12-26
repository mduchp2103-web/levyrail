// REAL POSTGRES, ADR-017 §2.2 drift test for the `admin` row: every route the table lists under
// `admin` is either swept here with a `viewer` and an `approver` session (both must get
// `403 insufficient_role`, `required_role: admin`, with a body that would otherwise fail
// validation, so the role is proven to be read before the body, spec §6.3b) or names the test that
// proves it. A route added to the row without either fails here. Two tenants: the people of org B
// are admins, so a refusal of org A's people cannot come from a shared org.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { dbBrandingStore } from "../src/db-branding-store.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const ADR = new URL("../../../docs/adr/ADR-017-teams-and-roles.md", import.meta.url);

/** The routes of the `admin` row, as the table spells them (a parenthetical that names routes open to `viewer` is dropped). */
function adminRow(): string[] {
  const line = readFileSync(ADR, "utf8")
    .split("\n")
    .find((l) => l.startsWith("| `admin`"));
  if (line === undefined) throw new Error("ADR-017 §2.2 has no admin row");
  const text = line.replace(/\(ADR-028;[^)]*\)/, "");
  return [...text.matchAll(/`((?:GET|POST|PUT|DELETE|PATCH) \/[^`]*)`/g)].map((m) => m[1] ?? "");
}

type Fill = { id: string; org: string };
interface Probe {
  method: string;
  path: (f: Fill) => string;
  body?: unknown;
}
/** Swept here: a probe the app answers on its own with the dependencies this file wires. */
const PROBES: Record<string, Probe> = {
  "POST /v1/policy/versions": { method: "POST", path: () => "/v1/policy/versions", body: {} },
  "POST /v1/kill-switch": { method: "POST", path: () => "/v1/kill-switch", body: {} },
  "POST /v1/actions/:id/resolution": {
    method: "POST",
    path: (f) => `/v1/actions/${f.id}/resolution`,
    body: {},
  },
  "POST /v1/actions/:id/publication": {
    method: "POST",
    path: (f) => `/v1/actions/${f.id}/publication`,
    body: {},
  },
  "POST /v1/verifications/:id/publication": {
    method: "POST",
    path: (f) => `/v1/verifications/${f.id}/publication`,
    body: {},
  },
  "PUT /v1/wallets/limits": { method: "PUT", path: () => "/v1/wallets/limits", body: {} },
  "POST /v1/connectors/accounts": {
    method: "POST",
    path: () => "/v1/connectors/accounts",
    body: {},
  },
  "DELETE /v1/connectors/accounts/:id": {
    method: "DELETE",
    path: (f) => `/v1/connectors/accounts/${f.id}`,
  },
  "GET /v1/connectors/accounts/:id/public-links": {
    method: "GET",
    path: (f) => `/v1/connectors/accounts/${f.id}/public-links`,
  },
  "PUT /v1/notifications/settings": {
    method: "PUT",
    path: () => "/v1/notifications/settings",
    body: {},
  },
  "PUT /v1/anomaly/settings": { method: "PUT", path: () => "/v1/anomaly/settings", body: {} },
  "PUT /v1/report/branding": { method: "PUT", path: () => "/v1/report/branding", body: {} },
  "POST /v1/api-keys": {
    method: "POST",
    path: () => "/v1/api-keys",
    body: { kind: "agent", agent_name: "probe-agent" },
  },
  "POST /v1/api-keys/:id/revoke": {
    method: "POST",
    path: (f) => `/v1/api-keys/${f.id}/revoke`,
    body: {},
  },
};
/**
 * Not swept here, with the reason and the test that proves it (the file must exist). A route
 * listed here that is also in PROBES, or whose test file is missing, fails.
 */
const ELSEWHERE: Record<string, { why: string; test: string; noRole?: true }> = {
  "POST /v1/connectors/oauth/:provider/start": {
    why: "needs the provider's client configuration",
    test: "connect-install-roles.pg.test.ts",
  },
  "POST /v1/chat/slack/install": {
    why: "needs the Slack client configuration",
    test: "connect-install-roles.pg.test.ts",
  },
  "DELETE /v1/chat/slack/installation": {
    why: "needs the Slack client configuration",
    test: "connect-install-roles.pg.test.ts",
  },
  "POST /v1/webhooks/endpoints": { why: "needs the webhook store", test: "webhook-routes.test.ts" },
  "POST /v1/webhooks/endpoints/:id/state": {
    why: "needs the webhook store",
    test: "webhook-routes.test.ts",
  },
  "POST /v1/webhooks/endpoints/:id/test": {
    why: "needs the webhook store",
    test: "webhook-deliveries.pg.test.ts",
  },
  "POST /v1/webhooks/deliveries/:event_id/resend": {
    why: "needs the webhook store",
    test: "webhook-deliveries.pg.test.ts",
  },
  "GET /v1/report/export": { why: "needs the report store", test: "report-export.pg.test.ts" },
  "GET /v1/connectors/oauth/:provider/callback": {
    why: "a flow that finishes later: its role is checked by the database function that completes it (C1, issue #2120)",
    test: "../../../packages/db/test/connect-role-admin.pg.test.ts",
  },
  "GET /v1/chat/slack/install/callback": {
    why: "a flow that finishes later: its role is checked by the database function that completes it (C1, issue #2120)",
    test: "../../../packages/db/test/connect-role-admin.pg.test.ts",
  },
  "POST /v1/workflows": {
    why: "an agent-key route: an agent holds no person role, so this ADR row is stale (a finding for the ADR owner)",
    test: "actions-key.test.ts",
    noRole: true, // no role applies to an agent key: the row is stale, so no role case exists
  },
};

describe("the admin row of ADR-017 §2.2", () => {
  it("every route of it is swept here or names the test that proves it", () => {
    const routes = adminRow();
    expect(routes.length).toBeGreaterThanOrEqual(20);
    for (const r of routes) {
      const swept = r in PROBES;
      const elsewhere = ELSEWHERE[r];
      expect(
        swept !== (elsewhere !== undefined),
        `${r}: swept here or named elsewhere, not both`,
      ).toBe(true);
      if (elsewhere !== undefined) {
        const file = new URL(`./${elsewhere.test}`, import.meta.url);
        expect(existsSync(file), `${r}: ${elsewhere.test} exists`).toBe(true);
        // A named test that never mentions a role proves nothing about one (review of ROLE-02, 1).
        expect(
          elsewhere.noRole === true ||
            /insufficient_role|\bviewer\b|\bapprover\b/.test(readFileSync(file, "utf8")),
          `${r}: ${elsewhere.test} has a role case`,
        ).toBe(true);
      }
    }
    for (const r of [...Object.keys(PROBES), ...Object.keys(ELSEWHERE)])
      expect(routes, `${r} is in the admin row`).toContain(r);
  });
});

describePg(
  "a viewer and an approver of the org are refused on the admin row (real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let app: ReturnType<typeof createApp>;
    let n = 0;
    interface Person {
      cookie: string;
      csrf: string;
      user: string;
    }

    beforeAll(async () => {
      pgx = await freshPostgres();
      app = createApp({
        db: pgx.app,
        apiKey: { pepper: PEPPER },
        session: { sessionSecret: SECRET },
        connectors: { key: null, get: () => Promise.reject(new Error("no provider is asked")) },
        branding: dbBrandingStore(pgx.app),
      });
    });
    afterAll(async () => {
      await pgx.close();
    });

    const signIn = async (t: DelegatedTenant, role: string): Promise<Person> => {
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
      return {
        cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
        csrf: csrfToken(SECRET, id),
        user,
      };
    };

    it.each(Object.keys(PROBES))(
      "%s: 403 insufficient_role for a viewer and an approver",
      async (route) => {
        const probe = PROBES[route];
        if (probe === undefined) throw new Error("no probe");
        const k = String(++n);
        const [a, b] = [
          await delegatedTenant(pgx, `RwA${k}`, 1_000_000n),
          await delegatedTenant(pgx, `RwB${k}`, 1_000_000n),
        ];
        // A key of another person of org A, for the revoke: a role below admin may revoke only its own.
        const other = (await createApiKey(pgx.admin, a.org, ["actions:read"], {
          pepper: PEPPER,
          userId: a.user,
        })) as { id: string };
        const fill = (t: DelegatedTenant): Fill => ({ id: other.id, org: t.org });
        for (const role of ["viewer", "approver"] as const) {
          const p = await signIn(a, role);
          const r = await app.request(probe.path(fill(a)), {
            method: probe.method,
            headers: {
              Cookie: p.cookie,
              "X-CSRF-Token": p.csrf,
              ...(probe.body === undefined ? {} : { "Content-Type": "application/json" }),
            },
            ...(probe.body === undefined ? {} : { body: JSON.stringify(probe.body) }),
          });
          const text = await r.text();
          const refusal = JSON.parse(text) as { code?: string; required_role?: string };
          expect([role, r.status, refusal.code, refusal.required_role]).toEqual([
            role,
            403,
            "insufficient_role",
            "admin",
          ]);
        }
        // The same probe by an admin of org B is not a role refusal (another tenant, same route).
        const adminB = await signIn(b, "admin");
        const rb = await app.request(probe.path(fill(b)), {
          method: probe.method,
          headers: {
            Cookie: adminB.cookie,
            "X-CSRF-Token": adminB.csrf,
            ...(probe.body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(probe.body === undefined ? {} : { body: JSON.stringify(probe.body) }),
        });
        expect(((await rb.json()) as { code?: string }).code).not.toBe("insufficient_role");
        // ... and it is an answer of the route itself (validation, not found, created), never a
        // missing credential or a crash.
        expect([401, 403, 500, 503]).not.toContain(rb.status);
      },
    );

    // ADR-017 §2.2, the exceptions inside the admin row (review of ROLE-02, 2): any role makes its
    // own human key and revokes its own key; another person's key, and every agent key, need admin.
    const send = (p: Person, method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: {
          Cookie: p.cookie,
          "X-CSRF-Token": p.csrf,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    it("a viewer makes a human key and revokes it; another org's key is the generic 404, another person's a 403", async () => {
      const k = String(++n);
      const [a, b] = [
        await delegatedTenant(pgx, `RxA${k}`, 1_000_000n),
        await delegatedTenant(pgx, `RxB${k}`, 1_000_000n),
      ];
      const viewer = await signIn(a, "viewer");
      const made = await send(viewer, "POST", "/v1/api-keys", { kind: "human" });
      expect(made.status).toBe(201);
      const own = (await made.json()) as { id: string };
      const foreignKey = (await createApiKey(pgx.admin, b.org, ["actions:read"], {
        pepper: PEPPER,
        userId: b.user,
      })) as { id: string };
      const colleague = (await createApiKey(pgx.admin, a.org, ["actions:read"], {
        pepper: PEPPER,
        userId: a.user,
      })) as { id: string };
      const foreign = await send(viewer, "POST", `/v1/api-keys/${foreignKey.id}/revoke`, {});
      const unknown = await send(viewer, "POST", `/v1/api-keys/${randomUUID()}/revoke`, {});
      expect([foreign.status, await foreign.text()]).toEqual([
        404,
        (await unknown.text()).replace(
          /"instance":"[^"]*"/,
          `"instance":"/v1/api-keys/${foreignKey.id}/revoke"`,
        ),
      ]);
      const other = await send(viewer, "POST", `/v1/api-keys/${colleague.id}/revoke`, {});
      expect([other.status, ((await other.json()) as { code: string }).code]).toEqual([
        403,
        "insufficient_role",
      ]);
      const mine = await send(viewer, "POST", `/v1/api-keys/${own.id}/revoke`, {});
      expect(mine.status).toBe(200);
    });

    it.each([
      ["POST /v1/kill-switch", "POST", "/v1/kill-switch", "kill_switch:write"],
      ["POST /v1/policy/versions", "POST", "/v1/policy/versions", "policies:write"],
    ] as const)(
      "%s with a person key: its user's role decides (viewer 403, admin of another org not refused)",
      async (_route, method, path, scope) => {
        const k = String(++n);
        const [a, b] = [
          await delegatedTenant(pgx, `RyA${k}`, 1_000_000n),
          await delegatedTenant(pgx, `RyB${k}`, 1_000_000n),
        ];
        const [viewer, adminB] = [await signIn(a, "viewer"), await signIn(b, "admin")];
        const keyOf = async (t: DelegatedTenant, user: string) =>
          (
            (await createApiKey(pgx.admin, t.org, [scope], { pepper: PEPPER, userId: user })) as {
              key: string;
            }
          ).key;
        const ask = async (key: string) => {
          const r = await app.request(path, {
            method,
            headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
            body: "{}",
          });
          return {
            status: r.status,
            body: (await r.json()) as { code?: string; required_role?: string },
          };
        };
        const refused = await ask(await keyOf(a, viewer.user));
        expect([refused.status, refused.body.code, refused.body.required_role]).toEqual([
          403,
          "insufficient_role",
          "admin",
        ]);
        const allowed = await ask(await keyOf(b, adminB.user));
        expect(allowed.body.code).not.toBe("insufficient_role");
        expect([401, 403, 500]).not.toContain(allowed.status);
      },
    );
  },
);
