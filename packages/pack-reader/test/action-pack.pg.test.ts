// REAL POSTGRES: the files of an action receipt's pack (ADR-034 §4.2), read as the API and as the worker,
// in two tenants. The receipt file is the API's own answer, and nothing comes from a row unmapped.
import { randomBytes } from "node:crypto";
import {
  type EvidencePackAudience,
  createApiKey,
  publishedReceiptId,
  withOrgSnapshot,
} from "@levyrail/db";
import { PublicReceiptV1 } from "@levyrail/contracts/api";
import { packFiles } from "@levyrail/evidence-pack";
import { buildReceipt, projectPublicReceipt } from "@levyrail/receipt";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PEPPER, call } from "../../../apps/api/test/actions-harness.js";
import { verifiedAction } from "../../../apps/api/test/verified-action.js";
import { createApp } from "../../../apps/api/src/index.js";
import { type DelegatedTenant, delegatedTenant } from "../../db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "../../db/test/pg.js";
import { readActionPack } from "../src/index.js";

const ISS = "https://api.pack-reader.example";
const SETTINGS = { issuer: ISS, currency: "USD" };
const [KID, LIST_KID] = ["lr-202612-02d449a3", "lr-202612-9f72ea0c"] as const;
const CANARY = "never a field of the contract";
const text = (files: ReturnType<typeof packFiles>) =>
  Object.fromEntries(files.map((f) => [f.path, Buffer.from(f.data).toString("utf8")]));

