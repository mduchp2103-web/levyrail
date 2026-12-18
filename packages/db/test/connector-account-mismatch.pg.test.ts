// REAL POSTGRES: `connectorAccountMismatch`, the propose-time refusal (`422 invalid_payload` /
// `account_mismatch`) for Mailchimp (docs/connectors/mailchimp.md §1, D-m4: the audience is one
// stored at connect, and a named account is the org's) and WooCommerce
// (docs/connectors/woocommerce.md §1: a named account is the one of the payload's store). Every case
// makes its own two tenants (A, B); each has two WooCommerce stores where stores matter.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  connectConnectorAccount,
  connectorAccountMismatch,
  revokeConnectorAccount,
  withOrg,
} from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const STORE_1 = "shop.example.com";
const STORE_2 = "store.example.org";
const MC = "mailchimp.create_campaign";
const WOO = ["woocommerce.refund_order", "woocommerce.create_product"] as const;

describePg(
  "connectorAccountMismatch: Mailchimp audiences and WooCommerce accounts (real Postgres)",
  () => {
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
        await delegatedTenant(pgx, `AmA${k}`, 1_000_000n),
        await delegatedTenant(pgx, `AmB${k}`, 1_000_000n),
      ];
    };
    const sealed = { keyId: "k1", nonce: new Uint8Array(12).fill(7), ciphertext: new Uint8Array(40).fill(7) }; // prettier-ignore
    const mailchimp = (t: DelegatedTenant, lists: readonly string[]) =>
      connectConnectorAccount(app, t.org, {
        id: randomUUID(),
        userId: t.user,
        provider: "mailchimp",
        label: "Main",
        host: "us21.api.mailchimp.com",
        sealed,
        providerAccountId: "8d3a3db4d97663a9074efcc16",
        allowedObjectIds: lists,
      }).then((a) => a.id);
    /** A live WooCommerce account as the connect return stores it (0143 is not on main yet). */
    const store = async (t: DelegatedTenant, host: string): Promise<string> => {
      const id = randomUUID();
      await queryRows(
        pgx.admin,
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id)
          values (${id}::uuid, ${t.org}::uuid, 'woocommerce', 'Store', ${host}, ${`connector/${id}`}, ${t.user}::uuid)`,
      );
      return id;
    };
    const mismatch = (t: DelegatedTenant, type: string, payload: unknown) =>
      withOrg(app, t.org, (tx) => connectorAccountMismatch(tx, t.org, type, payload));
    const mc = (list: string, account?: string) => ({
      list_id: list,
      subject_line: "December newsletter",
      ...(account === undefined ? {} : { account }),
    });
    const woo = (s: string, account?: string) => ({
      store: s,
      slug: "blue-mug",
      name: "Blue Mug",
      status: "draft",
      ...(account === undefined ? {} : { account }),
    });

    it("Mailchimp: an audience not stored at connect is refused, per org", async () => {
      const [a, b] = await pair();
      await mailchimp(a, ["aaaa1", "aaaa2"]);
      await mailchimp(b, ["bbbb1"]);
      expect(await mismatch(a, MC, mc("aaaa1"))).toBe(false);
      expect(await mismatch(a, MC, mc("aaaa2"))).toBe(false);
      // B's audience is not A's, and A's is not B's.
      expect(await mismatch(a, MC, mc("bbbb1"))).toBe(true);
      expect(await mismatch(b, MC, mc("aaaa1"))).toBe(true);
      expect(await mismatch(b, MC, mc("bbbb1"))).toBe(false);
      // Not a string at all: never on the list.
      expect(await mismatch(a, MC, { subject_line: "x" })).toBe(true);
    });

    it("Mailchimp: a named account must be the org's live one; with none, only an unnamed proposal passes", async () => {
      const [a, b] = await pair();
      expect(await mismatch(a, MC, mc("aaaa1"))).toBe(false);
      const idA = await mailchimp(a, ["aaaa1"]);
      const idB = await mailchimp(b, ["aaaa1"]);
      expect(await mismatch(a, MC, mc("aaaa1", idA))).toBe(false);
      expect(await mismatch(a, MC, mc("aaaa1", idB))).toBe(true);
      expect(await mismatch(b, MC, mc("aaaa1", idA))).toBe(true);
      expect(await mismatch(a, MC, mc("aaaa1", randomUUID()))).toBe(true);
      await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: idA });
      // Revoked: nothing can be sent, so the plain proposal is accepted, but the named account is gone.
      expect(await mismatch(a, MC, mc("bbbb9"))).toBe(false);
      expect(await mismatch(a, MC, mc("aaaa1", idA))).toBe(true);
    });

    it("WooCommerce: a named account must be the live one of the payload's store, per org", async () => {
      const [a, b] = await pair();
      const a1 = await store(a, STORE_1);
      const a2 = await store(a, STORE_2);
      const b1 = await store(b, STORE_1);
      await store(b, STORE_2);
      for (const type of WOO) {
        // No account named: the store selects it, or the read sends nothing.
        expect(await mismatch(a, type, woo(STORE_1))).toBe(false);
        expect(await mismatch(a, type, woo("other.example.net"))).toBe(false);
        expect(await mismatch(a, type, woo(STORE_1, a1))).toBe(false);
        expect(await mismatch(a, type, woo(STORE_2, a2))).toBe(false);
        // A's other store, B's account of the same host, an unknown id, a store with no account.
        expect(await mismatch(a, type, woo(STORE_1, a2))).toBe(true);
        expect(await mismatch(a, type, woo(STORE_1, b1))).toBe(true);
        expect(await mismatch(b, type, woo(STORE_1, a1))).toBe(true);
        expect(await mismatch(b, type, woo(STORE_1, b1))).toBe(false);
        expect(await mismatch(a, type, woo(STORE_1, randomUUID()))).toBe(true);
        expect(await mismatch(a, type, woo("other.example.net", a1))).toBe(true);
      }
      await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: a1 });
      expect(await mismatch(a, WOO[0], woo(STORE_1, a1))).toBe(true);
      expect(await mismatch(a, WOO[0], woo(STORE_1))).toBe(false);
    });

    it("a malformed payload fails closed: no object, a non-string account or store, a key only on the prototype", async () => {
      const [a] = await pair();
      const idA = await mailchimp(a, ["aaaa1"]);
      const a1 = await store(a, STORE_1);
      for (const bad of [null, "aaaa1", ["aaaa1"], Object.create({ list_id: "aaaa1" }) as unknown])
        expect(await mismatch(a, MC, bad)).toBe(true);
      expect(await mismatch(a, MC, { ...mc("aaaa1"), account: 123 })).toBe(true);
      expect(await mismatch(a, MC, mc("aaaa1", idA))).toBe(false);
      for (const type of WOO) {
        expect(await mismatch(a, type, { account: a1 })).toBe(true);
        expect(await mismatch(a, type, { store: 7, account: a1 })).toBe(true);
        expect(await mismatch(a, type, { store: STORE_1, account: 123 })).toBe(true);
        expect(
          await mismatch(a, type, Object.create({ store: STORE_1, account: a1 }) as unknown),
        ).toBe(false);
        // Without an own `account` nothing is named, so nothing is refused (the store selects it).
        for (const none of [null, "x", [a1]]) expect(await mismatch(a, type, none)).toBe(false);
      }
    });

    it("other types are unchanged: no rule, no refusal", async () => {
      const [a] = await pair();
      await mailchimp(a, ["aaaa1"]);
      await store(a, STORE_1);
      expect(await mismatch(a, "slack.post_message", mc("zzzz9", randomUUID()))).toBe(false);
      expect(await mismatch(a, "woocommerce.delete_product", woo(STORE_1, randomUUID()))).toBe(
        false,
      );
    });
  },
);
