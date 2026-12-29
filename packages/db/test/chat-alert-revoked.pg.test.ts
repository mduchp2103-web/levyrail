// F13-14 (f2 spec §6: a chat is "refused when it is chosen and again when it is used"): an alert goes
// only to a chat that is linked to the org now. Before, the claim looked at the settings row alone, so
// an org's alerts went on to a chat whose link was withdrawn, which another org may have linked since.
// Two orgs, real Postgres; the test plays the worker.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { claimChatDeliveries, confirmChatIdentity, listChatIdentities, redeemChatLinkCode, revokeChatIdentity, startChatLink, withOrg, writeNotificationSettings } from "../src/index.js"; // prettier-ignore
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

describePg("an alert and a withdrawn chat (F13-14, real Postgres)", () => {
  let pgx: FreshPostgres;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
    a = await delegatedTenant(pgx, "alert-A", 1_000_000n);
    b = await delegatedTenant(pgx, "alert-B", 1_000_000n);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const link = async (t: DelegatedTenant, chat: string) => {
    const codeHmac = hex(`alert-code:${String(++n)}`);
    await withOrg(pgx.app, t.org, (tx) => startChatLink(tx, { userId: t.user, provider: "telegram", codeHmac, ttlSeconds: 600 })); // prettier-ignore
    await redeemChatLinkCode(pgx.app, { provider: "telegram", externalId: chat, destination: chat, destinationLabel: `@h${chat}`, codeHmac }); // prettier-ignore
    const all = await withOrg(pgx.app, t.org, (tx) => listChatIdentities(tx, { userId: t.user }));
    const identityId = all.find((i) => i.state === "pending")?.id ?? "";
    expect(await withOrg(pgx.app, t.org, (tx) => confirmChatIdentity(tx, { userId: t.user, identityId }))).toBe("live"); // prettier-ignore
    return identityId;
  };
  const alertsTo = (t: DelegatedTenant, chat: string) =>
    withOrg(pgx.app, t.org, (tx) =>
      writeNotificationSettings(tx, {
        userId: t.user,
        chatEnabled: true,
        chatCeiling: null,
        destinations: [{ channel: "telegram", destination: chat, events: ["kill_switch_on"], enabled: true }], // prettier-ignore
      }),
    );
  const alert = async (t: DelegatedTenant, chat: string) => {
    const [r] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into chat_deliveries (id, org_id, kind, channel, destination, source_id, status, attempt, created_at, expires_at, next_attempt_at)
          values (gen_random_uuid(), ${t.org}::uuid, 'kill_switch_on', 'telegram', ${chat}, gen_random_uuid(), 'pending', 0, now(), now() + interval '1 hour', now())
          returning id`,
    );
    return r?.id ?? "";
  };
  const claimed = async () =>
    (await claimChatDeliveries(pgx.app, 100)).filter((d) => d.kind === "kill_switch_on").map((d) => d.deliveryId); // prettier-ignore
  const end = async (id: string) =>
    (await queryRows(pgx.admin, sql`select status, failure_reason as why from chat_deliveries where id = ${id}::uuid`))[0]; // prettier-ignore

  it("is not sent to a chat whose link was withdrawn, also when another org has linked it since", async () => {
    const chat = "7001";
    const identityId = await link(a, chat);
    expect(await alertsTo(a, chat)).toMatchObject({ chatEnabled: true });
    const before = await alert(a, chat);
    expect(await claimed()).toEqual([before]);

    await withOrg(pgx.app, a.org, (tx) => revokeChatIdentity(tx, { userId: a.user, identityId }));
    const alone = await alert(a, chat);
    expect(await claimed()).toEqual([]);
    expect(await end(alone)).toEqual({ status: "failed", why: "destination_gone" });

    await link(b, chat);
    expect(await alertsTo(b, chat)).toMatchObject({ chatEnabled: true });
    const [fromA, fromB] = [await alert(a, chat), await alert(b, chat)];
    expect(await claimed()).toEqual([fromB]);
    expect(await end(fromA)).toEqual({ status: "failed", why: "destination_gone" });
  });

  it("is sent again once the org has linked the chat again", async () => {
    const chat = "7002";
    const first = await link(a, chat);
    expect(await alertsTo(a, chat)).toMatchObject({ chatEnabled: true });
    await withOrg(pgx.app, a.org, (tx) => revokeChatIdentity(tx, { userId: a.user, identityId: first })); // prettier-ignore
    await link(a, chat);
    const id = await alert(a, chat);
    expect(await claimed()).toEqual([id]);
  });
});
