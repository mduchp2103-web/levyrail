// REAL POSTGRES: receipt_publishable for a connector read (ADR-037 §2, migration 0157). An action
// verified by a passed connector_read is publishable when the read's account is of the action's org
// and of the type's provider, and was live at the read; a later revoke does not end it (the
// maintainer's point 4). A row written before the reading account was recorded counts only when
// exactly one such account was live at its read. Every case makes its own tenants A and B.
import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  jobs,
  verificationResults,
  withOrg,
} from "../src/index.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;
const NOW = Date.now();
const at = (hours: number) => new Date(NOW + hours * HOUR);
type Read = {
  result?: "pass" | "fail" | "unknown";
  account?: string | null;
  checkedAt?: Date;
  /** Another check than connector_read, on an address of this class (a gate of 0097). */
  page?: "public" | "dev_allowed";
  /** The provider the read's evidence names, when not the type's own. */
  read?: string;
};

describePg("receipt_publishable for a connector read (ADR-037, real Postgres)", () => {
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

  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `PcA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `PcB${k}`, 1_000_000n),
    ];
  };
  /** A delegated action of `type` planning one connector read, reported `succeeded`. */
  const delegated = async (t: DelegatedTenant, type = "notion.update_page") => {
    const s = await startDelegated(app, t, t.keys[0], { plan: ["connector_read"], type });
    await reportDelegated(app, s, "succeeded");
    return s.action;
  };
  /** A connector account of `t`'s org, made at `from` and revoked at `until` (history as stored). */
  const account = async (
    t: DelegatedTenant,
    from: Date,
    until: Date | null = null,
    provider = "notion",
    host: string | null = null,
  ) => {
    const id = randomUUID();
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id, created_at, revoked_at, revoked_by_user_id)
          values (${id}::uuid, ${t.org}::uuid, ${provider}, 'Account', ${host}, ${`connector/${id}`}, ${t.user}::uuid,
                  ${from.toISOString()}::timestamptz, ${until?.toISOString() ?? null}::timestamptz,
                  ${until === null ? null : t.user}::uuid)`,
      );
    });
    return id;
  };
  /** One verifier run as record_verification writes it: the reads of one job and their event. */
  const run = (t: DelegatedTenant, actionId: string, reads: Read[]) =>
    withOrg(pgx.admin, t.org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId, runAfter: at(-48) })
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, actionId));
      // The judge writes the type's provider into the evidence of its read.
      const provider = a?.type.split(".")[0] ?? "";
      const stored = await tx
        .insert(verificationResults)
        .values(
          reads.map((r) =>
            r.page === undefined
              ? {
                  orgId: t.org,
                  actionId,
                  jobId: job?.id ?? "",
                  check: "connector_read",
                  result: r.result ?? "pass",
                  // A passed read names a provider with an evidence key; a type with no connector
                  // provider (Bluesky) cannot store its own, so its row names Notion's.
                  evidence: {
                    provider: r.read ?? (provider === "bluesky" ? "notion" : provider),
                    object_id: `obj-${String(++n)}`,
                  },
                  checkedAt: r.checkedAt ?? at(0),
                  connectorAccountId: r.account ?? null,
                }
              : {
                  orgId: t.org,
                  actionId,
                  jobId: job?.id ?? "",
                  check: "public_url",
                  result: r.result ?? "pass",
                  addressClass: r.page,
                  evidence: { url: "https://page.example/p" },
                  checkedAt: r.checkedAt ?? at(0),
                },
          ),
        )
        .returning();
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId,
        axis: "verification",
        fromStatus: a?.verificationStatus ?? "",
        toStatus: reads.some((r) => (r.result ?? "pass") === "fail")
          ? "FAILED"
          : reads.some((r) => r.result === "unknown")
            ? "UNKNOWN"
            : "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: stored.map((r) => r.id) },
        occurredAt: at(0),
      });
      await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
    });
  const publishable = async (actionId: string) =>
    (
      await queryRows<{ ok: boolean }>(
        pgx.admin,
        sql`select receipt_publishable(${actionId}::uuid) as ok`,
      )
    )[0]?.ok;

  it("a read with each org's own live account is publishable, and its public link resolves; the other org's id does not", async () => {
    const [a, b] = await pair();
    for (const t of [a, b]) {
      const acc = await account(t, at(-24));
      const id = await delegated(t);
      expect(await publishable(id)).toBe(false);
      await run(t, id, [{ account: acc }]);
      expect(await publishable(id)).toBe(true);
      const publicId = randomBytes(16).toString("base64url");
      await withOrg(app, t.org, (tx) =>
        queryRows(
          tx,
          sql`select * from set_receipt_publication(${id}::uuid, ${t.user}::uuid, true, ${publicId})`,
        ),
      );
      const found = await queryRows<{ org_id: string; action_id: string }>(
        app,
        sql`select * from public_receipt_action(${publicId})`,
      );
      expect(found).toEqual([{ org_id: t.org, action_id: id }]);
    }
  });

  it("live at the read is what counts: a revoke after it keeps the receipt; an account revoked before, or made after, never counts", async () => {
    for (const a of await pair()) {
      const later = await account(a, at(-24), at(-1));
      const kept = await delegated(a);
      await run(a, kept, [{ account: later, checkedAt: at(-2) }]);
      expect(await publishable(kept)).toBe(true);
      const before = await delegated(a);
      await run(a, before, [{ account: later, checkedAt: at(-0.5) }]);
      expect(await publishable(before)).toBe(false);
      const fresh = await account(a, at(1));
      const early = await delegated(a);
      await run(a, early, [{ account: fresh, checkedAt: at(0) }]);
      expect(await publishable(early)).toBe(false);
    }
  });

  it("a failed or unknown read among passed ones, or an account of another provider, is not publishable", async () => {
    const [, b] = await pair();
    const notion = await account(b, at(-24));
    for (const result of ["fail", "unknown"] as const) {
      const id = await delegated(b);
      await run(b, id, [{ account: notion }, { account: notion, result }]);
      expect([result, await publishable(id)]).toEqual([result, false]);
    }
    const stripe = await account(b, at(-24), null, "stripe");
    const other = await delegated(b);
    await run(b, other, [{ account: stripe }]);
    expect(await publishable(other)).toBe(false);
  });

  /** The action's snapshot, holding only the payload field that names the read's host. */
  const snapshot = (t: DelegatedTenant, actionId: string, payload: Record<string, string>) =>
    pgx.admin.execute(
      sql`insert into action_snapshots (id, org_id, action_id, schema_version, content, hash)
          values (gen_random_uuid(), ${t.org}::uuid, ${actionId}::uuid, 'levyrail.action.v1',
                  ${JSON.stringify({ payload })}::jsonb, ${"0".repeat(64)})`,
    );

  it("a read with no recorded account counts only when exactly one account of the provider was live at it", async () => {
    const [a, b] = await pair();
    // A: one account then, revoked and reconnected since: the read rests on the first, live then.
    await account(a, at(-24), at(-1));
    await account(a, at(-1));
    const old = await delegated(a);
    await run(a, old, [{ checkedAt: at(-2) }]);
    expect(await publishable(old)).toBe(true);
    // B: no account of its own (A's do not count).
    const none = await delegated(b);
    await run(b, none, [{}]);
    expect(await publishable(none)).toBe(false);
  });

  it("a per-host provider derives by the action's host: two live stores, guilds or sites of one org each keep their receipts", async () => {
    const [a, b] = await pair();
    const cases = [
      [
        "woocommerce",
        "woocommerce.create_product",
        "store",
        "one.example",
        "two.example",
        "three.example",
      ],
      [
        "discord",
        "discord.post_message",
        "guild_id",
        "100000000000000001",
        "100000000000000002",
        "100000000000000003",
      ],
      [
        "search_console",
        "search_console.submit_sitemap",
        "site_url",
        "https://one.example/",
        "https://two.example/",
        "https://three.example/",
      ],
    ] as const;
    for (const [provider, type, field, one, two, three] of cases) {
      await account(a, at(-24), null, provider, one);
      await account(a, at(-24), null, provider, two);
      const mine = await delegated(a, type);
      await snapshot(a, mine, { [field]: two });
      await run(a, mine, [{}]);
      expect([provider, await publishable(mine)]).toEqual([provider, true]);
      // A host with no live account of the org (B's, or none), or no snapshot: never.
      await account(b, at(-24), null, provider, three);
      const elsewhere = await delegated(a, type);
      await snapshot(a, elsewhere, { [field]: three });
      await run(a, elsewhere, [{}]);
      const bare = await delegated(a, type);
      await run(a, bare, [{}]);
      expect([provider, await publishable(elsewhere), await publishable(bare)]).toEqual([
        provider,
        false,
        false,
      ]);
    }
  });

  it("a named account of a per-host provider counts only for the action's own host (store, guild, site, team)", async () => {
    const [a, b] = await pair();
    // [provider, type, payload field, A's two hosts, B's two hosts]
    const cases = [
      [
        "woocommerce",
        "woocommerce.create_product",
        "store",
        ["four.example", "five.example"],
        ["six.example", "seven.example"],
      ],
      [
        "discord",
        "discord.post_message",
        "guild_id",
        ["100000000000000004", "100000000000000005"],
        ["100000000000000006", "100000000000000007"],
      ],
      [
        "search_console",
        "search_console.submit_sitemap",
        "site_url",
        ["https://four.example/", "https://five.example/"],
        ["https://six.example/", "https://seven.example/"],
      ],
    ] as const;
    for (const [provider, type, field, hostsA, hostsB] of cases)
      for (const [t, [one, two]] of [
        [a, hostsA],
        [b, hostsB],
      ] as const) {
        const accOne = await account(t, at(-24), null, provider, one);
        const accTwo = await account(t, at(-24), null, provider, two);
        // The action is on host two; a read naming the org's account of host one never counts.
        const wrong = await delegated(t, type);
        await snapshot(t, wrong, { [field]: two });
        await run(t, wrong, [{ account: accOne }]);
        const right = await delegated(t, type);
        await snapshot(t, right, { [field]: two });
        await run(t, right, [{ account: accTwo }]);
        expect([provider, await publishable(wrong), await publishable(right)]).toEqual([provider, false, true]); // prettier-ignore
      }
    // Teams: the named account must be the one the action's team was bound to at the read.
    const tenantOne = await account(
      a,
      at(-24),
      null,
      "teams",
      "33333333-3333-4333-8333-333333333333",
    );
    const tenantTwo = await account(
      a,
      at(-24),
      null,
      "teams",
      "44444444-4444-4444-8444-444444444444",
    );
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into connector_account_objects (account_id, org_id, provider, host, object_id, created_at, released_at)
            values (${tenantTwo}::uuid, ${a.org}::uuid, 'teams', '44444444-4444-4444-8444-444444444444', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', ${at(-24).toISOString()}::timestamptz, null)`,
      );
    });
    const wrong = await delegated(a, "teams.post_message");
    await snapshot(a, wrong, { team_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" });
    await run(a, wrong, [{ account: tenantOne }]);
    const bound = await delegated(a, "teams.post_message");
    await snapshot(a, bound, { team_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" });
    await run(a, bound, [{ account: tenantTwo }]);
    expect([await publishable(wrong), await publishable(bound)]).toEqual([false, true]);
  });

  it("Teams derives by the team bound to an account at the read: two tenants, one bound team", async () => {
    const [a] = await pair();
    await account(a, at(-24), null, "teams", "11111111-1111-4111-8111-111111111111");
    const bound = await account(a, at(-24), null, "teams", "22222222-2222-4222-8222-222222222222");
    // As stored by connect_connector_binding and a later release (its guard is not the subject here).
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into connector_account_objects (account_id, org_id, provider, host, object_id, created_at, released_at)
            values (${bound}::uuid, ${a.org}::uuid, 'teams', '22222222-2222-4222-8222-222222222222', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ${at(-24).toISOString()}::timestamptz, null),
                   (${bound}::uuid, ${a.org}::uuid, 'teams', '22222222-2222-4222-8222-222222222222', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ${at(-24).toISOString()}::timestamptz, ${at(-3).toISOString()}::timestamptz),
                   (${bound}::uuid, ${a.org}::uuid, 'teams', '22222222-2222-4222-8222-222222222222', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', ${at(1).toISOString()}::timestamptz, null)`,
      );
    });
    const live = await delegated(a, "teams.post_message");
    await snapshot(a, live, { team_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
    await run(a, live, [{}]);
    expect(await publishable(live)).toBe(true);
    // Released before the read: no account had the team then.
    const gone = await delegated(a, "teams.post_message");
    await snapshot(a, gone, { team_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
    await run(a, gone, [{ checkedAt: at(-2) }]);
    expect(await publishable(gone)).toBe(false);
    // Bound only after the read: no account had the team then either.
    const early = await delegated(a, "teams.post_message");
    await snapshot(a, early, { team_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" });
    await run(a, early, [{ checkedAt: at(0) }]);
    expect(await publishable(early)).toBe(false);
  });

  it("a type with no connector provider (a public read with no account) is never publishable by gate (b)", async () => {
    const [a] = await pair();
    const id = await delegated(a, "bluesky.publish_post");
    await run(a, id, [{}]);
    expect(await publishable(id)).toBe(false);
  });
  it("another org's account on a row is never counted, even where the same-org trigger was bypassed", async () => {
    const [a, b] = await pair();
    const theirs = await account(b, at(-24));
    const id = await delegated(a);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: a.org, kind: "verify", actionId: id, runAfter: at(-48) })
        .returning();
      const [row] = await tx
        .insert(verificationResults)
        .values({
          orgId: a.org,
          actionId: id,
          jobId: job?.id ?? "",
          check: "connector_read",
          result: "pass",
          evidence: { provider: "notion", object_id: "obj-x" },
          checkedAt: at(0),
          connectorAccountId: theirs,
        })
        .returning();
      await tx.insert(actionEvents).values({
        orgId: a.org,
        actionId: id,
        axis: "verification",
        fromStatus: "PENDING",
        toStatus: "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: [row?.id ?? ""] },
        occurredAt: at(0),
      });
      await tx
        .update(actions)
        .set({ verificationStatus: "VERIFIED", evidenceLevel: "verified" })
        .where(eq(actions.id, id));
    });
    expect(await publishable(id)).toBe(false);
    // The same row with A's own account is publishable: only the account's org differs.
    const ours = await account(a, at(-24));
    const control = await delegated(a);
    await run(a, control, [{ account: ours }]);
    expect(await publishable(control)).toBe(true);
  });
  it("an older row derives nothing from an account revoked before its read, of another provider, or for a read of another provider", async () => {
    for (const t of await pair()) {
      await account(t, at(-24), at(-3));
      const revoked = await delegated(t);
      await run(t, revoked, [{ checkedAt: at(-2) }]);
      expect(await publishable(revoked)).toBe(false);
      await account(t, at(-24), null, "stripe");
      const other = await delegated(t);
      await run(t, other, [{ checkedAt: at(0) }]);
      expect(await publishable(other)).toBe(false);
      // A live account of the type's provider, but the read was of another provider: never.
      await account(t, at(-1));
      const foreign = await delegated(t);
      await run(t, foreign, [{ checkedAt: at(0), read: "stripe" }]);
      expect(await publishable(foreign)).toBe(false);
      const own = await delegated(t);
      await run(t, own, [{ checkedAt: at(0) }]);
      expect(await publishable(own)).toBe(true);
    }
  });

  it("every other gate of 0097 still holds beside a passed connector read: a dev_allowed page beside it is not publishable, a public one is", async () => {
    for (const t of await pair()) {
      const live = await account(t, at(-24));
      const dev = await delegated(t);
      await run(t, dev, [{ account: live }, { page: "dev_allowed" }]);
      expect(await publishable(dev)).toBe(false);
      const both = await delegated(t);
      await run(t, both, [{ account: live }, { page: "public" }]);
      expect(await publishable(both)).toBe(true);
    }
  });
});
