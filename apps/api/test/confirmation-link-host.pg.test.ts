// REAL POSTGRES, ADR-034 §3.2: POST /public/confirmations/view names the site a post was published on
// (`target_host`), for a `cms.publish_post` only. Two agencies with a client org and a site each.
import { createHash, randomBytes } from "node:crypto";
import { ConfirmationViewV1 } from "@levyrail/contracts/api";
import {
  type ConfirmationReceiptKind,
  claimConfirmationMail,
  requestClientConfirmation,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Client, confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import { startDelegated } from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const KEYS = [
  "agency_display_name",
  "checks",
  "client_confirmed_version",
  "signature_status",
  "type",
  "verdict",
];

describePg("the site on the client's link page, over HTTP (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let app: ReturnType<typeof createApp>;
  let tenants: { t: Client; user: string; host: string }[];

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Lh");
    app = createApp({ db: pgx.app, apiKey: { pepper: PEPPER } });
    tenants = [];
    for (const [i, t] of (await w.clients()).entries()) {
      const user = await w.agent(t, "admin");
      const host = `shop-${String(i)}.example.com`;
      await w.address(t, user, `c${String(i)}@example.test`);
      await w.raw(
        sql`update cms_sites set base_url = ${`https://${host}/private-path`} where org_id = ${t.org}::uuid`,
      );
      tenants.push({ t, user, host });
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A VERIFIED, signed action of `type` on a post of the org's site, with its stored check. */
  const action = async (t: Client, type: string): Promise<string> => {
    const { action: id } = await startDelegated(pgx.app, t, t.keys[0]);
    await w.raw(sql`update actions x set type = ${type}, target_kind = 'cms_post',
        execution_mode = 'managed', workflow_id = gen_random_uuid(), site_id = s.id, post_id = '4242',
        draft_version = 1, source_draft_digest = ${"d".repeat(64)}
      from cms_sites s where x.id = ${id}::uuid and s.org_id = x.org_id`);
    await w.setAction(id, "VERIFIED");
    await w.raw(sql`with v as (
        insert into verification_results
          (id, org_id, action_id, job_id, "check", result, address_class, evidence, checked_at)
        values (gen_random_uuid(), ${t.org}::uuid, ${id}::uuid, gen_random_uuid(), 'http_check', 'pass',
                'public', '{"url":"https://hidden.example/a"}'::jsonb, now()) returning id)
      insert into action_events (id, seq, org_id, action_id, axis, from_status, to_status, actor_kind, source,
                                 data, occurred_at)
      select gen_random_uuid(), 1000, ${t.org}::uuid, ${id}::uuid, 'verification', 'PENDING', 'VERIFIED', 'system', 'verifier',
             jsonb_build_object('results', jsonb_build_array(v.id)), now() from v`);
    await w.signAction(t, id, 1);
    return id;
  };
  /** Asks for a link of `x`, sends it, and opens it: the text of the answer. */
  const view = async (t: Client, user: string, kind: ConfirmationReceiptKind, x: string) => {
    await w.raw(sql`delete from confirmation_request_mails`);
    const r = await withOrg(pgx.app, t.org, (tx) =>
      requestClientConfirmation(tx, { userId: user, kind, receiptId: x }),
    );
    if (r.outcome !== "requested") throw new Error(r.outcome);
    const token = randomBytes(16).toString("base64url");
    const m = await claimConfirmationMail(pgx.worker, createHash("sha256").update(token).digest("hex")); // prettier-ignore
    if (m === null || m === "ended" || m.requestId !== r.requestId)
      throw new Error("another e-mail was claimed");
    const answer = await app.request("/public/confirmations/view", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const text = await answer.text();
    expect(answer.status, text).toBe(200);
    return text;
  };

  it("a published post names its own org's site, without path or post id", async () => {
    for (const { t, user, host } of tenants) {
      const text = await view(t, user, "action", await action(t, "cms.publish_post"));
      const v = ConfirmationViewV1.parse(JSON.parse(text));
      expect(v.target_host).toBe(host);
      expect(Object.keys(v).sort()).toEqual([...KEYS, "target_host"].sort());
      expect(text).not.toMatch(/private-path|4242/);
      for (const other of tenants) if (other.t !== t) expect(text).not.toContain(other.host);
    }
  });

  it("another type and a verification have no such member, not a null", async () => {
    for (const { t, user, host } of tenants)
      for (const [kind, x] of [
        ["action", await action(t, "http.request")],
        ["verification", await w.verification(t)],
      ] as const) {
        const text = await view(t, user, kind, x);
        expect(Object.keys(JSON.parse(text) as object).sort(), kind).toEqual(KEYS);
        expect(text).not.toContain(host);
      }
  });

  it("the contract takes a public host of a published post, and nothing else", () => {
    const base = {
      type: "cms.publish_post",
      verdict: "VERIFIED",
      checks: [{ check: "title", result: "pass", checked_at: "2026-12-31T10:00:00.000Z" }],
      signature_status: "signed",
      agency_display_name: "Studio",
      client_confirmed_version: null,
    };
    const takes = (more: object) => ConfirmationViewV1.safeParse({ ...base, ...more }).success;
    expect(takes({})).toBe(true);
    expect(takes({ target_host: "shop.example.com" })).toBe(true);
    for (const target_host of ["https://shop.example.com", "localhost", "10.0.0.1", "", null])
      expect(takes({ target_host }), String(target_host)).toBe(false);
    expect(takes({ type: "http.request", target_host: "shop.example.com" })).toBe(false);
  });
});
