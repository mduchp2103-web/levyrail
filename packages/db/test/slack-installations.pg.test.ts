// REAL POSTGRES: migration 0087 (f2 spec §6; issue #947: the Slack workspace an org installed
// the app into, and its sealed bot token) under role levyrail_app. Every case makes its own two
// tenants (A, B), each with its own user and a second user; each tenant has its own sites.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  SlackInstallationInvalid,
  confirmChatIdentity,
  installSlackWorkspace,
  listChatIdentities,
  redeemChatLinkCode,
  revokeSlackInstallation,
  slackInstallationFor,
  slackInstallationSecretFor,
  slackInstallations,
  startChatLink,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

interface Signed extends DelegatedTenant {
  owner: string;
  second: string;
  person: string;
}

describePg("Slack installations (0087, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const signed = async (name: string): Promise<Signed> => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    const [u] = await admin<{ id: string; person: string }>(
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`${name.toLowerCase()}@example.com`}) returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${t.org}::uuid, ${`${name} owner`}, p.id from p
          returning id, person_id as person`,
    );
    const [v] = await admin<{ id: string }>(
      sql`insert into users (id, org_id, display_name) values (gen_random_uuid(), ${t.org}::uuid, 'Second') returning id`,
    );
    if (u === undefined || v === undefined) throw new Error("no user");
    return { ...t, owner: u.id, second: v.id, person: u.person };
  };
  /** Two tenants and two workspace ids nobody else uses. */
  const pair = async (): Promise<[Signed, Signed, string, string]> => {
    const k = String(++n);
    return [await signed(`SlA${k}`), await signed(`SlB${k}`), `T0A${k}`, `T0B${k}`];
  };
  const sealed = (fill: number) => ({
    keyId: "k1",
    nonce: new Uint8Array(12).fill(fill),
    ciphertext: new Uint8Array(40).fill(fill),
  });
  const uuid = async () => (await admin<{ id: string }>(sql`select gen_random_uuid() as id`))[0]?.id ?? ""; // prettier-ignore
  const install = async (t: Signed, teamId: string, fill = 1, userId = t.owner) => {
    const id = await uuid();
    return {
      id,
      outcome: await installSlackWorkspace(app, t.org, {
        id,
        userId,
        teamId,
        sealed: sealed(fill),
      }),
    };
  };
  const live = (t: Signed) => withOrg(app, t.org, (tx) => slackInstallationFor(tx, t.org));
  const secret = (t: Signed) => withOrg(app, t.org, (tx) => slackInstallationSecretFor(tx));
  const counts = async () =>
    (
      await admin<{ i: string; s: string }>(
        sql`select (select count(*) from slack_installations)::text as i,
                   (select count(*) from slack_installation_secrets)::text as s`,
      )
    )[0];
  /** Erases the account of `person` for real; the counts by name. */
  const erase = async (person: string, request: string) => {
    const res = await pgx.adminPool.query<Record<string, unknown>>("select * from erase_account($1::uuid, 'operator one', $2, false)", [person, request]); // prettier-ignore
    return Object.fromEntries(
      res.rows.map((r) => Object.values(r)).map(([k, v]) => [String(k), Number(v)]),
    );
  };
  /**
   * A Slack identity of `userId`, linked through the real functions: the provider account is
   * `<team>:<user>` and the destination a direct-message conversation of its own.
   */
  const identity = async (t: Signed, userId: string, externalId: string, confirm: boolean) => {
    const codeHmac = hex(`slack-code:${String(++n)}`);
    const destination = `D0LINK${String(n).padStart(4, "0")}`;
    await withOrg(app, t.org, (tx) =>
      startChatLink(tx, { userId, provider: "slack", codeHmac, ttlSeconds: 600 }),
    );
    expect(
      await redeemChatLinkCode(app, {
        provider: "slack",
        externalId,
        destination,
        destinationLabel: "someone",
        codeHmac,
      }),
    ).toBe("pending");
    const mine = await withOrg(app, t.org, (tx) => listChatIdentities(tx, { userId }));
    const id = mine.find((i) => i.destination === destination && i.state === "pending")?.id ?? "";
    if (confirm) {
      expect(
        await withOrg(app, t.org, (tx) => confirmChatIdentity(tx, { userId, identityId: id })),
      ).toBe("live");
    }
    return id;
  };
  /** An identity written as the owner: one the link itself would not make. */
  const planted = async (
    t: Signed,
    userId: string,
    provider: string,
    externalId: string,
    isLive: boolean,
  ) => {
    const [r] = await admin<{ id: string }>(
      sql`insert into chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${userId}::uuid, ${provider}, ${externalId}, ${`D0PLANT${String(++n).padStart(4, "0")}`}, 'someone', 'pending', clock_timestamp())
          returning id`,
    );
    if (r === undefined) throw new Error("no identity");
    if (isLive) await admin(sql`update chat_identities set state = 'live', confirmed_at = clock_timestamp() where id = ${r.id}::uuid`); // prettier-ignore
    return r.id;
  };
  const states = (ids: string[]) =>
    Promise.all(
      ids.map(async (id) => {
        const [r] = await admin<{ state: string; revoked: boolean }>(
          sql`select state, revoked_at is not null as revoked from chat_identities where id = ${id}::uuid`,
        );
        return r;
      }),
    );

  it("an install writes the row and the sealed token for its org; the other tenant sees neither", async () => {
    const [a, b, ta] = await pair();
    const before = await counts();
    const { id, outcome } = await install(a, ta, 7);
    expect(outcome).toBe("installed");
    const row = await live(a);
    expect(row).toMatchObject({
      id,
      orgId: a.org,
      teamId: ta,
      credentialRef: `slack-installation/${id}`,
      installedByUserId: a.owner,
      revokedAt: null,
    });
    const s = await secret(a);
    expect(s).toMatchObject({ installationId: id, orgId: a.org, teamId: ta });
    expect(s?.sealed.keyId).toBe("k1");
    expect(Buffer.from(s?.sealed.nonce ?? []).equals(Buffer.alloc(12, 7))).toBe(true);
    expect(Buffer.from(s?.sealed.ciphertext ?? []).equals(Buffer.alloc(40, 7))).toBe(true);
    const after = await counts();
    expect(Number(after?.i) - Number(before?.i)).toBe(1);
    expect(Number(after?.s) - Number(before?.s)).toBe(1);

    // B: no row by RLS, no secret, and not through A's org id either.
    expect(await live(b)).toBeNull();
    expect(await secret(b)).toBeNull();
    expect(await withOrg(app, b.org, (tx) => slackInstallationFor(tx, a.org))).toBeNull();
    expect(await withOrg(app, b.org, (tx) => tx.select().from(slackInstallations))).toEqual([]);
    // No org in the session: nothing.
    expect(await slackInstallationSecretFor(app)).toBeNull();
    expect(await app.select().from(slackInstallations)).toEqual([]);
  });

  it("one live installation per org and one per workspace over all orgs; nothing is written on a refusal", async () => {
    const [a, b, ta, tb] = await pair();
    expect((await install(a, ta)).outcome).toBe("installed");
    const before = await counts();
    // The org has one: the same workspace again or another one.
    expect((await install(a, ta, 2)).outcome).toBe("org_has_installation");
    expect((await install(a, tb, 2)).outcome).toBe("org_has_installation");
    // Another org cannot take A's workspace.
    expect((await install(b, ta, 3)).outcome).toBe("team_taken");
    expect(await counts()).toEqual(before);
    expect(await live(b)).toBeNull();
    expect(await secret(b)).toBeNull();
    // B installs its own; A's token is still A's.
    expect((await install(b, tb, 4)).outcome).toBe("installed");
    expect(Buffer.from((await secret(a))?.sealed.nonce ?? []).equals(Buffer.alloc(12, 1))).toBe(true); // prettier-ignore
    expect(Buffer.from((await secret(b))?.sealed.nonce ?? []).equals(Buffer.alloc(12, 4))).toBe(true); // prettier-ignore
  });

  it("two orgs install the same workspace at once: exactly one wins", async () => {
    const [a, b, ta] = await pair();
    const got = await Promise.all([install(a, ta, 1), install(b, ta, 2)]);
    expect(got.map((g) => g.outcome).sort()).toEqual(["installed", "team_taken"]);
    const [r] = await admin<{ n: string }>(
      sql`select count(*)::text as n from slack_installations where team_id = ${ta} and revoked_at is null`,
    );
    expect(r?.n).toBe("1");
  });

  it("the actor is a user of the session's org; a bad team id or token size is refused", async () => {
    const [a, b, ta] = await pair();
    const before = await counts();
    await expect(install(a, ta, 1, b.owner)).rejects.toMatchObject({ code: "forbidden" });
    await expect(install(a, "t0lower")).rejects.toBeInstanceOf(SlackInstallationInvalid);
    await expect(install(a, "T1")).rejects.toBeInstanceOf(SlackInstallationInvalid);
    await expect(install(a, `T${"A".repeat(21)}`)).rejects.toBeInstanceOf(SlackInstallationInvalid);
    await expect(install(a, "T0AB:U1")).rejects.toBeInstanceOf(SlackInstallationInvalid);
    await expect(
      installSlackWorkspace(app, a.org, {
        id: await uuid(),
        userId: a.owner,
        teamId: ta,
        sealed: { ...sealed(1), ciphertext: new Uint8Array(16) },
      }),
    ).rejects.toBeInstanceOf(SlackInstallationInvalid);
    expect(await counts()).toEqual(before);
    // Without an org in the session the function refuses.
    await expectDbError(
      app.execute(
        sql`select install_slack_workspace(${a.owner}::uuid, gen_random_uuid(), ${ta}, 'k1', ${Buffer.alloc(12)}::bytea, ${Buffer.alloc(40)}::bytea)`,
      ),
      /no organization in this session/,
    );
  });

  it("revoke: the token is deleted, the row stays, a second revoke changes nothing, and the org may install again", async () => {
    const [a, b, ta, tb] = await pair();
    const { id } = await install(a, ta);
    expect((await install(b, tb)).outcome).toBe("installed");
    // B cannot revoke A's installation, nor can A with B's user.
    await expect(
      revokeSlackInstallation(app, b.org, { userId: b.owner, installationId: id }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      revokeSlackInstallation(app, a.org, { userId: b.owner, installationId: id }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect((await live(a))?.id).toBe(id);
    expect(await secret(a)).not.toBeNull();

    const r1 = await revokeSlackInstallation(app, a.org, { userId: a.second, installationId: id });
    expect(r1.revokedAt).toBeInstanceOf(Date);
    expect(r1).toMatchObject({ id, orgId: a.org, teamId: ta });
    expect(await live(a)).toBeNull();
    expect(await secret(a)).toBeNull();
    const [row] = await admin<{ by: string; n: string }>(
      sql`select revoked_by_user_id as by,
                 (select count(*) from slack_installation_secrets where installation_id = ${id}::uuid)::text as n
            from slack_installations where id = ${id}::uuid`,
    );
    expect(row).toEqual({ by: a.second, n: "0" });
    const r2 = await revokeSlackInstallation(app, a.org, { userId: a.owner, installationId: id });
    expect(r2.revokedAt?.getTime()).toBe(r1.revokedAt?.getTime());
    // B's installation and token are untouched.
    expect((await live(b))?.teamId).toBe(tb);
    expect(await secret(b)).not.toBeNull();
    // A installs again (a new row); the freed workspace may go to anyone.
    const again = await install(a, ta, 9);
    expect(again.outcome).toBe("installed");
    expect(again.id).not.toBe(id);
    expect((await live(a))?.id).toBe(again.id);
  });

  it("revoke also revokes the org's pending and live Slack identities of that workspace, and only those", async () => {
    const [a, b, ta, tb] = await pair();
    const { id } = await install(a, ta);
    expect((await install(b, tb)).outcome).toBe("installed");
    const aLive = await identity(a, a.owner, `${ta}:U0LIVE`, true);
    const aPending = await identity(a, a.second, `${ta}:U0PEND`, false);
    // Not of this workspace, not of this provider, not of this org.
    const aOtherTeam = await planted(a, a.second, "slack", `${tb}9:U0OTHER`, false);
    const aTelegram = await planted(a, a.owner, "telegram", `${ta}:U0LIVE`, false);
    const bLive = await planted(b, b.owner, "slack", `${ta}:U0BLIVE`, true);
    const ids = [aLive, aPending, aOtherTeam, aTelegram, bLive];

    await revokeSlackInstallation(app, a.org, { userId: a.owner, installationId: id });
    expect(await states(ids)).toEqual([
      { state: "revoked", revoked: true },
      { state: "revoked", revoked: true },
      { state: "pending", revoked: false },
      { state: "pending", revoked: false },
      { state: "live", revoked: false },
    ]);
  });

  it("the row is guarded: no delete, no truncate, no change but the revoke of a live row by a user of its org", async () => {
    const [a, b, ta, tb] = await pair();
    const { id } = await install(a, ta);
    const upd = (set: ReturnType<typeof sql>) =>
      admin(sql`update slack_installations set ${set} where id = ${id}::uuid`);
    await expectDbError(admin(sql`delete from slack_installations where id = ${id}::uuid`), /never deleted/); // prettier-ignore
    await expectDbError(admin(sql`truncate slack_installations cascade`), /append-only/);
    await expectDbError(upd(sql`team_id = ${tb}`), /the only change is the revoke/);
    await expectDbError(upd(sql`org_id = ${b.org}::uuid`), /the only change is the revoke/);
    await expectDbError(upd(sql`installed_at = installed_at - interval '1 day'`), /the only change is the revoke/); // prettier-ignore
    await expectDbError(
      upd(sql`revoked_at = clock_timestamp(), revoked_by_user_id = ${b.owner}::uuid`),
      /cross-tenant reference: revoked_by_user_id/,
    );
    await expectDbError(
      upd(
        sql`revoked_at = clock_timestamp(), revoked_by_user_id = ${a.owner}::uuid, team_id = ${tb}`,
      ),
      /the only change is the revoke/,
    );
    // A new row is live, by a user of its org, with its own ref.
    const ins = (
      org: string,
      user: string,
      ref: ReturnType<typeof sql>,
      revoked = sql`null, null`,
    ) =>
      admin(
        sql`insert into slack_installations (id, org_id, team_id, credential_ref, installed_by_user_id, installed_at, revoked_at, revoked_by_user_id)
            select x.id, ${org}::uuid, ${tb}, ${ref}, ${user}::uuid, clock_timestamp(), ${revoked}
              from (select gen_random_uuid() as id) x`,
      );
    const own = sql`'slack-installation/' || x.id::text`;
    await expectDbError(ins(b.org, a.owner, own), /cross-tenant reference: installed_by_user_id/);
    await expectDbError(
      ins(b.org, b.owner, sql`'connector/' || x.id::text`),
      /slack_installations_ref/,
    );
    await expectDbError(
      ins(b.org, b.owner, own, sql`clock_timestamp(), ${b.owner}::uuid`),
      /a new installation is live/,
    );
    // A revoked row never changes again.
    await revokeSlackInstallation(app, a.org, { userId: a.owner, installationId: id });
    await expectDbError(
      upd(sql`revoked_at = null, revoked_by_user_id = null`),
      /the only change is the revoke/,
    );
    await expectDbError(
      upd(sql`revoked_at = clock_timestamp(), revoked_by_user_id = ${a.second}::uuid`),
      /the only change is the revoke/,
    );
    expect(await live(a)).toBeNull();
    // The token's org is its installation's org (the revoked row has no token any more).
    await expectDbError(
      admin(
        sql`insert into slack_installation_secrets (installation_id, org_id, key_id, nonce, ciphertext)
            values (${id}::uuid, ${b.org}::uuid, 'k1', ${Buffer.alloc(12)}::bytea, ${Buffer.alloc(40)}::bytea)`,
      ),
      /cross-tenant reference/,
    );
  });

  it("the tenant role writes neither table and never reads a token directly", async () => {
    const [a, , ta] = await pair();
    const { id } = await install(a, ta);
    const inOrg = (q: ReturnType<typeof sql>) => withOrg(app, a.org, (tx) => tx.execute(q));
    await expectDbError(inOrg(sql`select * from slack_installation_secrets`), /permission denied/);
    await expectDbError(inOrg(sql`delete from slack_installation_secrets`), /permission denied/);
    await expectDbError(
      inOrg(
        sql`update slack_installations set revoked_at = clock_timestamp(), revoked_by_user_id = ${a.owner}::uuid where id = ${id}::uuid`,
      ),
      /permission denied/,
    );
    await expectDbError(
      inOrg(
        sql`insert into slack_installations (id, org_id, team_id, credential_ref, installed_by_user_id, installed_at)
            select x.id, ${a.org}::uuid, 'T0FORGED', 'slack-installation/' || x.id::text, ${a.owner}::uuid, clock_timestamp()
              from (select gen_random_uuid() as id) x`,
      ),
      /permission denied/,
    );
    await expectDbError(
      inOrg(sql`select slack_erased_team(gen_random_uuid())`),
      /permission denied/,
    );
    const granted = await admin<{ f: string; r: string }>(
      sql`select p.oid::regprocedure::text as f, r.rolname as r from pg_proc p
            join pg_roles r on has_function_privilege(r.oid, p.oid, 'execute')
           where p.proname in ('install_slack_workspace', 'revoke_slack_installation', 'slack_installation_secret_for',
                               'slack_erased_team', 'guard_slack_installation')
             and r.rolname like 'levyrail%' order by 1, 2`,
    );
    expect(granted).toEqual([
      { f: "install_slack_workspace(uuid,uuid,text,text,bytea,bytea)", r: "levyrail_app" },
      { f: "install_slack_workspace(uuid,uuid,text,text,bytea,bytea)", r: "levyrail_worker" },
      { f: "revoke_slack_installation(uuid,uuid)", r: "levyrail_app" },
      { f: "revoke_slack_installation(uuid,uuid)", r: "levyrail_worker" },
      { f: "slack_installation_secret_for()", r: "levyrail_app" },
      { f: "slack_installation_secret_for()", r: "levyrail_worker" },
    ]);
    const table = await admin<{ t: string; r: string; p: string }>(
      sql`select table_name as t, grantee as r, privilege_type as p from information_schema.role_table_grants
           where table_name in ('slack_installations', 'slack_installation_secrets') and grantee like 'levyrail%' order by 1, 2, 3`,
    );
    expect(table).toEqual([{ t: "slack_installations", r: "levyrail_app", p: "SELECT" }]);
  });

  it("erasing an account revokes its installations, deletes the tokens and replaces the workspace id; the other tenant keeps all", async () => {
    const [a, b, ta, tb] = await pair();
    const first = await install(a, ta);
    await revokeSlackInstallation(app, a.org, { userId: a.second, installationId: first.id });
    const second = await install(a, `${ta}X`, 5);
    expect((await install(b, tb, 6)).outcome).toBe("installed");

    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [a.org]); // prettier-ignore
    expect(await erase(a.person, "request #1")).toMatchObject({
      slack_installation_secrets_deleted: 1,
      slack_installations_closed: 2,
    });
    const erased = (id: string) => `T${id.replaceAll("-", "").slice(0, 20).toUpperCase()}`;
    const rows = await admin<{ id: string; team_id: string; revoked: boolean; by: string }>(
      sql`select id, team_id, revoked_at is not null as revoked, revoked_by_user_id as by
            from slack_installations where org_id = ${a.org}::uuid order by installed_at`,
    );
    expect(rows).toEqual([
      { id: first.id, team_id: erased(first.id), revoked: true, by: a.second },
      { id: second.id, team_id: erased(second.id), revoked: true, by: a.owner },
    ]);
    const [left] = await admin<{ n: string }>(
      sql`select count(*)::text as n from slack_installation_secrets where org_id = ${a.org}::uuid`,
    );
    expect(left?.n).toBe("0");
    // B is untouched and can now take the workspace A had.
    expect((await live(b))?.teamId).toBe(tb);
    expect(Buffer.from((await secret(b))?.sealed.nonce ?? []).equals(Buffer.alloc(12, 6))).toBe(true); // prettier-ignore
    await revokeSlackInstallation(app, b.org, { userId: b.owner, installationId: (await live(b))?.id ?? "" }); // prettier-ignore
    expect((await install(b, `${ta}X`, 8)).outcome).toBe("installed");
    // A's erased rows did not move when B took the workspace.
    expect(
      await admin(sql`select id from slack_installations where org_id = ${a.org}::uuid and (revoked_at is null or team_id !~ '^T[0-9A-F]{20}$')`), // prettier-ignore
    ).toEqual([]);
  });
});
