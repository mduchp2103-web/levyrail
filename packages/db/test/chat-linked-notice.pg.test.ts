// REAL POSTGRES: migration 0102 (F2-c3, f2 spec §2): when a person confirms a chat account, a
// notice for that person's own sign-in address enters the chat queue in the same transaction.
// Tenants A and B each have a user who is a person (with an address) and a user who is not.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type Db,
  claimChatDeliveries,
  confirmChatIdentity,
  listChatIdentities,
  redeemChatLinkCode,
  revokeChatIdentity,
  startChatLink,
  users,
  withOrg,
} from "../src/index.js";
import { type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
interface Queued {
  org_id: string;
  kind: string;
  channel: string;
  destination: string;
  source_id: string;
  prompt_id: string | null;
  status: string;
  attempt: number;
  failure_reason: string | null;
  due_now: boolean;
  one_hour: boolean;
}

describePg("a confirmed chat account is announced to its person (0102, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let admin: Db;
  let ten = {} as Record<K, Tenant & { person: string; mail: string; plain: string }>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ({ app, admin } = pgx);
  });
  afterAll(async () => {
    await pgx.close();
  });
  // A fresh pair per case. `person` is a user with an address; `plain` is a user without a person.
  beforeEach(async () => {
    const tag = String(++n);
    const made = {} as typeof ten;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(admin, `${k}${tag}`);
      const t = await withOrg(app, org, (tx) => tenant(tx, `${k}${tag}`, 1, org, null));
      const person = randomUUID();
      const mail = `${k.toLowerCase()}-${tag}@example.com`;
      await admin.execute(sql`insert into people (id, email) values (${person}::uuid, ${mail})`);
      const [u] = await admin
        .insert(users)
        .values({ orgId: org, displayName: "Person", personId: person })
        .returning();
      made[k] = { ...t, person: u?.id ?? "", mail, plain: t.user };
    }
    ten = made;
  });

  /** A pending identity of `userId` for the Telegram account `externalId`. */
  const pending = async (k: K, userId: string, externalId: string) => {
    const codeHmac = hex(`code:${String(n)}:${k}:${externalId}`);
    await withOrg(app, ten[k].org, (tx) =>
      startChatLink(tx, { userId, provider: "telegram", codeHmac, ttlSeconds: 600 }),
    );
    expect(
      await redeemChatLinkCode(app, {
        provider: "telegram",
        externalId,
        destination: externalId,
        destinationLabel: `@handle_${externalId}`,
        codeHmac,
      }),
    ).toBe("pending");
    const mine = await withOrg(app, ten[k].org, (tx) => listChatIdentities(tx, { userId }));
    return mine.find((i) => i.state === "pending")?.id ?? "";
  };
  const confirm = (k: K, userId: string, identityId: string) =>
    withOrg(app, ten[k].org, (tx) => confirmChatIdentity(tx, { userId, identityId }));
  const queued = (k: K) =>
    queryRows<Queued>(
      admin,
      sql`select org_id, kind, channel, destination, source_id, prompt_id, status, attempt,
                 failure_reason,
                 next_attempt_at = created_at as due_now,
                 expires_at = created_at + interval '1 hour' as one_hour
            from chat_deliveries where org_id = ${ten[k].org}::uuid order by created_at, id`,
    );
  const mine = async (k: K) =>
    (await claimChatDeliveries(app, 100)).filter((d) => d.orgId === ten[k].org);

  it("confirming queues one e-mail to the confirming person, of that org only; nothing before, nothing twice", async () => {
    const id = await pending("A", ten.A.person, `7${String(n)}001`);
    // A pending identity announces nothing, and a refused confirmation neither.
    expect(await confirm("A", ten.A.plain, id)).toBe("not_found");
    expect(await confirm("B", ten.B.person, id)).toBe("not_found");
    expect(await queued("A")).toEqual([]);

    expect(await confirm("A", ten.A.person, id)).toBe("live");
    expect(await confirm("A", ten.A.person, id)).toBe("not_found");
    expect(await queued("A")).toEqual([
      {
        org_id: ten.A.org,
        kind: "chat_linked",
        channel: "email",
        destination: ten.A.mail,
        source_id: id,
        prompt_id: null,
        status: "pending",
        attempt: 0,
        failure_reason: null,
        due_now: true,
        one_hour: true,
      },
    ]);
    expect(await queued("B")).toEqual([]);

    // The worker's claim hands it out once, as an attempt on record, with no prompt or action.
    expect(await mine("A")).toEqual([
      {
        deliveryId: expect.any(String) as string,
        orgId: ten.A.org,
        kind: "chat_linked",
        channel: "email",
        destination: ten.A.mail,
        sourceId: id,
        promptId: null,
        actionId: null,
        withButtons: null,
        attempt: 1,
      },
    ]);
    expect(await mine("A")).toEqual([]);
    expect(await mine("B")).toEqual([]);
  });

  it("a user who is no person gets no notice and is linked all the same; B's person gets B's", async () => {
    const plain = await pending("A", ten.A.plain, `7${String(n)}002`);
    expect(await confirm("A", ten.A.plain, plain)).toBe("live");
    expect(await queued("A")).toEqual([]);

    const b = await pending("B", ten.B.person, `7${String(n)}003`);
    expect(await confirm("B", ten.B.person, b)).toBe("live");
    expect((await queued("B")).map((q) => [q.kind, q.destination, q.source_id])).toEqual([
      ["chat_linked", ten.B.mail, b],
    ]);
    expect(await queued("A")).toEqual([]);
  });

  it("the claim sends it only while the identity is live; chat being off does not stop an e-mail", async () => {
    const a = await pending("A", ten.A.person, `7${String(n)}004`);
    const b = await pending("B", ten.B.person, `7${String(n)}005`);
    expect(await confirm("A", ten.A.person, a)).toBe("live");
    expect(await confirm("B", ten.B.person, b)).toBe("live");
    // A revokes the account before the worker comes by. Neither org has chat delivery on.
    await withOrg(app, ten.A.org, (tx) =>
      revokeChatIdentity(tx, { userId: ten.A.person, identityId: a }),
    );
    expect(await mine("A")).toEqual([]);
    expect((await queued("A")).map((q) => [q.status, q.failure_reason, q.attempt])).toEqual([
      ["failed", "destination_gone", 0],
    ]);
    // B's claim was made in the same call: it is on record as an attempt.
    expect((await queued("B")).map((q) => [q.status, q.failure_reason, q.attempt])).toEqual([
      ["unknown", "no_answer_recorded", 1],
    ]);
  });

  it("an address that is no longer the person's and a locked org are closed, each with its reason", async () => {
    const a = await pending("A", ten.A.person, `7${String(n)}006`);
    expect(await confirm("A", ten.A.person, a)).toBe("live");
    await admin.execute(
      sql`update people set email = ${`moved-${String(n)}@example.com`}
           where id = (select person_id from users where id = ${ten.A.person}::uuid)`,
    );
    const b = await pending("B", ten.B.person, `7${String(n)}007`);
    expect(await confirm("B", ten.B.person, b)).toBe("live");
    await admin.execute(
      sql`select * from set_account_lock(${ten.B.org}::uuid, 'on', 'ops', 'test')`,
    );
    expect(await mine("A")).toEqual([]);
    expect(await mine("B")).toEqual([]);
    expect((await queued("A")).map((q) => [q.status, q.failure_reason])).toEqual([
      ["failed", "destination_gone"],
    ]);
    expect((await queued("B")).map((q) => [q.status, q.failure_reason])).toEqual([
      ["failed", "account_locked"],
    ]);
  });
});
