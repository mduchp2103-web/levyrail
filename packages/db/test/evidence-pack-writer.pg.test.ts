// REAL POSTGRES: the signed list of an evidence pack (ADR-034 §4.2): its form, its builder and its writer.
// Two agencies with a client org each. The payload comes from the database; a malformed list, one that
// leaves out or makes up a signed confirmation, or another receipt's is never signed.
import { createHash, randomUUID } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PUBLIC_PROVIDER_HOSTS } from "@levyrail/contracts/api";
import { withOrg } from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const ISS = "https://levyrail.test";
type Entry = Record<string, unknown>;
type Kind = "action" | "verification";
type Job = { job: string; token: string; kind: Kind; receipt: string; audience: string };

/** RFC 8785 for strings, null, arrays and objects with ASCII keys. */
const jcs = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(jcs).join(",")}]`
    : v !== null && typeof v === "object"
      ? `{${Object.entries(v)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([k, x]) => `${JSON.stringify(k)}:${jcs(x)}`)
          .join(",")}}`
      : JSON.stringify(v);
const sha = (b: string) => createHash("sha256").update(b).digest("hex");
const file = (path: string, meaning: string, body: string | null = path): Entry => ({
  path,
  meaning,
  size: body === null ? null : String(body.length),
  sha256: body === null ? null : sha(body),
});
const README = file("README.txt", "readme");
const RECEIPT = file("receipt.json", "receipt");
const JWS = file("receipt.jws", "receipt_signature");
/** Every signed list has its PDF; the helpers below give its bytes unless a test says otherwise. */
const PDF = "%PDF";
const SUMMARY = file("summary.pdf", "summary", PDF);
const BASE = [README, RECEIPT, JWS, SUMMARY];
const without = (e: Entry, k: string) =>
  Object.fromEntries(Object.entries(e).filter(([x]) => x !== k));
const listOf = (...files: Entry[]) =>
  [...files].sort((a, b) => (String(a["path"]) < String(b["path"]) ? -1 : 1));

describePg("the writer of an evidence pack's list (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let second = "";
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Ew");
    const [k] = await queryRows<{ kid: string }>(
      pgx.admin,
      sql`select (add_receipt_signing_key('lr-202612-' || left(encode(sha256(decode(repeat('12', 32), 'hex')), 'hex'), 8),
                  decode(repeat('12', 32), 'hex'), ${ISS}, now() + interval '25 hours')).kid`,
    );
    second = k?.kid ?? "";
  });
  afterAll(async () => {
    await pgx.close();
  });

  const manifest = (j: Job, files: unknown, over: Entry = {}): Entry => ({
    schema: "levyrail.evidence_pack_manifest.v1",
    receipt_kind: j.kind,
    receipt_id: j.receipt,
    audience: j.audience,
    files,
    ...over,
  });
  /** The claimed job of `audience` of a receipt; the other due jobs are put off meanwhile. */
  const claim = async (t: Client, kind: Kind, receipt: string, audience = "private") => {
    const id = kind === "action" ? sql`${receipt}::uuid, null` : sql`null, ${receipt}::uuid`;
    await queryRows(pgx.admin, sql`select queue_evidence_packs(${t.org}::uuid, ${id})`);
    const others = (by: SQL) =>
      w.raw(sql`update evidence_pack_sign_jobs set run_after = run_after + ${by} where status = 'queued'
                  and (${receipt}::uuid, ${audience}) is distinct from (coalesce(action_id, verification_id), audience)`);
    await others(sql`interval '7 days'`);
    const [j] = await queryRows<Job>(
      pgx.worker,
      sql`select job_id as job, claim_token as token, receipt_kind as kind, receipt_id as receipt, audience
            from claim_evidence_pack_sign_job(1, 60)`,
    );
    await others(sql`interval '-7 days'`);
    if (j?.receipt !== receipt) throw new Error("no job to claim");
    return j;
  };
  const buf = (s: string | null) => (s === null ? null : Buffer.from(s));
  const input = async (j: Job, m: string, pdf: string | null = PDF) =>
    (
      await queryRows<{ p: Entry }>(
        pgx.worker,
        sql`select evidence_pack_sign_input(${j.job}::uuid, ${j.token}::uuid, ${buf(m)}::bytea, ${buf(pdf)}::bytea) as p`,
      )
    )[0]?.p ?? {};
  const record = async (
    j: Job,
    m: string,
    payload: string,
    o: { pdf?: string; kid?: string; signature?: string } = {},
  ) =>
    (
      await queryRows<{ r: boolean }>(
        pgx.worker,
        sql`select record_evidence_pack(${j.job}::uuid, ${j.token}::uuid, ${buf(m)}::bytea, ${buf(o.pdf ?? PDF)}::bytea,
              ${buf(payload)}::bytea, ${o.kid ?? w.kid}, decode(${o.signature ?? "22".repeat(64)}, 'hex')) as r`,
      )
    )[0]?.r;
  const end = async (j: Job) =>
    (
      await queryRows<{ r: boolean }>(
        pgx.worker,
        sql`select end_evidence_pack_sign_job(${j.job}::uuid, ${j.token}::uuid) as r`,
      )
    )[0]?.r;
  const signed = async (j: Job, files: Entry[], o: { pdf?: string; kid?: string } = {}) => {
    const m = jcs(manifest(j, files));
    return record(j, m, jcs({ ...(await input(j, m, o.pdf ?? PDF)), iss: ISS }), o);
  };
  const packs = (receipt: string) =>
    queryRows<{ audience: string; pdf: string | null; kid: string; org: string }>(
      pgx.admin,
      sql`select audience, encode(summary_pdf, 'escape') as pdf, kid, org_id as org from evidence_packs
           where ${receipt}::uuid in (action_id, verification_id) order by seq`,
    );
  /** A signed confirmation of the receipt; gives back its file's entry. */
  const confirmation = async (t: Client, kind: Kind, receipt: string, sign = true) => {
    const id = randomUUID();
    await w.raw(sql`insert into receipt_confirmations (id, org_id, action_id, verification_id, receipt_version,
        receipt_payload_sha256, party, user_id, confirmed_at)
      values (${id}::uuid, ${t.org}::uuid, ${kind === "action" ? receipt : null}::uuid,
        ${kind === "action" ? null : receipt}::uuid, 1, sha256('x'), 'agency', ${await w.agent(t)}::uuid, now())`);
    if (sign)
      await w.raw(sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature)
        values (gen_random_uuid(), ${t.org}::uuid, ${id}::uuid, ${w.kid}, '{}', sha256('{}'), decode(repeat('22', 64), 'hex'))`);
    return file(`confirmations/${id}.jws`, "confirmation");
  };
  const malformed = /malformed list/;
  const undecided = sql`verifications set state = 'reading', verdict = null, decided_at = null, matched_by = null`;
  const changed = /receipt_content_changed/;

  it("the payload is exactly the six keys of the schema without iss, for each kind and audience", async () => {
    const [A, B] = await w.clients();
    for (const [t, kind, receipt] of [
      [A, "action", await w.action(A)],
      [B, "verification", await w.verification(B)],
    ] as const)
      for (const audience of ["private", "private_withheld"]) {
        const j = await claim(t, kind, receipt, audience);
        const files = listOf(
          ...BASE,
          file("jwks.json", "public_keys"),
          file("anchors/2026-12-24.json", "merkle_inclusion"),
          file("anchors/2026-12-24.root", "merkle_root"),
          file("anchors/2026-12-24.tst", "timestamp_token"),
          file("evidence/rest_readback.json", "evidence"),
          file("snapshot/post_status.json", "snapshot", audience === "private" ? "{}" : null),
          await confirmation(t, kind, receipt),
        );
        expect(await input(j, jcs(manifest(j, files)), "%PDF")).toEqual({
          schema: "levyrail.evidence_pack.v1",
          receipt_kind: kind,
          receipt_id: receipt,
          audience,
          files_sha256: sha(jcs(files)),
          file_count: "11",
        });
        expect(await signed(j, files, { pdf: "%PDF" })).toBe(true);
        // each audience has its own list of the same receipt, with the confirmations so far
        await w.raw(sql`delete from confirmation_signatures where org_id = ${t.org}::uuid`);
        expect((await packs(receipt)).at(-1)).toEqual({
          audience,
          pdf: "%PDF",
          kid: w.kid,
          org: t.org,
        });
      }
  });

  it("refuses every list that is not the exact form of v1, or is another receipt's", async () => {
    const [A] = await w.clients();
    const receipt = await w.action(A);
    const j = await claim(A, "action", receipt);
    const good = manifest(j, BASE);
    const text = jcs(good);
    await input(j, text);
    const at = (i: number, over: Entry) =>
      manifest(
        j,
        BASE.map((e, n) => (n === i ? { ...e, ...over } : e)),
      );
    const plus = (...e: Entry[]) => manifest(j, listOf(...BASE, ...e));
    const lists: [string, string | Entry][] = [
      ["a line feed after it", `${text}\n`],
      ["not in RFC 8785 form", JSON.stringify(good, null, 1)],
      ["a byte order mark", `\ufeff${text}`],
      ["a duplicate key", `${text.slice(0, -1)},"schema":"levyrail.evidence_pack_manifest.v1"}`],
      ["not JSON", text.slice(0, -1)],
      ["an array", "[]"],
      ["schema v2", manifest(j, BASE, { schema: "levyrail.evidence_pack_manifest.v2" })],
      ["an extra key", manifest(j, BASE, { created_at: "x" })],
      ["a key missing", without(good, "audience")],
      ["another audience", manifest(j, BASE, { audience: "private_withheld" })],
      ["another receipt", manifest(j, BASE, { receipt_id: randomUUID() })],
      ["the other kind", manifest(j, BASE, { receipt_kind: "verification" })],
      ["files as an object", manifest(j, {})],
      ["no files", manifest(j, [])],
      ["an entry that is no object", manifest(j, [...BASE, "x"])],
      ["an extra key in an entry", at(1, { note: "x" })],
      ["a key missing in an entry", manifest(j, [README, without(RECEIPT, "meaning"), JWS, SUMMARY])],
      ["an unknown meaning", at(1, { meaning: "invoice" })],
      ["a meaning that does not allow the path", at(1, { meaning: "summary" })],
      ["a size as a number", at(1, { size: 10 })],
      ["a size with a leading zero", at(1, { size: "010" })],
      ["a size over 25 MiB", at(1, { size: "26214401" })],
      ["an upper-case hash", at(1, { sha256: "A".repeat(64) })],
      ["a hash as a number", text.replace(`"sha256":"${String(RECEIPT["sha256"])}"`, `"sha256":${"1".repeat(64)}`)], // prettier-ignore
      ["a null hash beside a size", at(1, { sha256: null })],
      ["a null size and hash", at(1, { size: null, sha256: null })],
      ["not sorted", manifest(j, [...BASE].reverse())],
      ["a path twice", manifest(j, [README, RECEIPT, RECEIPT, JWS, SUMMARY])],
      ["no README.txt", manifest(j, [RECEIPT, JWS, SUMMARY])],
      ["no receipt.json", manifest(j, [README, JWS, SUMMARY])],
      ["manifest.jws in its own list", plus(file("manifest.jws", "receipt"))],
      ["a path that leaves the pack", plus(file("../receipt.json", "receipt"))],
      ["a period that is no date", plus(file("anchors/2026-02-31.root", "merkle_root"))],
      ["an anchor file of another suffix", plus(file("anchors/2026-02-01.root", "timestamp_token"))],
      ["a check label with a capital", plus(file("evidence/Post.json", "evidence"))],
      ["a line feed after a path", plus(file("evidence/post.json\n", "evidence"))],
      ["an upper-case confirmation id", plus(file(`confirmations/${randomUUID().toUpperCase()}.jws`, "confirmation"))],
      ["a snapshot withheld from a private list", plus(file("snapshot/a.json", "snapshot", null))],
      ["a re-check, which has no rows yet", plus(file(`rechecks/${randomUUID()}/receipt.json`, "recheck_receipt"))],
      ["over 250 MiB in all", plus(...Array.from({ length: 10 }, (_, i) => ({ ...file(`evidence/c${String(i)}.json`, "evidence"), size: "26214400" })))],
      ["another PDF", at(3, { sha256: sha("%PDX") })],
    ]; // prettier-ignore
    for (const [name, m] of lists)
      await expectDbError(input(j, typeof m === "string" ? m : jcs(m)), malformed).catch(
        (e: unknown) => {
          throw new Error(`${name}: ${String(e)}`);
        },
      );
    const bare = jcs(manifest(j, [README, RECEIPT, JWS]));
    for (const [m, bytes] of [
      [bare, null], // the worker built none: a signed list always has it (§4.3)
      [bare, PDF],
      [text, null],
      [text, "%PDX"],
      [jcs(at(3, { size: "0", sha256: sha("") })), ""],
      [text, "%PDF "],
    ] as const)
      // prettier-ignore
      await expectDbError(input(j, m, bytes), malformed);
    const h = await claim(A, "action", receipt, "private_withheld");
    await input(h, jcs(manifest(h, listOf(...BASE, file("snapshot/a.json", "snapshot", null)))));
    for (const e of [
      file("snapshot/a.json", "snapshot", "{}"),
      file("evidence/a.json", "evidence", null),
    ])
      // prettier-ignore
      await expectDbError(input(h, jcs(manifest(h, listOf(...BASE, e)))), malformed);
    expect(await packs(receipt)).toEqual([]);
  });

  it("a list holds the receipt's signatures and every signed confirmation of it, and no other", async () => {
    const [A, B] = await w.clients();
    for (const kind of ["action", "verification"] as const) {
      const make = (t: Client) => (kind === "action" ? w.action(t) : w.verification(t));
      const [x, other] = [await make(A), await make(B)];
      const j = await claim(A, kind, x);
      const [one, two] = [await confirmation(A, kind, x), await confirmation(A, kind, x)];
      const waiting = await confirmation(A, kind, x, false);
      const foreign = await confirmation(B, kind, other);
      const m = (...files: Entry[]) => jcs(manifest(j, listOf(...files)));
      await input(j, m(...BASE, one, two));
      for (const files of [
        [...BASE, one],
        BASE,
        [README, RECEIPT, SUMMARY, one, two],
        [...BASE, one, two, waiting],
        [...BASE, one, two, foreign],
      ])
        await expectDbError(input(j, m(...files)), changed);
      // a confirmation signed between the build and the record
      const old = m(...BASE, one, two);
      const payload = jcs({ ...(await input(j, old)), iss: ISS });
      await confirmation(A, kind, x);
      await expectDbError(record(j, old, payload), changed);
    }
    const unsigned = await w.verification(A, "VERIFIED", false);
    const u = await claim(A, "verification", unsigned);
    await expectDbError(input(u, jcs(manifest(u, BASE))), changed);
    expect(await signed(u, [README, RECEIPT, SUMMARY])).toBe(true);
  });

  it("stores the list once; a new one replaces it and takes over the PDF; both end the job", async () => {
    const [A, B] = await w.clients();
    const [x, y] = [await w.action(A), await w.action(B)];
    const files = BASE;
    expect(await signed(await claim(B, "action", y), files, { pdf: "%PDF" })).toBe(true);
    expect(await signed(await claim(A, "action", x), files, { pdf: "%PDF" })).toBe(true);
    expect(await signed(await claim(A, "action", x, "private_withheld"), files, { pdf: "%PDF" })).toBe(true); // prettier-ignore
    expect(await signed(await claim(A, "action", x), files, { pdf: "%PDF" })).toBe(false);
    const row = { audience: "private", kid: w.kid, org: A.org, pdf: "%PDF" };
    const withheld = { ...row, audience: "private_withheld" };
    expect(await packs(x)).toEqual([row, withheld]);
    // another key signs the same list again (a revocation); a changed list is a new one
    await w.raw(sql`update receipt_signing_keys set activated_at = now() - interval '1 minute' where kid = ${second}`); // prettier-ignore
    expect(await signed(await claim(A, "action", x), files, { pdf: "%PDF", kid: second })).toBe(true); // prettier-ignore
    const now = listOf(...files, file("evidence/a.json", "evidence"));
    expect(await signed(await claim(A, "action", x), now, { pdf: "%PDF" })).toBe(true);
    expect(await packs(x)).toEqual([
      { ...row, pdf: null },
      withheld,
      { ...row, pdf: null, kid: second },
      row,
    ]);
    expect(await packs(y)).toEqual([{ ...row, org: B.org }]);
    const open = await queryRows<{ s: string }>(
      pgx.admin,
      sql`select distinct status as s from evidence_pack_sign_jobs where action_id in (${x}::uuid, ${y}::uuid)
            and audience = 'private'`,
    );
    expect(open).toEqual([{ s: "done" }]);
  });

  it("refuses other bytes, an unusable key, a dead claim and an erased org", async () => {
    const [A, B] = await w.clients();
    const j = await claim(A, "action", await w.action(A));
    const m = jcs(manifest(j, BASE));
    const p = { ...(await input(j, m)), iss: ISS };
    for (const over of [{ file_count: 3 }, { file_count: "5" }, { note: "x" }])
      // prettier-ignore
      await expectDbError(record(j, m, jcs({ ...p, ...over })), changed);
    await expectDbError(record(j, m, `${jcs(p)} `), changed);
    // the issuer of another key: a fault of the worker's configuration, not of the rows (as 0175)
    await expectDbError(record(j, m, jcs({ ...p, iss: "https://other.test" })), /receipt_key_unusable/); // prettier-ignore
    for (const bad of ["{", "[]", "null", jcs(without(p, "iss")), jcs({ ...p, iss: 1 })])
      await expectDbError(record(j, m, bad), /malformed input/);
    await expectDbError(record(j, m, jcs(p), { signature: "22".repeat(63) }), /malformed input/);
    await w.raw(sql`update receipt_signing_keys set activated_at = now() + interval '1 hour' where kid = ${second}`); // prettier-ignore
    for (const kid of [second, "lr-202612-00000000"])
      await expectDbError(record(j, m, jcs(p), { kid }), /receipt_key_unusable/);
    for (const state of [
      sql`revoked_at = now(), revoke_reason = 'compromised', untrusted_from = now()`,
      sql`retired_at = now()`,
    ]) {
      await w.raw(sql`update receipt_signing_keys set activated_at = now() - interval '1 hour', revoked_at = null, revoke_reason = null, untrusted_from = null,
                        retired_at = null where kid = ${second}`);
      await w.raw(sql`update receipt_signing_keys set ${state} where kid = ${second}`); // prettier-ignore
      await expectDbError(record(j, m, jcs(p), { kid: second }), /receipt_key_unusable/);
    }
    for (const bad of [
      { ...j, token: randomUUID() },
      { ...j, job: randomUUID() },
    ]) {
      await expectDbError(input(bad, m), /not a live signing claim/);
      await expectDbError(record(bad, m, jcs(p)), /not a live signing claim/);
      expect(await end(bad)).toBe(false);
    }
    await expectDbError(end(j), /still signable/);
    // the other org's job never takes this list
    const k = await claim(B, "action", await w.action(B));
    await expectDbError(record(k, m, jcs(p)), malformed);
    await w.markErased(A.org);
    await expectDbError(input(j, m), /receipt_org_erased/);
    await expectDbError(record(j, m, jcs(p)), /receipt_org_erased/);
    expect(await end(j)).toBe(true);
    await w.raw(sql`update evidence_pack_sign_jobs set lease_until = now() - interval '1 second' where id = ${k.job}::uuid`); // prettier-ignore
    await expectDbError(input(k, jcs(manifest(k, BASE))), /not a live signing claim/);
    expect(await end(k)).toBe(false);
    expect(await packs(j.receipt)).toEqual([]);
    await w.raw(sql`delete from evidence_pack_sign_jobs where id = ${k.job}::uuid`); // else claimed next
  });

  it("a job of a sandbox action, an open one or an undecided verification signs nothing (ADR-018a §2.5)", async () => {
    for (const t of await w.clients())
      for (const state of [
        sql`actions set sandbox = true`,
        sql`actions set execution_status = 'DISPATCHING', verification_status = 'NOT_CHECKED'`,
        null,
      ]) {
        const j = state === null ? await claim(t, "verification", await w.verification(t)) : await claim(t, "action", await w.action(t)); // prettier-ignore
        const m = jcs(manifest(j, BASE));
        const payload = jcs({ ...(await input(j, m)), iss: ISS });
        await w.raw(sql`update ${state ?? undecided} where id = ${j.receipt}::uuid`);
        await expectDbError(input(j, m), /this receipt is not signed/);
        await expectDbError(record(j, m, payload), /this receipt is not signed/);
        expect(await packs(j.receipt)).toEqual([]);
        expect(await end(j)).toBe(true);
      }
  });

  it("a public list is signed only while the receipt is public, and holds no evidence", async () => {
    const [A] = await w.clients();
    const x = await w.action(A);
    const user = await w.person(A, "owner");
    const publish = (on: boolean) =>
      w.raw(sql`insert into receipt_publications (id, org_id, action_id, public, public_id, actor_user_id)
                values (gen_random_uuid(), ${A.org}::uuid, ${x}::uuid, ${on}, ${on ? "A".repeat(22) : null}, ${user}::uuid)`);
    await publish(true);
    const j = await claim(A, "action", x, "public");
    const m = jcs(manifest(j, BASE));
    // this fixture's action has no public evidence: published once, it is not eligible now
    await expectDbError(input(j, m), changed);
    // setup only: from here on every action is eligible
    await pgx.admin.execute(sql`create or replace function receipt_publishable(p_action uuid) returns boolean language sql as 'select true'`); // prettier-ignore
    await input(j, m);
    for (const e of [
      file("evidence/a.json", "evidence"),
      file("snapshot/a.json", "snapshot"),
      file("snapshot/a.json", "snapshot", null),
    ])
      // prettier-ignore
      await expectDbError(input(j, jcs(manifest(j, listOf(...BASE, e)))), malformed);
    await expectDbError(end(j), /still signable/);
    await publish(false);
    await expectDbError(input(j, m), changed);
    expect(await end(j)).toBe(true);
    await w.raw(sql`delete from receipt_publications where action_id = ${x}::uuid`);
    await publish(true);
    expect(await signed(await claim(A, "action", x, "public"), BASE)).toBe(true);
    expect((await packs(x)).map((r) => r.audience)).toEqual(["public"]);
  });

  it("a public list never holds a signature that names the owner's host; a provider's host is shown", async () => {
    // every action is eligible since the case above; the rule under test is ADR-037 §4's
    for (const t of await w.clients()) {
      const user = await w.person(t, "owner");
      const signedHost = async (host: string | null, connector = true) => {
        const x = await w.action(t);
        const p = Buffer.from(JSON.stringify(host === null ? {} : { target: { host } }));
        await w.raw(sql`update receipt_signatures set payload = ${p}::bytea, payload_sha256 = sha256(${p}::bytea)
                         where action_id = ${x}::uuid`);
        await w.raw(sql`insert into verification_results (id, org_id, action_id, job_id, "check", result, evidence, checked_at, recorded_at)
            values (gen_random_uuid(), ${t.org}::uuid, ${x}::uuid, gen_random_uuid(), ${connector ? "connector_read" : "rest_readback"}, 'pass', '{}', now(), now())`);
        await w.raw(sql`insert into receipt_publications (id, org_id, action_id, public, public_id, actor_user_id)
          values (gen_random_uuid(), ${t.org}::uuid, ${x}::uuid, true, ${randomUUID().replaceAll("-", "").slice(0, 21) + "A"}, ${user}::uuid)`);
        return x;
      };
      const bare = [README, RECEIPT, SUMMARY, file("jwks.json", "public_keys")];
      const list = async (x: string, files: Entry[], audience = "public") => {
        await w.raw(sql`delete from evidence_pack_sign_jobs where action_id = ${x}::uuid`);
        const j = await claim(t, "action", x, audience);
        return input(j, jcs(manifest(j, listOf(...files))));
      };
      for (const host of ["shop.example.com", "x.myshopify.com", null]) {
        const x = await signedHost(host);
        const c = await confirmation(t, "action", x);
        expect((await list(x, bare))["file_count"]).toBe("4");
        for (const e of [
          JWS,
          c,
          file("anchors/2026-12-24.json", "merkle_inclusion"),
          file("anchors/2026-12-24.root", "merkle_root"),
          file("anchors/2026-12-24.tst", "timestamp_token"),
        ])
          await expectDbError(list(x, [...bare, e]), changed);
        // the owner's own pack still has them all
        expect((await list(x, [...BASE, c], "private"))["file_count"]).toBe("5");
      }
      for (const x of [
        await signedHost("api.notion.com"),
        await signedHost("shop.example.com", false),
      ]) {
        await expectDbError(list(x, bare), changed);
        expect((await list(x, BASE))["file_count"]).toBe("4");
      }
    }
  });

  it("a session that does not see the receipt is told that its signatures are not public", async () => {
    const [A, B] = await w.clients();
    const x = await w.action(A);
    const ask = async (db: Parameters<typeof queryRows>[0], id = x) =>
      (
        await queryRows<{ ok: boolean }>(
          db,
          sql`select receipt_signatures_public(${id}::uuid) as ok`,
        )
      )[0]?.ok;
    expect(await withOrg(pgx.app, A.org, (tx) => ask(tx))).toBe(true);
    expect(await withOrg(pgx.app, B.org, (tx) => ask(tx))).toBe(false);
    expect(await ask(pgx.app)).toBe(false);
    expect(await ask(pgx.admin, randomUUID())).toBe(false);
  });

  it("the database's provider hosts are the contract's", async () => {
    const [r] = await queryRows<{ d: string }>(
      pgx.admin,
      sql`select pg_get_functiondef('receipt_signatures_public(uuid)'::regprocedure) as d`,
    );
    const array = /ARRAY\[([^\]]*)\]/.exec(r?.d ?? "")?.[1] ?? "";
    expect([...array.matchAll(/'([^']+)'/g)].map((m) => m[1])).toEqual([...PUBLIC_PROVIDER_HOSTS]);
  });
});