describePg("the files of an action receipt's pack (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  const orgs: { t: DelegatedTenant; id: string }[] = [];
  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const [kid, byte, wait] of [[KID, 0x11, null], [LIST_KID, 0x22, "25 hours"]] as const) // prettier-ignore
      await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3, now() + $4::interval)", [kid, Buffer.alloc(32, byte), ISS, wait]); // prettier-ignore
    app = createApp({ db: pgx.app, apiKey: { pepper: PEPPER }, receiptIssuer: ISS });
    for (const label of ["Pr one", "Pr two"]) {
      const t = await delegatedTenant(pgx, label, 1_000_000n);
      orgs.push({ t, id: await verifiedAction(pgx, app, t, KID) });
    }
  });
  afterAll(async () => {
    await pgx.close();
  });
  const raw = (q: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });
  const publish = (org: string, receiptId: string, on: boolean) =>
    raw(sql`insert into receipt_publications (id, org_id, action_id, public, public_id, actor_user_id)
      select gen_random_uuid(), ${org}::uuid, ${receiptId}::uuid, ${on}, ${on ? randomBytes(16).toString("base64url") : null},
             (select id from users where org_id = ${org}::uuid limit 1)`);
  const read = (
    org: string,
    receiptId: string,
    audience: EvidencePackAudience,
    listKid: string | null = LIST_KID,
    db = pgx.app,
  ) =>
    // prettier-ignore
    withOrgSnapshot(db, org, (tx) =>
      readActionPack(tx, { kind: "action", receiptId, audience }, SETTINGS, listKid),
    );
  const files = async (
    org: string,
    receiptId: string,
    audience: EvidencePackAudience,
    db = pgx.app,
  ) => {
    // prettier-ignore
    const c = await read(org, receiptId, audience, LIST_KID, db);
    if (c === null) throw new Error("no pack");
    return text(packFiles({ kind: "action", receiptId, audience }, c, true));
  };

  it("holds the API's own answer, the evidence of the contract and the keys, the same for both readers", async () => {
    for (const { t, id } of orgs) {
      await raw(sql`update verification_results set evidence = evidence || jsonb_build_object('note', ${CANARY}::text)
                     where action_id = ${id}::uuid`);
      const f = await files(t.org, id, "private");
      expect(Object.keys(f)).toEqual(["README.txt", "receipt.json", "receipt.jws", "jwks.json", "evidence/http_check.json"]); // prettier-ignore
      expect(await files(t.org, id, "private", pgx.worker)).toEqual(f);
      const { key } = await createApiKey(pgx.admin, t.org, ["actions:read", "receipts:read"], { pepper: PEPPER, agentId: t.agent }); // prettier-ignore
      const answer: unknown = await (
        await call(app, "GET", `/v1/actions/${id}/receipt`, key)
      ).json();
      expect(JSON.parse(f["receipt.json"] ?? "")).toEqual(answer);
      const { results } = (answer as { verification: { results: unknown[] } }).verification;
      expect(JSON.parse(f["evidence/http_check.json"] ?? "")).toEqual(results[0]);
      expect(JSON.stringify(f)).not.toContain(CANARY);
      const jwks: unknown = await (
        await app.request("/.well-known/levyrail-receipt-keys.json")
      ).json();
      expect(JSON.parse(f["jwks.json"] ?? "")).toEqual(jwks);
    }
  });

  it("says that the org was erased, to both readers, and of that org only", async () => {
    const [a, b] = orgs;
    if (a === undefined || b === undefined) throw new Error("two tenants");
    const erased = async (o: typeof a, db = pgx.app) =>
      (await read(o.t.org, o.id, "private", null, db))?.orgErased;
    expect([await erased(a), await erased(b)]).toEqual([false, false]);
    await raw(sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id) values (${b.t.org}::uuid, now(), gen_random_uuid())`); // prettier-ignore
    for (const db of [pgx.app, pgx.worker])
      expect([await erased(a, db), await erased(b, db)]).toEqual([false, true]);
    await raw(sql`delete from org_content_erasures where org_id = ${b.t.org}::uuid`);
  });

  it("a receipt never published, or withdrawn, has no public pack, to either reader and in either org", async () => {
    for (const db of [pgx.app, pgx.worker]) {
      for (const { t, id } of orgs) {
        const has = async () => (await read(t.org, id, "public", LIST_KID, db)) !== null;
        expect(await has()).toBe(false);
        await publish(t.org, id, true);
        expect(await has()).toBe(true);
        await publish(t.org, id, false);
        expect(await has()).toBe(false);
        expect(await read(t.org, id, "private", LIST_KID, db)).not.toBeNull();
        await raw(sql`delete from receipt_publications where action_id = ${id}::uuid`);
      }
    }
  });

  it("a confirmation no key has signed yet is the newest state of its own receipt only, for both readers", async () => {
    const [a, b] = orgs;
    if (a === undefined || b === undefined) throw new Error("two tenants");
    const states = async (o: typeof a) => [
      (await read(o.t.org, o.id, "private"))?.stateAsOf,
      (await read(o.t.org, o.id, "private", LIST_KID, pgx.worker))?.stateAsOf,
    ];
    const before = await states(b);
    const at = "2097-01-01T00:00:00.000Z";
    await raw(sql`insert into receipt_confirmations (id, org_id, action_id, receipt_version, receipt_payload_sha256, party, user_id, confirmed_at)
      select gen_random_uuid(), org_id, action_id, receipt_version, payload_sha256, 'agency', ${a.t.user}::uuid, ${at}::timestamptz
        from receipt_signatures where action_id = ${a.id}::uuid`);
    expect((await read(a.t.org, a.id, "private"))?.confirmations).toEqual([]);
    expect(await states(a)).toEqual([at, at]);
    expect(await states(b)).toEqual(before);
    await raw(sql`delete from receipt_confirmations where action_id = ${a.id}::uuid`);
  });

  it("in public it is the public receipt without evidence; the state is that of the newest row", async () => {
    const [{ t, id } = orgs[0]!, other] = orgs; // eslint-disable-line @typescript-eslint/no-non-null-assertion
    await publish(t.org, id, true);
    const f = await files(t.org, id, "public");
    expect(Object.keys(f)).toEqual(["README.txt", "receipt.json", "receipt.jws", "jwks.json"]);
    const own = await withOrgSnapshot(pgx.app, t.org, (tx) => buildReceipt(tx, t.org, id, "USD", ISS)); // prettier-ignore
    expect(JSON.parse(f["receipt.json"] ?? "")).toEqual(projectPublicReceipt(own));
    for (const at of ["2099-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z"]) {
      await raw(
        sql`update receipt_signatures set signed_at = ${at}::timestamptz where action_id = ${id}::uuid`,
      );
      const checked = own.verification.results[0]?.checked_at ?? "";
      expect((await read(t.org, id, "public"))?.stateAsOf).toBe(at > checked ? at : checked);
    }
    // an event after the last check is a newer state of what the private receipt shows
    const late = "2098-01-01T00:00:00.000Z";
    await raw(
      sql`update action_events set occurred_at = ${late}::timestamptz where action_id = ${id}::uuid and seq = (select max(seq) from action_events where action_id = ${id}::uuid)`,
    );
    expect((await read(t.org, id, "private"))?.stateAsOf).toBe(late);
    expect((await read(t.org, id, "public"))?.stateAsOf).not.toBe(late);
    // the other tenant's receipt is not found, whoever reads
    for (const db of [pgx.app, pgx.worker])
      await expect(read(t.org, other?.id ?? "", "private", null, db)).rejects.toThrow("action not found"); // prettier-ignore
  });

  it("a parent's session gets no pack of its client, private or public; neither does another tenant", async () => {
    const [A, B] = orgs;
    if (A === undefined || B === undefined) throw new Error("two tenants");
    const parent = (of: string | null) =>
      raw(sql`update organizations set parent_org_id = ${of}::uuid where id = ${B.t.org}::uuid`);
    await publish(B.t.org, B.id, true);
    try {
      for (const of of [null, A.t.org]) {
        await parent(of);
        const [seen] = await withOrgSnapshot(pgx.app, A.t.org, (tx) =>
          queryRows<{ n: string }>(tx, sql`select count(*) as n from actions where id = ${B.id}::uuid`)); // prettier-ignore
        expect(Number(seen?.n)).toBe(of === null ? 0 : 1);
        for (const db of [pgx.app, pgx.worker]) {
          await expect(read(A.t.org, B.id, "private", null, db)).rejects.toThrow("action not found"); // prettier-ignore
          expect(await read(A.t.org, B.id, "public", null, db)).toBeNull();
        }
        expect(await read(B.t.org, B.id, "public")).not.toBeNull();
      }
      await expect(readActionPack(pgx.app, { kind: "action", receiptId: B.id, audience: "private" }, SETTINGS, null)).rejects.toThrow("no org"); // prettier-ignore
    } finally {
      await parent(null);
      await raw(sql`delete from receipt_publications where action_id = ${B.id}::uuid`);
    }
  });

  it("a published receipt that may no longer be shown has no public pack: the rule of its page", async () => {
    for (const { t, id } of orgs) {
      await publish(t.org, id, true);
      const page = async () => (await pgx.adminPool.query("select 1 from receipt_publications p, public_receipt_action(p.public_id) where p.action_id = $1", [id])).rowCount; // prettier-ignore
      // the summary's QR asks this alone, so it is held to the page's rule without the projection
      const qr = async (db = pgx.app) => (await withOrgSnapshot(db, t.org, (tx) => publishedReceiptId(tx, id))) !== null; // prettier-ignore
      expect([await page(), (await read(t.org, id, "public")) !== null]).toEqual([1, true]);
      expect([await qr(), await qr(pgx.worker)]).toEqual([true, true]);
      await raw(sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id) values (${t.org}::uuid, now(), gen_random_uuid())`); // prettier-ignore
      try {
        expect([await page(), await read(t.org, id, "public")]).toEqual([0, null]);
        expect([await qr(), await qr(pgx.worker)]).toEqual([false, false]);
        expect(await read(t.org, id, "private")).not.toBeNull();
      } finally {
        await raw(sql`delete from org_content_erasures where org_id = ${t.org}::uuid`);
        await raw(sql`delete from receipt_publications where action_id = ${id}::uuid`);
      }
    }
  });

  it("a public pack leaves out a signature that names the owner's host, and says so; the private one holds it", async () => {
    const { t, id } = orgs[0] ?? { t: { org: "" }, id: "" };
    await publish(t.org, id, true);
    // a connector read that the verdict does not cite: the receipt stays public (ADR-037 §4)
    const extra = "00000000-0000-7000-8000-00000000000b";
    await raw(sql`insert into verification_results (id, org_id, action_id, job_id, "check", result, evidence, checked_at, recorded_at)
      values (${extra}::uuid, ${t.org}::uuid, ${id}::uuid, gen_random_uuid(), 'connector_read', 'pass', '{}', now(), now())`);
    try {
      const f = await files(t.org, id, "public");
      expect(Object.keys(f)).toEqual(["README.txt", "receipt.json", "jwks.json"]);
      expect(f["README.txt"]).toContain("It names the owner's own address");
      // nor in the receipt's own file: the rest of it is the page's answer
      const own = await withOrgSnapshot(pgx.app, t.org, (tx) => buildReceipt(tx, t.org, id, "USD", ISS)); // prettier-ignore
      const { signatures, unsigned_reason, ...rest } = projectPublicReceipt(own) ?? {};
      const jws = signatures?.[0]?.jws ?? "";
      expect([jws.split(".").length, unsigned_reason]).toEqual([3, "not_signed_yet"]);
      expect(JSON.parse(f["receipt.json"] ?? "")).toEqual(rest);
      expect(PublicReceiptV1.safeParse(rest).success).toBe(true);
      expect(JSON.stringify(f)).not.toContain(jws);
      expect(await files(t.org, id, "public", pgx.worker)).toEqual(f);
      expect((await files(t.org, id, "private"))["receipt.json"]).toContain(jws);
      expect(await read(t.org, id, "public")).toMatchObject({ signaturesWithheld: true, signatures: [], confirmations: [] }); // prettier-ignore
      expect(await read(t.org, id, "private")).toMatchObject({ signaturesWithheld: false, signatures: [expect.any(String)] }); // prettier-ignore
    } finally {
      await raw(sql`delete from verification_results where id = ${extra}::uuid`);
      await raw(sql`delete from receipt_publications where action_id = ${id}::uuid`);
    }
  });

  it("names only the keys of its own JWS; a key that is not listed is an error, never a gap", async () => {
    const { t, id } = orgs[0] ?? { t: { org: "" }, id: "" };
    const kids = async (listKid: string | null) =>
      ((await read(t.org, id, "private", listKid))?.keys as { keys: { kid: string }[] }).keys.map((k) => k.kid); // prettier-ignore
    expect(await kids(null)).toEqual([KID]);
    expect((await kids(LIST_KID)).sort()).toEqual([KID, LIST_KID]);
    await expect(read(t.org, id, "private", "lr-202612-00000000")).rejects.toThrow("not listed");
    // A revoked key cannot be listed before #1401: the error names it, so the signer can tell its own.
    await raw(
      sql`update receipt_signing_keys set revoked_at = now(), revoke_reason = 'other', untrusted_from = created_at where kid = ${LIST_KID}`,
    );
    await expect(read(t.org, id, "private", LIST_KID)).rejects.toMatchObject({ name: "RevokedKeyError", kid: LIST_KID }); // prettier-ignore
    expect(await kids(null)).toEqual([KID]);
    await raw(
      sql`update receipt_signing_keys set revoked_at = null, revoke_reason = null, untrusted_from = null where kid = ${LIST_KID}`,
    );
    await raw(sql`delete from receipt_signatures where action_id = ${id}::uuid`);
    expect(await read(t.org, id, "private", null)).toMatchObject({ keys: null, signatures: [] });
  });

  it("two results of one check are one evidence file, a list of both", async () => {
    const { t, id } = orgs[1] ?? { t: { org: "" }, id: "" };
    const again = "00000000-0000-7000-8000-00000000000a";
    await raw(sql`insert into verification_results
      select (jsonb_populate_record(null::verification_results, to_jsonb(r) || jsonb_build_object('id', ${again}::text))).*
        from verification_results r where action_id = ${id}::uuid limit 1`);
    await raw(sql`update action_events set data = jsonb_set(data, '{results}', data->'results' || to_jsonb(${again}::text))
                   where action_id = ${id}::uuid and jsonb_typeof(data->'results') = 'array'`);
    const f = await files(t.org, id, "private");
    const { results } = (JSON.parse(f["receipt.json"] ?? "") as { verification: { results: { result_id: string }[] } }).verification; // prettier-ignore
    expect(results.map((r) => r.result_id)).toHaveLength(2);
    expect(JSON.parse(f["evidence/http_check.json"] ?? "")).toEqual(results);
  });

  it("a receipt that is not public has no public pack, and one with no check yet still has its time", async () => {
    const { t, id } = orgs[1] ?? { t: { org: "" }, id: "" };
    await publish(t.org, id, true);
    expect(await read(t.org, id, "public")).not.toBeNull();
    await raw(
      sql`delete from action_events where action_id = ${id}::uuid and axis = 'verification'`,
    );
    await raw(sql`update actions set verification_status = 'NOT_CHECKED', evidence_level = 'self_reported' where id = ${id}::uuid`); // prettier-ignore
    await raw(sql`delete from receipt_signatures where action_id = ${id}::uuid`);
    expect(await read(t.org, id, "public")).toBeNull();
    const c = await read(t.org, id, "private", null);
    const { events } = c?.receipt as { events: { occurred_at: string }[] };
    expect(c?.evidence).toEqual([]);
    expect(c?.stateAsOf).toBe(events.map((e) => e.occurred_at).sort().at(-1)); // prettier-ignore
  });

  it("an action just proposed, with no event, check or signature, has a pack of the time it was proposed", async () => {
    for (const { t } of orgs) {
      const { key } = await createApiKey(pgx.admin, t.org, ["actions:write"], { pepper: PEPPER, agentId: t.agent }); // prettier-ignore
      const body = {
        type: "http.request",
        payload: { method: "POST", url: "https://api.example.com/v1/x", summary: "New" },
        estimate: { amount_micros: "1000", currency: "USD" },
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      };
      const res = await call(app, "POST", "/v1/actions", key, body, `new-${t.org}`);
      expect(res.status).toBe(201);
      const { action_id: id } = (await res.json()) as { action_id: string };
      const c = await read(t.org, id, "private", null);
      expect(c).toMatchObject({ evidence: [], signatures: [], receipt: { events: [] } });
      const [row] = (await pgx.adminPool.query<{ at: Date }>("select created_at as at from actions where id = $1", [id])).rows; // prettier-ignore
      expect(c?.stateAsOf).toBe(row?.at.toISOString());
    }
  });
});
