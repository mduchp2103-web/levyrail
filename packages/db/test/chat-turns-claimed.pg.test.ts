// R7-9: messages that really go out are claimed once, by whichever of several workers is first, and one
// that another worker holds is passed over for the next. Two orgs, real Postgres; the test plays the workers.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { claimChatDeliveries, confirmChatIdentity, listChatIdentities, redeemChatLinkCode, startChatLink, withOrg, writeNotificationSettings } from "../src/index.js"; // prettier-ignore
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

describePg("the turns of the chat queue with messages that go out (R7-9, real Postgres)", () => {
  let pgx: FreshPostgres;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
    a = await delegatedTenant(pgx, "cturn-A", 1_000_000n);
    b = await delegatedTenant(pgx, "cturn-B", 1_000_000n);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const link = async (t: DelegatedTenant, chat: string) => {
    const codeHmac = hex(`turns-code:${String(++n)}`);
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
  it("six workers at once: every message is claimed once, none comes back short, both orgs have their turn", async () => {
    await link(a, "7101");
    await link(b, "7102");
    await alertsTo(a, "7101");
    await alertsTo(b, "7102");
    const own = await claimChatDeliveries(pgx.app, 100); // the notices of the two links
    expect(own.every((d) => d.kind !== "kill_switch_on")).toBe(true);
    const ofB: string[] = [];
    for (let i = 0; i < 40; i++) await alert(a, "7101");
    for (let i = 0; i < 2; i++) ofB.push(await alert(b, "7102"));
    const got = await Promise.all([1, 2, 3, 4, 5, 6].map(() => claimChatDeliveries(pgx.app, 5)));
    expect(got.map((g) => g.length)).toEqual([5, 5, 5, 5, 5, 5]);
    const ids = got.flat().map((d) => d.deliveryId);
    expect(new Set(ids).size).toBe(30);
    expect(ids).toEqual(expect.arrayContaining(ofB));
  });
});
