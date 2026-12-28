// REAL POSTGRES: an alert goes to a chat only while a live link of the same org leads to it (F2 spec
// §6: a destination is checked when it is chosen and again when it is used). Two tenants, the
// functions of the product for every link, the runtime role; the provider is a function of the test.
import {
  confirmChatIdentity,
  revokeChatIdentity,
  setKillSwitch,
  withOrg,
  writeNotificationSettings,
} from "@levyrail/db";
import type { DeliveryAttempt } from "@levyrail/notify";
import { sql } from "drizzle-orm";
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
import { sendChatDeliveries } from "../src/index.js";

const CHAT = "900100200";

describePg("an alert and the link of its chat (real Postgres)", () => {
  let pgx: FreshPostgres;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  let n = 0;
  let sent: { chat: string; text: string }[];
  const answered: DeliveryAttempt = {
    provider: "telegram",
    outcome: "response",
    status: 200,
    body: { ok: true, result: { message_id: 7 } },
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    n += 1;
    sent = [];
    // What an earlier case left live or due is closed: each case has its own tenants.
    await pgx.admin.execute(
      sql`update chat_identities set state = 'revoked', revoked_at = now() where state = 'live'`,
    );
    a = await delegatedTenant(pgx, `LinkA${String(n)}`, 1_000_000n);
    b = await delegatedTenant(pgx, `LinkB${String(n)}`, 1_000_000n);
  });

  /** The account `CHAT` linked by the user of `t`, through the product's own confirmation. */
  const link = async (t: DelegatedTenant, destination = CHAT): Promise<string> => {
    const [row] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${t.user}::uuid, 'telegram', ${destination}, ${destination}, 'ops', 'pending', now())
          returning id`,
    );
    const identityId = row?.id ?? "";
    expect(
      await withOrg(pgx.app, t.org, (tx) =>
        confirmChatIdentity(tx, { userId: t.user, identityId }),
      ),
    ).toBe("live");
    return identityId;
  };
  const revoke = (t: DelegatedTenant, identityId: string) =>
    withOrg(pgx.app, t.org, (tx) => revokeChatIdentity(tx, { userId: t.user, identityId }));
  const listen = async (t: DelegatedTenant, destination = CHAT) => {
    const r = await withOrg(pgx.app, t.org, (tx) =>
      writeNotificationSettings(tx, {
        userId: t.user,
        chatEnabled: true,
        chatCeiling: null,
        destinations: [
          { channel: "telegram", destination, events: ["kill_switch_on"], enabled: true },
        ],
      }),
    );
    expect(r).toMatchObject({ destinations: [{ channel: "telegram", enabled: true }] });
  };
  const alarm = (t: DelegatedTenant) =>
    setKillSwitch(pgx.app, t.org, {
      userId: t.user,
      scope: "org",
      apiKeyId: null,
      state: "on",
      reason: "a test",
    });
  const send = () =>
    sendChatDeliveries({
      db: pgx.app,
      telegram: (chat, message) => {
        sent.push({ chat, text: message.text });
        return Promise.resolve(answered);
      },
      dashboardOrigin: "https://app.example.test",
    });
  const ends = (t: DelegatedTenant) =>
    queryRows<{ status: string; reason: string | null }>(
      pgx.admin,
      sql`select status, failure_reason as reason from chat_deliveries
           where org_id = ${t.org}::uuid and kind = 'kill_switch_on'`,
    );

  it("goes to the chat while the link is live", async () => {
    await link(a);
    await listen(a);
    await alarm(a);
    expect(await send()).toMatchObject({ sent: 1, failed: 0 });
    expect(sent.map((s) => s.chat)).toEqual([CHAT]);
    expect(await ends(a)).toEqual([{ status: "sent", reason: null }]);
  });

  it("goes nowhere once the link is revoked, also when the account is now linked in the other org", async () => {
    const identity = await link(a);
    await listen(a);
    expect(await revoke(a, identity)).toBe("revoked");
    await link(b);
    await listen(b);
    await alarm(a);
    expect(await send()).toMatchObject({ sent: 0, failed: 1 });
    expect(sent).toEqual([]);
    expect(await ends(a)).toEqual([{ status: "failed", reason: "destination_gone" }]);
    // The other org's own alerts still reach its chat.
    await alarm(b);
    expect(await send()).toMatchObject({ sent: 1, failed: 0 });
    expect(sent.map((s) => s.chat)).toEqual([CHAT]);
  });

  it("revoked between the alert and the send: not sent either", async () => {
    const identity = await link(a);
    await listen(a);
    await alarm(a);
    await revoke(a, identity);
    await send();
    expect(sent).toEqual([]);
    expect(await ends(a)).toEqual([{ status: "failed", reason: "destination_gone" }]);
  });

  it("another live link of the org to another chat does not stand in; the same chat linked again does", async () => {
    const identity = await link(a);
    await listen(a);
    await revoke(a, identity);
    await link(a, "900100201");
    await alarm(a);
    await send();
    expect(sent).toEqual([]);
    await pgx.admin.execute(
      sql`update chat_identities set state = 'revoked', revoked_at = now() where state = 'live'`,
    );
    await link(a);
    await setKillSwitch(pgx.app, a.org, {
      userId: a.user,
      scope: "org",
      apiKeyId: null,
      state: "off",
      reason: "a test",
    });
    await alarm(a);
    await send();
    expect(sent.map((s) => s.chat)).toEqual([CHAT]);
  });
});
