// REAL POSTGRES: migration 0088 (f2 spec §2, §4, §6; issue #947: a Slack account links and
// presses only inside its org's own installation) under role levyrail_app. Two tenants (A, B),
// two users each, each with its own Slack workspace.
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  approvalPrompts,
  confirmChatIdentity,
  installSlackWorkspace,
  listChatIdentities,
  proposeGenericAction,
  redeemChatLinkCode,
  resolveChatPress,
  revokeSlackInstallation,
  slackInstallationFor,
  startChatLink,
  users,
  withOrg,
  writeNotificationSettings,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
const registry = createRegistry([httpRequestAdapter]);
const HOUR = 3_600_000;
const TEAM = { A: "T0TEAMA", B: "T0TEAMB" } as const;

describePg("Slack link and press inside the org's installation (0088, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant & { second: string }>;
  let n = 0;

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const install = async (k: K, teamId: string = TEAM[k]) =>
    installSlackWorkspace(app, ten[k].org, {
      id: crypto.randomUUID(),
      userId: ten[k].user,
      teamId,
      sealed: { keyId: "k1", nonce: new Uint8Array(12), ciphertext: new Uint8Array(40) },
    });
  const uninstall = async (k: K) => {
    const row = await withOrg(app, ten[k].org, (tx) => slackInstallationFor(tx, ten[k].org));
    if (row === null) throw new Error("no installation");
    await revokeSlackInstallation(app, ten[k].org, { userId: ten[k].user, installationId: row.id });
  };
  const code = async (k: K, userId: string, provider: "slack" | "telegram" = "slack") => {
    const codeHmac = hex(`slack-link:${String(++n)}`);
    await withOrg(app, ten[k].org, (tx) =>
      startChatLink(tx, { userId, provider, codeHmac, ttlSeconds: 600 }),
    );
    return codeHmac;
  };
  const dm = () => `D0DM${String(++n).padStart(6, "0")}`;
  const redeem = (codeHmac: string, externalId: string, destination = dm()) =>
    redeemChatLinkCode(app, {
      provider: "slack",
      externalId,
      destination,
      destinationLabel: "someone",
      codeHmac,
    });
  const identities = (k: K, userId: string) =>
    withOrg(app, ten[k].org, (tx) => listChatIdentities(tx, { userId }));
  const wrong = async () =>
    Number(
      (await admin<{ n: string }>(sql`select coalesce(sum(wrong), 0)::text as n from chat_link_throttle where scope = 'global:slack'`))[0]?.n, // prettier-ignore
    );
  const emptyThrottle = () => pgx.admin.execute(sql`delete from chat_link_throttle`);
  const usedCodes = async (codeHmac: string) =>
    (await admin<{ used: boolean }>(sql`select used_at is not null as used from chat_link_codes where code_hmac = ${codeHmac}`))[0]?.used; // prettier-ignore
  /** Runs `during` while another session holds the row lock of `lockSql`. */
  const held = async (lockSql: string, params: unknown[], during: () => Promise<void>) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query(lockSql, params);
      await during();
      await c.query("commit");
    } finally {
      c.release();
    }
  };
  /** Whether `p` ended within `ms`. */
  const settled = (p: Promise<unknown> | undefined, ms: number) =>
    Promise.race([
      (p ?? Promise.resolve()).then(() => true),
      new Promise<boolean>((r) => {
        setTimeout(() => {
          r(false);
        }, ms);
      }),
    ]);
  /** A live Slack identity of `userId`, linked through the real functions. */
  const linked = async (k: K, userId: string, externalId: string) => {
    const destination = dm();
    expect(await redeem(await code(k, userId), externalId, destination)).toBe("pending");
    const id = (await identities(k, userId)).find((i) => i.destination === destination)?.id ?? "";
    expect(
      await withOrg(app, ten[k].org, (tx) => confirmChatIdentity(tx, { userId, identityId: id })),
    ).toBe("live");
    return id;
  };
  /** A live Slack identity written as the owner: one the link itself would not make. */
  const planted = async (k: K, userId: string, externalId: string) => {
    const [r] = await admin<{ id: string }>(
      sql`insert into chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at)
          values (gen_random_uuid(), ${ten[k].org}::uuid, ${userId}::uuid, 'slack', ${externalId}, ${dm()}, 'someone', 'pending', clock_timestamp())
          returning id`,
    );
    if (r === undefined) throw new Error("no identity");
    await admin(sql`update chat_identities set state = 'live', confirmed_at = clock_timestamp() where id = ${r.id}::uuid`); // prettier-ignore
    return r.id;
  };
  /** A pending action of tenant k with buttons; the prompt of `identityId`. */
  const prompt = async (k: K, identityId: string) => {
    const now = new Date();
    const actionId = await withOrg(app, ten[k].org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: ten[k].org, agentId: ten[k].agent },
        {
          idempotencyKey: `sl-${String(++n)}`,
          type: "http.request",
          payload: {
            method: "POST",
            url: `https://api.example.com/v1/orders/${String(n)}`,
            summary: "Create an order",
          },
          estimate: { amount_micros: "1000", currency: "USD" },
          expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: ten[k].keys[0],
          chatButtons: true,
        },
        now,
      ),
    ).then((p) => p.actionId);
    const rows = await pgx.admin
      .select()
      .from(approvalPrompts)
      .where(sql`${approvalPrompts.actionId} = ${actionId}`);
    const p = rows.find((x) => x.identityId === identityId);
    if (p === undefined) throw new Error("no prompt");
    return { actionId, promptId: p.id };
  };
  const resolve = (
    promptId: string,
    externalId: string,
    provider: "slack" | "telegram" = "slack",
  ) => resolveChatPress(app, { promptId, provider, externalId });
  const refusals = async (k: K) =>
    Number(
      (await admin<{ n: string }>(sql`select coalesce(sum(refused), 0)::text as n from chat_press_refusals where org_id = ${ten[k].org}::uuid`))[0]?.n, // prettier-ignore
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const t = await delegatedTenant(pgx, `Sp${k}`, 1_000_000_000n);
      const [u] = await pgx.admin
        .insert(users)
        .values({ orgId: t.org, displayName: "Second" })
        .returning();
      ten[k] = { ...t, second: u?.id ?? "" };
      expect(await install(k)).toBe("installed");
      await withOrg(app, t.org, (tx) =>
        writeNotificationSettings(tx, {
          userId: t.user,
          chatEnabled: true,
          chatCeiling: null,
          destinations: [],
        }),
      );
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("a Slack code links from its org's own workspace; from another workspace it is invalid, counted, and not used up", async () => {
    await emptyThrottle();
    const c = await code("A", ten.A.second);
    // B's workspace (a live installation, of another org) and a workspace nobody installed.
    expect(await redeem(c, `${TEAM.B}:U0MALLORY`)).toBe("invalid");
    expect(await redeem(c, "T0NOBODY:U0MALLORY")).toBe("invalid");
    expect(await wrong()).toBe(2);
    expect(await usedCodes(c)).toBe(false);
    expect(await identities("A", ten.A.second)).toEqual([]);
    expect(await identities("B", ten.B.user)).toEqual([]);
    // The same code still works from A's workspace, once.
    const destination = dm();
    expect(await redeem(c, `${TEAM.A}:U0SECOND`, destination)).toBe("pending");
    expect(await usedCodes(c)).toBe(true);
    expect(await redeem(c, `${TEAM.A}:U0SECOND`)).toBe("invalid");
    expect(await identities("A", ten.A.second)).toMatchObject([
      { provider: "slack", destination, state: "pending" },
    ]);
    const [row] = await admin<{ org_id: string; external_id: string }>(
      sql`select org_id, external_id from chat_identities where destination = ${destination}`,
    );
    expect(row).toEqual({ org_id: ten.A.org, external_id: `${TEAM.A}:U0SECOND` });
    // B sees nothing of it.
    expect(await withOrg(app, ten.B.org, (tx) => listChatIdentities(tx, { userId: ten.A.second }))).toEqual([]); // prettier-ignore
    await emptyThrottle();
  });

  it("two redeems of one code that wait on its row link exactly one", async () => {
    await emptyThrottle();
    const c = await code("A", ten.A.second);
    const both: Promise<string[]>[] = [];
    await held("select 1 from chat_link_codes where code_hmac = $1 for update", [c], async () => {
      both.push(Promise.all([redeem(c, `${TEAM.A}:U0TWIN1`), redeem(c, `${TEAM.A}:U0TWIN2`)]));
      expect(await settled(both[0], 400)).toBe(false);
    });
    expect((await both[0])?.sort()).toEqual(["invalid", "pending"]);
    const [r] = await admin<{ n: string }>(
      sql`select count(*)::text as n from chat_identities where org_id = ${ten.A.org}::uuid and external_id like ${`${TEAM.A}:U0TWIN%`}`,
    );
    expect(r?.n).toBe("1");
    await emptyThrottle();
  });

  it("wrong-workspace attempts are throttled like wrong codes: the sixth of one account answers nothing", async () => {
    await emptyThrottle();
    const c = await code("B", ten.B.second);
    for (let i = 0; i < 5; i++) expect(await redeem(c, `${TEAM.A}:U0EVE`)).toBe("invalid");
    expect(await redeem(c, `${TEAM.A}:U0EVE`)).toBe("throttled");
    expect(await wrong()).toBe(5);
    expect(await usedCodes(c)).toBe(false);
    // Another account, of B's own workspace, still links with it.
    expect(await redeem(c, `${TEAM.B}:U0BSECOND`)).toBe("pending");
    await emptyThrottle();
  });

  it("a Slack account is <team>:<user> and its destination a direct message; Telegram is as before", async () => {
    await emptyThrottle();
    const c = await code("A", ten.A.second);
    const shape = /a Slack account is <team>:<user>/;
    for (const externalId of [
      "U0SECOND",
      `${TEAM.A}:`,
      `${TEAM.A}:B0BOT`,
      `${TEAM.A}:U0A:U0B`,
      `t0teama:U0SECOND`,
      `${TEAM.A}:U0SECOND `,
    ])
      // prettier-ignore
      await expectDbError(redeem(c, externalId), shape);
    for (const destination of [
      "C0CHANNEL1",
      "G0GROUP001",
      `${TEAM.A}:U0SECOND`,
      "D0",
      "d0dm000001",
    ])
      await expectDbError(redeem(c, `${TEAM.A}:U0SECOND`, destination), shape);
    expect(await wrong()).toBe(0);
    expect(await usedCodes(c)).toBe(false);
    // A Telegram code and account are untouched by the Slack rules.
    const tg = await code("A", ten.A.second, "telegram");
    expect(
      await redeemChatLinkCode(app, {
        provider: "telegram",
        externalId: "424242",
        destination: "424242",
        destinationLabel: "@second",
        codeHmac: tg,
      }),
    ).toBe("pending");
  });

  it("no installation, no link: a revoked workspace refuses the code, a new installation accepts it", async () => {
    await emptyThrottle();
    await uninstall("B");
    const c = await code("B", ten.B.user);
    expect(await redeem(c, `${TEAM.B}:U0BOWNER`)).toBe("invalid");
    expect(await usedCodes(c)).toBe(false);
    expect(await wrong()).toBe(1);
    expect(await install("B")).toBe("installed");
    expect(await redeem(c, `${TEAM.B}:U0BOWNER`)).toBe("pending");
    await emptyThrottle();
  });

  it("a link waits for a change of its installation that is under way, so a revoke never misses its identity", async () => {
    const c = await code("B", ten.B.second);
    const link: Promise<string>[] = [];
    await held(
      "select 1 from slack_installations where org_id = $1 and revoked_at is null for update",
      [ten.B.org],
      async () => {
        link.push(redeem(c, `${TEAM.B}:U0WAITS`));
        expect(await settled(link[0], 400)).toBe(false);
      },
    );
    expect(await link[0]).toBe("pending");
  });

  it("a Slack press resolves only for the prompt's own live identity inside the org's live installation", async () => {
    const mine = `${TEAM.A}:U0AOWNER`;
    const id = await linked("A", ten.A.user, mine);
    const { actionId, promptId } = await prompt("A", id);
    const before = await refusals("A");
    expect(await resolve(promptId, mine)).toEqual({ orgId: ten.A.org, userId: ten.A.user, actionId }); // prettier-ignore
    expect(await refusals("A")).toBe(before);
    // Another account of the workspace, the same user id in B's workspace, the same account as
    // a Telegram press: nothing, each counted for A.
    expect(await resolve(promptId, `${TEAM.A}:U0OTHER`)).toBeNull();
    expect(await resolve(promptId, `${TEAM.B}:U0AOWNER`)).toBeNull();
    expect(await resolve(promptId, mine, "telegram")).toBeNull();
    expect(await refusals("A")).toBe(before + 3);
    expect(await refusals("B")).toBe(0);

    // A live identity of A whose workspace is B's installation, not A's: its press is nothing.
    const foreign = `${TEAM.B}:U0PLANTED`;
    const plantedId = await planted("A", ten.A.second, foreign);
    const other = await prompt("A", plantedId);
    expect(await resolve(other.promptId, foreign)).toBeNull();
    expect(await refusals("A")).toBe(before + 4);

    // The installation is revoked: the identity dies with it and the old prompt resolves nothing.
    await uninstall("A");
    expect(await resolve(promptId, mine)).toBeNull();
    expect(await refusals("A")).toBe(before + 5);
    expect((await identities("A", ten.A.user)).find((i) => i.id === id)?.state).toBe("revoked");
    // A live identity that outlived its installation (written as the owner; the revoke leaves
    // none) decides nothing while only the revoked installation exists.
    const ghost = `${TEAM.A}:U0GHOST`;
    const ghostId = await planted("A", ten.A.user, ghost);
    const late = await prompt("A", ghostId);
    expect(await resolve(late.promptId, ghost)).toBeNull();
    expect(await refusals("A")).toBe(before + 6);
    expect(await install("A")).toBe("installed");
    expect(await resolve(late.promptId, ghost)).toMatchObject({ orgId: ten.A.org, userId: ten.A.user }); // prettier-ignore
    // A new installation does not bring the revoked identity back.
    expect(await resolve(promptId, mine)).toBeNull();
  });
});
