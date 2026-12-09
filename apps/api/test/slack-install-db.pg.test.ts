// REAL POSTGRES, api-spec §4.15 (F2 §6): the Slack installation routes on C1's functions of
// migrations 0087 and 0091 (`dbSlackInstallStore`) and the real session gate. Two tenants (A, B),
// each with its own site, user, session and workspace (hard rule 16). Slack is a fake behind the
// injected `fetch`; the seal is C1's `sealSlackInstallationSecret`, and the stored token is opened
// back with `openSlackInstallationSecret` to prove its binding.
import { randomBytes, randomUUID } from "node:crypto";
import {
  type ConnectorKey,
  openSlackInstallationSecret,
  sealSlackInstallationSecret,
} from "@levyrail/db";
import type { FetchLike } from "@levyrail/oauth-core";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import type { Env } from "../src/auth.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { dbSlackInstallStore } from "../src/db-slack-install-store.js";
import { signedInGate } from "../src/routes/signed-in.js";
import { type SlackSealBinding, registerSlackInstallRoutes } from "../src/routes/slack-install.js";

const SECRET = "s".repeat(40);
const ORIGIN = "https://app.levyrail.test";
const TOKEN = "xoxb-111-222-tokenNeverShown";
const KEY: ConnectorKey = { id: "k1", key: randomBytes(32) };

interface Signed {
  t: DelegatedTenant;
  cookie: string;
  csrf: string;
  user: string;
  session: string;
  team: string;
}

