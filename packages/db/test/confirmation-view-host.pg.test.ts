// REAL POSTGRES: the site on the client's link page (R10-F5, ADR-034 §3.2 `target_host`). For a
// `cms.publish_post` the view gives `target.host` of the signed bytes it shows, and nothing for any
// other type or for bytes that name no public host. Two agencies with a client org and a site each.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type ConfirmationReceiptKind,
  claimConfirmationMail,
  confirmByLink,
  requestClientConfirmation,
  viewConfirmationLink,
  withOrg,
} from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { startDelegated } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const COLUMNS = ["type", "checks", "agency_name", "client_confirmed_version", "target_host"];

describePg("the site on the client's link page (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let A: Client;
  let B: Client;
  let a = "";
  let b = "";

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Vh");
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    await w.raw(sql`delete from confirmation_request_mails`);
    [A, B] = await w.clients();
    [a, b] = [await w.agent(A, "admin"), await w.agent(B, "admin")];
    await w.address(A, a, "a@example.test");
    await w.address(B, b, "b@example.test");
    await site(A, "https://Shop-A.example.com/blog");
    await site(B, "https://shop-b.example.net:8443");
  });

  const site = (t: Client, url: string) =>
    w.raw(sql`update cms_sites set base_url = ${url} where org_id = ${t.org}::uuid`);
  /** An action of `type` on a post of the org's site, VERIFIED and signed at version 1. */
  const action = async (t: Client, type: string): Promise<string> => {
    const { action: id } = await startDelegated(pgx.app, t, t.keys[0]);
    await w.raw(sql`update actions x set type = ${type}, target_kind = 'cms_post',
        execution_mode = 'managed', workflow_id = gen_random_uuid(), site_id = s.id, post_id = '4242',
        draft_version = 1, source_draft_digest = ${"d".repeat(64)}
      from cms_sites s
      where x.id = ${id}::uuid and s.org_id = x.org_id`);
    await w.setAction(id, "VERIFIED");
    await w.signAction(t, id, 1);
    return id;
  };
  /** Asks for a link of `x` and sends it: the token's hash. */
  const link = async (t: Client, user: string, x: string, kind: ConfirmationReceiptKind) => {
    const r = await withOrg(pgx.app, t.org, (tx) =>
      requestClientConfirmation(tx, { userId: user, kind, receiptId: x }),
    );
    if (r.outcome !== "requested") throw new Error(r.outcome);
    const h = randomBytes(32).toString("hex");
    const m = await claimConfirmationMail(pgx.worker, h);
    if (m === null || m === "ended" || m.requestId !== r.requestId)
      throw new Error("another e-mail was claimed");
    return h;
  };
  const row = async (h: string) => {
    const got = await queryRows<Record<string, unknown>>(
      pgx.app,
      sql`select * from confirmation_view(${h})`,
    );
    expect(got).toHaveLength(1);
    return got[0] ?? {};
  };
  const host = async (h: string) => {
    const v = (await viewConfirmationLink(pgx.app, h))?.targetHost;
    expect((await row(h))["target_host"]).toBe(v);
    return v;
  };
  /** The signed payload of `x` as it is stored. */
  const signed = async (x: string) =>
    (
      await queryRows<{ p: Record<string, unknown> }>(
        pgx.admin,
        sql`select convert_from(payload, 'UTF8')::jsonb as p from receipt_signatures
             where action_id = ${x}::uuid order by receipt_version desc limit 1`,
      )
    )[0]?.p ?? {};
  /** Setup only: replaces the signed bytes of the confirmed `x`, keeping both stored hashes right. */
  const store = (x: string, p: Record<string, unknown>) =>
    w.raw(sql`with s as (update receipt_signatures
        set payload = convert_to(${JSON.stringify(p)}::text, 'UTF8'),
            payload_sha256 = sha256(convert_to(${JSON.stringify(p)}::text, 'UTF8'))
        where action_id = ${x}::uuid returning payload_sha256)
      update receipt_confirmations c set receipt_payload_sha256 = s.payload_sha256
        from s where c.action_id = ${x}::uuid`);
  /** A link that would withdraw: `x` is confirmed, so the page shows that version whatever happens. */
  const confirmed = async (t: Client, user: string, x: string) => {
    const h = await link(t, user, x, "action");
    await pgx.app.transaction((tx) => confirmByLink(tx, h));
    return link(t, user, x, "action");
  };

  it("a published post names its site as signed, each org its own; the other columns are as before", async () => {
    const [x, y] = [await action(A, "cms.publish_post"), await action(B, "cms.publish_post")];
    const hx = await link(A, a, x, "action");
    const hy = await link(B, b, y, "action");
    expect((await signed(x))["target"]).toEqual({ host: "shop-a.example.com" });
    expect(await host(hx)).toBe("shop-a.example.com");
    expect(await host(hy)).toBe("shop-b.example.net");
    const got = await row(hx);
    expect(Object.keys(got)).toEqual(COLUMNS);
    const { verification } = await signed(x);
    expect(got).toEqual({
      type: "cms.publish_post",
      checks: (verification as { checks: unknown }).checks,
      agency_name: (await viewConfirmationLink(pgx.app, hx))?.agencyName,
      client_confirmed_version: null,
      target_host: "shop-a.example.com",
    });
    // no path, no id
    expect(JSON.stringify(got)).not.toMatch(new RegExp(`blog|${x}|${A.org}`));
  });

  it("the confirmed site stays when the site moves or goes; the other org's link is not touched", async () => {
    const [x, y] = [await action(A, "cms.publish_post"), await action(B, "cms.publish_post")];
    const hx = await confirmed(A, a, x);
    const hy = await link(B, b, y, "action");
    await site(A, "https://moved.example.org");
    expect(await host(hx)).toBe("shop-a.example.com");
    await w.raw(sql`update actions set type = 'http.request', target_kind = 'generic', workflow_id = null,
      site_id = null, post_id = null, draft_version = null, source_draft_digest = null
      where id = ${x}::uuid`);
    expect(await host(hx)).toBe("shop-a.example.com");
    expect(await host(hy)).toBe("shop-b.example.net");
  });

  it("an unconfirmed receipt whose site moved shows nothing, as before, not the new site", async () => {
    const h = await link(A, a, await action(A, "cms.publish_post"), "action");
    expect(await host(h)).toBe("shop-a.example.com");
    await site(A, "https://moved.example.org");
    expect(await viewConfirmationLink(pgx.app, h)).toBeNull();
  });

  it("the site is the one of the version the click acts on: the confirmed one, then the current one", async () => {
    const x = await action(A, "cms.publish_post");
    const first = await link(A, a, x, "action");
    await pgx.app.transaction((tx) => confirmByLink(tx, first));
    await site(A, "https://moved.example.org");
    await w.signAction(A, x, 2);
    const withdraw = await link(A, a, x, "action");
    expect((await row(withdraw))["client_confirmed_version"]).toBe(1);
    expect(await host(withdraw)).toBe("shop-a.example.com");
    await pgx.app.transaction((tx) => confirmByLink(tx, withdraw));
    const again = await link(A, a, x, "action");
    expect((await row(again))["client_confirmed_version"]).toBeNull();
    expect(await host(again)).toBe("moved.example.org");
  });

  it("every other type gives null, also when its signed bytes name a host", async () => {
    for (const type of ["woocommerce.update_product", "http.request", "cms.unpublish_post"]) {
      const x = await action(A, type);
      expect((await signed(x))["target"]).toEqual({ host: "shop-a.example.com" });
      expect(await host(await link(A, a, x, "action"))).toBeNull();
    }
    expect(await host(await link(A, a, await w.verification(A), "verification"))).toBeNull();
  });

  it("an absent or malformed host is null and never an error; the rest of the page still shows", async () => {
    const x = await action(A, "cms.publish_post");
    const h = await confirmed(A, a, x);
    const rest = await signed(x);
    delete rest["target"];
    await store(x, rest);
    expect(await host(h)).toBeNull();
    for (const target of [
      null,
      "shop-a.example.com",
      ["shop-a.example.com"],
      {},
      ...[
        null,
        7,
        true,
        {},
        ["shop-a.example.com"],
        "",
        " ",
        "localhost",
        "127.0.0.1",
        "Shop-A.example.com",
        "shop-a.example.com:8443",
        "shop-a.example.com/wp-admin",
        "https://shop-a.example.com",
        "user@shop-a.example.com",
        "shop-a.example.com\n",
        "<b>shop</b>.example.com",
        `${"a".repeat(300)}.example.com`,
      ].map((v) => ({ host: v })),
    ]) {
      await store(x, { ...rest, target });
      expect([target, await host(h)]).toEqual([target, null]);
      expect((await row(h))["type"]).toBe("cms.publish_post");
    }
    await store(x, { ...rest, target: { host: "shop-a.example.com" } });
    expect(await host(h)).toBe("shop-a.example.com");
  });

  it("the function keeps its owner's rights, its search path and its one caller", async () => {
    const [f] = await queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select p.prosecdef as definer, p.provolatile as volatile, p.proconfig as config,
                 p.proowner = c.proowner as same_owner,
                 (select array_agg(g.grantee::regrole::text) from aclexplode(p.proacl) g
                   where g.grantee <> p.proowner) as grantees
            from pg_proc p, pg_proc c
           where p.oid = 'confirmation_view(text)'::regprocedure
             and c.oid = 'confirmation_confirm(text)'::regprocedure`,
    );
    expect(f).toEqual({
      definer: true,
      volatile: "s",
      config: ["search_path=pg_catalog, public, pg_temp"],
      same_owner: true,
      grantees: ["levyrail_app"],
    });
  });
});
