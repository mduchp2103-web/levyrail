// REAL POSTGRES: app_org_visible is false, never NULL, when the session has no org (0155; escape
// record and pattern 29, #1886). Before it, a SECURITY DEFINER function's `IF NOT
// app_org_visible(x) THEN raise` let a caller with no `app.org_id` through: the app role, outside
// withOrg, could revoke any org's API key. Two tenants: A's key is revoked by nobody without A's org.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import {
  kekFromBytes,
  registerWebhookEndpoint,
  setWebhookEndpointActive,
  storePii,
  withOrg,
} from "../src/index.js";
import { delegatedTenant } from "./delegated-fixtures.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("app_org_visible with no session org (0155, real Postgres)", () => {
  let pgx: FreshPostgres;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });
  const revokedAt = async (key: string) =>
    (await queryRows<{ revoked: boolean }>(pgx.admin, sql`select revoked_at is not null as revoked from api_keys where id = ${key}::uuid`))[0]?.revoked; // prettier-ignore

  it("is false, not NULL, with app.org_id unset or empty; true for the session's org; false for another", async () => {
    const [a, b] = [
      await delegatedTenant(pgx, "OvA", 1_000n),
      await delegatedTenant(pgx, "OvB", 1_000n),
    ];
    const visible = (q: typeof pgx.app) =>
      queryRows<{ v: boolean | null }>(q, sql`select app_org_visible(${a.org}::uuid) as v`).then((r) => r[0]?.v); // prettier-ignore
    expect(await visible(pgx.app)).toBe(false);
    await pgx.app.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.org_id', '', true)`);
      expect(await visible(tx)).toBe(false);
    });
    expect(await withOrg(pgx.app, a.org, (tx) => visible(tx))).toBe(true);
    expect(await withOrg(pgx.app, b.org, (tx) => visible(tx))).toBe(false);
  });

  it("the app role outside withOrg revokes no org's key; in the key's org it does", async () => {
    const [a, b] = [
      await delegatedTenant(pgx, "OvC", 1_000n),
      await delegatedTenant(pgx, "OvD", 1_000n),
    ];
    const key = a.keys[0];
    await expectDbError(queryRows(pgx.app, sql`select revoke_api_key(${key}::uuid, now(), null::uuid)`), /not found/); // prettier-ignore
    await expectDbError(
      queryRows(pgx.app, sql`select revoke_api_key(${key}::uuid, now())`),
      /not found/,
    );
    await expectDbError(
      withOrg(pgx.app, b.org, (tx) => queryRows(tx, sql`select revoke_api_key(${key}::uuid, now(), null::uuid)`)), // prettier-ignore
      /not found/,
    );
    expect(await revokedAt(key)).toBe(false);
    await withOrg(pgx.app, a.org, (tx) => queryRows(tx, sql`select revoke_api_key(${key}::uuid, now(), null::uuid)`)); // prettier-ignore
    expect(await revokedAt(key)).toBe(true);
  });

  it("the other fail-open definer checks refuse a caller with no org, or another org's, and change nothing", async () => {
    const kek = kekFromBytes(randomBytes(32));
    const [a, b] = [await createOrg(pgx.admin, "OvE"), await createOrg(pgx.admin, "OvF")];
    const [ua, ub] = [await createUser(pgx.admin, a), await createUser(pgx.admin, b)];
    const one = async <T>(q: ReturnType<typeof sql>) => (await queryRows<T>(pgx.admin, q))[0];
    // set_webhook_endpoint_active (0033): A's endpoint is not switched off from outside A's org.
    const ep = await withOrg(pgx.app, a, (tx) =>
      registerWebhookEndpoint(tx, kek, a, "https://a.example/hook", ["*"], ua),
    );
    for (const [org, user] of [
      [null, ua],
      [b, ub],
    ] as const) {
      const call = (q: typeof pgx.app) => setWebhookEndpointActive(q, ep.id, user, false);
      await expectDbError(org === null ? call(pgx.app) : withOrg(pgx.app, org, call), /not found/);
    }
    expect((await one<{ active: boolean }>(sql`select active from webhook_endpoints where id = ${ep.id}::uuid`))?.active).toBe(true); // prettier-ignore
    // create_webhook_endpoint (0124): its org check is the first, so no endpoint is made in A's
    // org from outside it (the secret's id is not reached).
    const create = (q: typeof pgx.app) =>
      queryRows(q, sql`select create_webhook_endpoint(gen_random_uuid(), ${a}::uuid, ${ua}::uuid, 'https://x.example/hook', array['*'], gen_random_uuid())`); // prettier-ignore
    await expectDbError(create(pgx.app), /organization .* not found/);
    await expectDbError(withOrg(pgx.app, b, create), /organization .* not found/);
    // shred_pii_subject (0010): A's subject is not shredded from outside A's org.
    await withOrg(pgx.app, a, (tx) =>
      storePii(tx, kek, a, "party:1", "display_name", "A (fictional)"),
    );
    const subject = await one<{ id: string }>(sql`select id from pii_subject_keys where org_id = ${a}::uuid`); // prettier-ignore
    const shred = (q: typeof pgx.app) =>
      queryRows(q, sql`select shred_pii_subject(${subject?.id}::uuid, 'dpo', 'test', now())`);
    await expectDbError(shred(pgx.app), /not found/);
    await expectDbError(withOrg(pgx.app, b, shred), /not found/);
    expect((await one<{ n: number }>(sql`select count(*)::int as n from webhook_endpoints where org_id = ${a}::uuid`))?.n).toBe(1); // prettier-ignore
    expect((await one<{ shredded: boolean }>(sql`select shredded_at is not null as shredded from pii_subject_keys where id = ${subject?.id}::uuid`))?.shredded).toBe(false); // prettier-ignore
  });

  it("a parent org's session sees its child; the child's session does not see its parent", async () => {
    const parent = await createOrg(pgx.admin, "OvParent", "platform");
    const child = await createOrg(pgx.admin, "OvChild", "seller", parent);
    const visible = (q: typeof pgx.app, target: string) =>
      queryRows<{ v: boolean | null }>(q, sql`select app_org_visible(${target}::uuid) as v`).then((r) => r[0]?.v); // prettier-ignore
    expect(await withOrg(pgx.app, parent, (tx) => visible(tx, child))).toBe(true);
    expect(await withOrg(pgx.app, child, (tx) => visible(tx, parent))).toBe(false);
    expect(await withOrg(pgx.app, child, (tx) => visible(tx, child))).toBe(true);
  });

  it("with app.org_id set to empty, a revoke is refused too", async () => {
    const a = await delegatedTenant(pgx, "OvG", 1_000n);
    await expectDbError(
      pgx.app.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.org_id', '', true)`);
        await queryRows(tx, sql`select revoke_api_key(${a.keys[0]}::uuid, now(), null::uuid)`);
      }),
      /not found/,
    );
    expect(await revokedAt(a.keys[0])).toBe(false);
  });
});