describePg("Slack installation routes on the real store (api-spec §4.15, 0087, 0091)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  let fetched = 0;
  let team = "";
  let sealedFor: SlackSealBinding[] = [];
  let app: Hono<Env>;

  const fetch: FetchLike = () => {
    fetched++;
    const grant = {
      ok: true,
      token_type: "bot",
      access_token: TOKEN,
      scope: "chat:write,im:write,im:history",
      team: { id: team },
      authed_user: { id: "U0123" },
    };
    return Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify(grant)) });
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = new Hono<Env>();
    registerSlackInstallRoutes(app, {
      client: { clientId: "1234567890.0987654321", clientSecret: "slack-secret-0123456789" },
      store: dbSlackInstallStore(pgx.app),
      fetch,
      appOrigin: ORIGIN,
      signedIn: signedInGate({
        db: pgx.app,
        apiKey: { pepper: "p".repeat(32) },
        session: { sessionSecret: SECRET },
      }),
      sealInstallation: (binding, token) => {
        sealedFor.push(binding);
        return sealSlackInstallationSecret(KEY, binding, token);
      },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    fetched = 0;
    sealedFor = [];
  });

  const one = async (side: string, k: string): Promise<Signed> => {
    const t = await delegatedTenant(pgx, `Slk${side}${k}`, 1_000_000n);
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid)`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      t,
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
      user,
      session: id,
      team: `T${side}${k}SLK`,
    };
  };
  /** Two orgs, each with its own site, signed-in user and workspace. */
  const pair = async (): Promise<[Signed, Signed]> => {
    const k = String(++n);
    return [await one("A", k), await one("B", k)];
  };
  const call = (s: Signed, method: string, path: string, csrf = true) =>
    app.request(path, {
      method,
      headers: { Cookie: s.cookie, ...(csrf ? { "X-CSRF-Token": s.csrf } : {}) },
    });
  const begun = async (s: Signed) => {
    const r = await call(s, "POST", "/v1/chat/slack/install");
    expect(r.status).toBe(200);
    const { authorize_url } = (await r.json()) as { authorize_url: string };
    const state = new URL(authorize_url).searchParams.get("state") ?? "";
    return { state, cookie: `__Host-levyrail_oauth=${state}` };
  };
  const callback = async (f: { state: string; cookie: string }, as: string) => {
    team = as;
    const q = new URLSearchParams({ code: "c", state: f.state });
    const r = await app.request(`/v1/chat/slack/install/callback?${q.toString()}`, {
      headers: { Cookie: f.cookie },
    });
    expect(r.status).toBe(303);
    return (r.headers.get("Location") ?? "").replace(`${ORIGIN}/settings/notifications`, "");
  };
  const read = async (s: Signed) => {
    const r = await call(s, "GET", "/v1/chat/slack/installation");
    expect(r.status).toBe(200);
    return ((await r.json()) as { installation: { id: string; team_id: string } | null })
      .installation;
  };
  const rowsOf = (s: Signed) =>
    queryRows<{ id: string; team_id: string; installed_by_user_id: string; secret: boolean }>(
      pgx.admin,
      sql`select i.id, i.team_id, i.installed_by_user_id,
                 exists (select 1 from slack_installation_secrets x where x.installation_id = i.id) as secret
            from slack_installations i where i.org_id = ${s.t.org}::uuid and i.revoked_at is null`,
    );

  it("each org installs its own workspace, sealed for its own org and installation", async () => {
    const [a, b] = await pair();
    const fa = await begun(a);
    const fb = await begun(b);
    expect(await callback(fa, a.team)).toBe("?slack=installed");
    expect(await callback(fb, b.team)).toBe("?slack=installed");
    const [ra] = await rowsOf(a);
    const [rb] = await rowsOf(b);
    expect(ra).toMatchObject({ team_id: a.team, installed_by_user_id: a.user, secret: true });
    expect(rb).toMatchObject({ team_id: b.team, installed_by_user_id: b.user, secret: true });
    expect(sealedFor).toEqual([
      { orgId: a.t.org, installationId: ra?.id, teamId: a.team },
      { orgId: b.t.org, installationId: rb?.id, teamId: b.team },
    ]);
    // The stored token opens for its own org, installation and team only.
    const [sa] = await queryRows<{ key_id: string; nonce: Uint8Array; ciphertext: Uint8Array }>(
      pgx.admin,
      sql`select key_id, nonce, ciphertext from slack_installation_secrets
          where installation_id = ${ra?.id ?? ""}::uuid`,
    );
    if (sa === undefined || ra === undefined) throw new Error("stored");
    const sealed = { keyId: sa.key_id, nonce: sa.nonce, ciphertext: sa.ciphertext };
    const bind = (orgId: string, teamId: string) => ({ orgId, installationId: ra.id, teamId });
    expect(openSlackInstallationSecret(KEY, bind(a.t.org, a.team), sealed)).toBe(TOKEN);
    expect(openSlackInstallationSecret(KEY, bind(b.t.org, a.team), sealed)).toBeNull();
    expect(openSlackInstallationSecret(KEY, bind(a.t.org, b.team), sealed)).toBeNull();
    expect(await read(a)).toMatchObject({ id: ra?.id, team_id: a.team });
    expect(await read(b)).toMatchObject({ id: rb?.id, team_id: b.team });
    // A state works once.
    expect(await callback(fa, a.team)).toBe("?error=oauth_failed");
    // The read names a workspace: it asks for the CSRF token too.
    expect((await call(a, "GET", "/v1/chat/slack/installation", false)).status).toBe(403);
  });

  it("another org's workspace, a second install and an ended session store nothing", async () => {
    const [a, b] = await pair();
    expect(await callback(await begun(a), a.team)).toBe("?slack=installed");
    expect(await callback(await begun(b), a.team)).toBe("?error=slack_team_taken");
    expect(await rowsOf(b)).toEqual([]);
    const again = await call(a, "POST", "/v1/chat/slack/install");
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe("slack_already_installed");
    const late = await begun(b);
    await pgx.admin.execute(
      sql`update sessions set revoked_at = clock_timestamp() where id = ${b.session}::uuid`,
    );
    expect(await callback(late, b.team)).toBe("?error=account_locked");
    expect(await rowsOf(b)).toEqual([]);
  });

  it("revoke: the session's org only, idempotent; the org can install again", async () => {
    const [a, b] = await pair();
    expect(await callback(await begun(a), a.team)).toBe("?slack=installed");
    expect(await callback(await begun(b), b.team)).toBe("?slack=installed");
    for (let i = 0; i < 2; i++) {
      const r = await call(a, "DELETE", "/v1/chat/slack/installation");
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ installation: null });
    }
    expect(await read(a)).toBeNull();
    expect(await rowsOf(a)).toEqual([]);
    expect(await read(b)).toMatchObject({ team_id: b.team });
    const [secrets] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from slack_installation_secrets where org_id = ${a.t.org}::uuid`,
    );
    expect(secrets?.n).toBe(0);
    expect(await callback(await begun(a), a.team)).toBe("?slack=installed");
    expect(fetched).toBe(3);
  });
});
