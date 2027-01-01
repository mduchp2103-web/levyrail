// REAL POSTGRES: linking a chat account (migration 0074, f2 spec §2 and §8 test 2) under role
// levyrail_app. Two tenants, two users each.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  chatIdentities,
  chatLinkCodes,
  confirmChatIdentity,
  installSlackWorkspace,
  listChatIdentities,
  redeemChatLinkCode,
  revokeChatIdentity,
  startChatLink,
  users,
  withOrg,
} from "../src/index.js";
import { type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";

describePg("chat link codes and identities (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { second: string }>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 1, org));
      const [u] = await pgx.admin
        .insert(users)
        .values({ orgId: org, displayName: "Second" })
        .returning();
      ten[k] = { ...t, second: u?.id ?? "" };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const code = () => hex(`code:${String(++n)}`);
  const start = (k: K, userId: string, codeHmac: string, ttlSeconds = 600, provider = "telegram") =>
    withOrg(app, ten[k].org, (tx) =>
      startChatLink(tx, { userId, provider: provider as "telegram", codeHmac, ttlSeconds }),
    );
  const redeem = (codeHmac: string, externalId: string, provider = "telegram") =>
    redeemChatLinkCode(app, {
      provider: provider as "telegram",
      externalId,
      destination: `chat-${externalId}`,
      destinationLabel: `@handle_${externalId}`,
      codeHmac,
    });
  const list = (k: K, userId: string) =>
    withOrg(app, ten[k].org, (tx) => listChatIdentities(tx, { userId }));
  const confirm = (k: K, userId: string, identityId: string) =>
    withOrg(app, ten[k].org, (tx) => confirmChatIdentity(tx, { userId, identityId }));
  const revoke = (k: K, userId: string, identityId: string) =>
    withOrg(app, ten[k].org, (tx) => revokeChatIdentity(tx, { userId, identityId }));
  /** A pending identity of `userId` for the provider account `externalId`. */
  const pending = async (k: K, userId: string, externalId: string) => {
    const c = code();
    expect(await start(k, userId, c)).not.toBe("too_many_open");
    expect(await redeem(c, externalId)).toBe("pending");
    const mine = (await list(k, userId)).filter((i) => i.state === "pending");
    return mine[0]?.id ?? "";
  };
  const emptyThrottle = () => pgx.admin.execute(sql`delete from chat_link_throttle`);

  it("a code links once: pending in the chat, live only after its user confirms it; B sees nothing", async () => {
    const c = code();
    const started = await start("A", ten.A.user, c);
    if (started === "too_many_open") throw new Error("unexpected");
    const [stored] = await pgx.admin.select().from(chatLinkCodes);
    expect(stored).toMatchObject({ orgId: ten.A.org, userId: ten.A.user, codeHmac: c });
    expect(started.expiresAt).toEqual(stored?.expiresAt);
    expect(started.expiresAt.getTime() - (stored?.createdAt.getTime() ?? 0)).toBe(600_000);

    expect(await redeem(c, "1001")).toBe("pending");
    // Single use: the same code again is a wrong code, and no second identity appears.
    expect(await redeem(c, "1001")).toBe("invalid");
    expect(await redeem(c, "1002")).toBe("invalid");
    const mine = await list("A", ten.A.user);
    expect(mine).toMatchObject([
      { provider: "telegram", destinationLabel: "@handle_1001", state: "pending", revokedAt: null },
    ]);
    const id = mine[0]?.id ?? "";
    // Not this user's, not this org's, unknown: one answer, nothing changes.
    expect(await confirm("A", ten.A.second, id)).toBe("not_found");
    expect(await confirm("B", ten.B.user, id)).toBe("not_found");
    expect(await confirm("B", ten.A.user, id)).toBe("not_found");
    expect(await confirm("A", ten.A.user, crypto.randomUUID())).toBe("not_found");
    expect((await list("A", ten.A.user))[0]?.state).toBe("pending");

    expect(await confirm("A", ten.A.user, id)).toBe("live");
    expect(await confirm("A", ten.A.user, id)).toBe("not_found"); // no longer pending
    expect((await list("A", ten.A.user))[0]).toMatchObject({ id, state: "live" });
    // Tenant B reads none of it, by the functions or by the table.
    expect(await list("B", ten.A.user)).toEqual([]);
    expect(await list("A", ten.A.second)).toEqual([]);
    expect(await withOrg(app, ten.B.org, (tx) => tx.select().from(chatIdentities))).toEqual([]);
    await emptyThrottle();
  });

  it("a code is of its provider, lives at most 10 minutes, and a user holds at most three open ones", async () => {
    const wrongProvider = code();
    await start("B", ten.B.user, wrongProvider, 600, "slack");
    expect(await redeem(wrongProvider, "2001", "telegram")).toBe("invalid");
    // 0088 (f2 §6, #947): a Slack code links only inside its org's own installation, with the
    // account and the direct message as Slack names them.
    await installSlackWorkspace(app, ten.B.org, {
      id: crypto.randomUUID(),
      userId: ten.B.user,
      teamId: "T0CHATLINK",
      sealed: { keyId: "k1", nonce: new Uint8Array(12), ciphertext: new Uint8Array(40) },
    });
    expect(
      await redeemChatLinkCode(app, {
        provider: "slack",
        externalId: "T0CHATLINK:U02001",
        destination: "D0CHATLINK",
        destinationLabel: "@handle_2001",
        codeHmac: wrongProvider,
      }),
    ).toBe("pending");

    // Expired: written by the owner with a creation time in the past (the app role cannot).
    const old = code();
    await pgx.admin.execute(
      sql`insert into chat_link_codes (id, org_id, user_id, provider, code_hmac, created_at, expires_at)
          values (gen_random_uuid(), ${ten.B.org}::uuid, ${ten.B.user}::uuid, 'telegram', ${old},
                  now() - interval '10 minutes', now())`,
    );
    expect(await redeem(old, "2002")).toBe("invalid");
    expect((await list("B", ten.B.user)).map((i) => i.provider)).toEqual(["slack"]);

    for (const ttl of [0, 601, -5])
      await expectDbError(start("B", ten.B.second, code(), ttl), /1 to 600 seconds/);
    await expectDbError(start("B", ten.B.second, "not-a-hash"), /chat_link_codes_shape/);
    const open = [code(), code(), code()];
    for (const c of open) expect(await start("B", ten.B.second, c)).not.toBe("too_many_open");
    expect(await start("B", ten.B.second, code())).toBe("too_many_open");
    // Another user of the org, and a user of the other org, are not held back.
    expect(await start("B", ten.B.user, code())).not.toBe("too_many_open");
    expect(await start("A", ten.A.second, code())).not.toBe("too_many_open");
    // A used code is no longer open.
    expect(await redeem(open[0] ?? "", "2003")).toBe("pending");
    expect(await start("B", ten.B.second, code())).not.toBe("too_many_open");
    // Six concurrent asks of a user with none open: exactly three are stored.
    await pgx.admin.execute(sql`delete from chat_link_codes where user_id = ${ten.A.second}::uuid`);
    const asked = await Promise.all(
      Array.from({ length: 6 }, () => start("A", ten.A.second, code())),
    );
    expect(asked.filter((r) => r !== "too_many_open")).toHaveLength(3);
    await emptyThrottle();
  });

  it("the user of a link is of the session's org; the same code cannot be stored twice", async () => {
    await expectDbError(start("A", ten.B.user, code()), /not a user of this org/);
    await expectDbError(
      app.transaction((tx) =>
        startChatLink(tx, {
          userId: ten.A.user,
          provider: "telegram",
          codeHmac: code(),
          ttlSeconds: 600,
        }),
      ),
      /not a user of this org/,
    );
    const c = code();
    await pgx.admin.execute(sql`delete from chat_link_codes where user_id = ${ten.B.user}::uuid`);
    await start("B", ten.B.user, c);
    await expectDbError(start("A", ten.A.user, c), /chat_link_codes_code_hmac_key/);
  });

  it("wrong codes are throttled per provider account and for the whole provider; a throttled good code is not used up", async () => {
    await emptyThrottle();
    await pgx.admin.execute(sql`delete from chat_link_codes`);
    for (let i = 0; i < 5; i++) expect(await redeem(code(), "3001")).toBe("invalid");
    const good = code();
    await start("A", ten.A.user, good);
    expect(await redeem(good, "3001")).toBe("throttled");
    expect(await redeem(code(), "3001")).toBe("throttled");
    // Another account is not held back, and the good code is still good for it.
    expect(await redeem(code(), "3002")).toBe("invalid");
    expect(await redeem(good, "3002")).toBe("pending");
    // The account's id is not stored plain, and a throttled call counts nothing.
    const rows = await queryRows<{ scope: string; wrong: number }>(
      pgx.admin,
      sql`select scope, wrong from chat_link_throttle order by wrong desc, scope`,
    );
    expect(rows.map((r) => r.wrong)).toEqual([6, 5, 1]);
    expect(rows[0]?.scope).toBe("global:telegram");
    expect(rows.every((r) => r.scope === "global:telegram" || /^[0-9a-f]{64}$/.test(r.scope))).toBe(
      true,
    );

    // 20,000 wrong codes of the provider in the hour: then nobody is answered.
    await pgx.admin.execute(
      sql`update chat_link_throttle set wrong = 19999 where scope = 'global:telegram'`,
    );
    expect(await redeem(code(), "3003")).toBe("invalid");
    const late = code();
    await start("B", ten.B.user, late);
    expect(await redeem(late, "3004")).toBe("throttled");
    expect(await redeem(code(), "3005")).toBe("throttled");
    expect(
      await queryRows<{ n: string }>(pgx.admin, sql`select count(*) as n from chat_link_throttle`),
    ).toEqual([{ n: "4" }]);
    // The next hour starts clean.
    await pgx.admin.execute(sql`update chat_link_throttle set hour = hour - interval '1 hour'`);
    expect(await redeem(late, "3004")).toBe("pending");
    await emptyThrottle();
  });

  it("one live identity per provider account in the whole system, and one per user and provider", async () => {
    await pgx.admin.execute(sql`delete from chat_link_codes`);
    const a1 = await pending("A", ten.A.second, "4001");
    const b1 = await pending("B", ten.B.second, "4001"); // the same chat account, another org
    expect(await confirm("A", ten.A.second, a1)).toBe("live");
    expect(await confirm("B", ten.B.second, b1)).toBe("conflict");
    expect((await list("B", ten.B.second)).find((i) => i.id === b1)?.state).toBe("pending");
    // The same user with a second account of the provider.
    const a2 = await pending("A", ten.A.second, "4002");
    expect(await confirm("A", ten.A.second, a2)).toBe("conflict");

    // Revoked for good: the account is free again, the row cannot come back.
    expect(await revoke("B", ten.B.second, a1)).toBe("not_found"); // not B's
    expect(await revoke("A", ten.A.user, a1)).toBe("not_found"); // not this user's
    expect(await revoke("A", ten.A.second, a1)).toBe("revoked");
    expect(await revoke("A", ten.A.second, a1)).toBe("revoked");
    const revoked = (await list("A", ten.A.second)).find((i) => i.id === a1);
    expect(revoked?.state).toBe("revoked");
    expect(revoked?.revokedAt).toBeInstanceOf(Date);
    expect(await confirm("A", ten.A.second, a1)).toBe("not_found");
    expect(await confirm("B", ten.B.second, b1)).toBe("live");
    expect(await confirm("A", ten.A.second, a2)).toBe("live");
    // A pending one can be revoked too, and is then never confirmed.
    const a3 = await pending("A", ten.A.user, "4003");
    expect(await revoke("A", ten.A.user, a3)).toBe("revoked");
    expect(await confirm("A", ten.A.user, a3)).toBe("not_found");

    // Two concurrent confirmations of the same chat account in two orgs: exactly one is live.
    const x = await pending("A", ten.A.user, "4004");
    const y = await pending("B", ten.B.user, "4004");
    const both = await Promise.all([confirm("A", ten.A.user, x), confirm("B", ten.B.user, y)]);
    expect([...both].sort()).toEqual(["conflict", "live"]);
    await emptyThrottle();
  });

  it("no runtime role writes the tables or reads the codes; an identity only moves forward", async () => {
    const id = await pending("B", ten.B.user, "5001");
    for (const q of [
      sql`select 1 from chat_link_codes`,
      sql`select 1 from chat_link_throttle`,
      sql`insert into chat_link_throttle (scope, hour, wrong) values ('global', now(), 1)`,
      sql`update chat_identities set state = 'live', confirmed_at = now()`,
      sql`delete from chat_identities`,
      sql`insert into chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at)
          values (gen_random_uuid(), ${ten.B.org}::uuid, ${ten.B.user}::uuid, 'telegram', '9', '9', 'x', 'pending', now())`,
    ])
      await expectDbError(
        withOrg(app, ten.B.org, (tx) => tx.execute(q)),
        /permission denied/,
      );
    // Even the owner: born pending, in its user's org, and nothing but the state ever changes.
    const insert = (org: string, user: string, state: string) =>
      pgx.admin.execute(
        sql`insert into chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at, confirmed_at)
            values (gen_random_uuid(), ${org}::uuid, ${user}::uuid, 'telegram', '9', '9', 'x', ${state}, now(),
                    case when ${state} = 'live' then now() end)`,
      );
    await expectDbError(insert(ten.B.org, ten.B.user, "live"), /a new identity is pending/);
    await expectDbError(insert(ten.B.org, ten.A.user, "pending"), /.+/);
    for (const q of [
      sql`update chat_identities set external_id = '5002' where id = ${id}::uuid`,
      sql`update chat_identities set destination = 'elsewhere' where id = ${id}::uuid`,
      sql`update chat_identities set user_id = ${ten.B.second}::uuid where id = ${id}::uuid`,
    ])
      await expectDbError(pgx.admin.execute(q), /only the state moves/);
    expect(await revoke("B", ten.B.user, id)).toBe("revoked");
    await expectDbError(
      pgx.admin.execute(
        sql`update chat_identities set state = 'live', confirmed_at = now(), revoked_at = null where id = ${id}::uuid`,
      ),
      /only the state moves/,
    );
    // The functions are the tenant role's only; a label is plain text of at most 64 characters.
    const c = await pgx.adminPool.connect();
    try {
      await c.query("set role levyrail_auth");
      for (const q of [
        "select redeem_chat_link_code('telegram', '1', '1', 'x', repeat('a', 64))",
        "select start_chat_link(gen_random_uuid(), 'telegram', repeat('a', 64), interval '1 minute')",
        "select confirm_chat_identity(gen_random_uuid(), gen_random_uuid())",
        "select revoke_chat_identity(gen_random_uuid(), gen_random_uuid())",
      ])
        await expect(c.query(q)).rejects.toThrow(/permission denied/);
    } finally {
      await c.query("reset role");
      c.release();
    }
    for (const label of ["", "x".repeat(65), "line\nbreak"]) {
      const good = code();
      await start("B", ten.B.second, good);
      await expectDbError(
        redeemChatLinkCode(app, {
          provider: "telegram",
          externalId: "5003",
          destination: "5003",
          destinationLabel: label,
          codeHmac: good,
        }),
        /chat_identities_shape/,
      );
      // The refused redeem rolled back: the code is still open.
      await pgx.admin.execute(sql`delete from chat_link_codes where code_hmac = ${good}`);
    }
    await emptyThrottle();
  });
});
