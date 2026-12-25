// REAL POSTGRES: the worker's anchor_timestamp job (ADR-035 §3.2–§3.4, §4 Jobs, §9 Worker), against
// a fake authority: recorded answers of packages/rfc3161's throw-away units and answers derived from
// them (one thing changed, re-encoded), and a local unit that answers the worker's own request with
// `openssl ts -reply`. The tables are global and hold no tenant data; batches and jobs, which the job
// does not write, are written here as the owner.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AnchorJob, claimAnchorJobs, recordAnchorTimestampAttempt } from "@levyrail/db";
import * as asn1js from "asn1js";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { anchorPassDeps, runAnchorPass } from "../src/anchor-pass.js";
import { type AnchorTimestampDeps, genTimeRfc3339, runAnchorTimestamp } from "../src/anchor-timestamp-job.js"; // prettier-ignore
import { type TsaSetup, tsaSetup } from "../src/anchor-tsa.js";
import { anchorTimestampSetup } from "../src/main.js";
import { FAKE_POLICY, type FakeTsa, TSA_HOST, startFakeTsa } from "./tsa-fake.js";

const dir = join(import.meta.dirname, "../../../packages/rfc3161/test/vectors");
const read = (name: string) => new Uint8Array(readFileSync(join(dir, name)));
const pem = (name: string) => readFileSync(join(dir, name), "utf8");
const vectors = JSON.parse(readFileSync(join(dir, "vectors.json"), "utf8")) as Record<string, string>; // prettier-ignore
const GEN = new Date(vectors["gen_time"] ?? "");
const ROOT = Buffer.from(vectors["root_hex"] ?? "", "hex");
const NONCE = Uint8Array.from(Buffer.from(vectors["nonce_hex"] ?? "", "hex"));
const GRANTED = read("granted.tsr");
/** A credential and a URL query that must never be stored or logged. */
const AUTH = "Basic c2VjcmV0LXRzYS1jcmVkZW50aWFsLW1hcmtlcg==";
const URL_MARK = "k=url-marker-7f3e";

// ---- answers derived from the recorded one: one thing changed, re-encoded (as rfc3161's tests) ----
const members = (b: asn1js.BaseBlock | undefined): asn1js.BaseBlock[] =>
  b instanceof asn1js.Constructed ? b.valueBlock.value : [];
const at = (b: asn1js.BaseBlock, ...path: number[]): asn1js.BaseBlock =>
  path.reduce((x, i) => {
    const next = members(x)[i];
    if (next === undefined) throw new Error(`no member ${String(i)}`);
    return next;
  }, b);
function constructed(b: asn1js.BaseBlock): asn1js.Constructed {
  if (!(b instanceof asn1js.Constructed)) throw new Error("not a constructed block");
  return b;
}
function octets(b: asn1js.BaseBlock): asn1js.OctetString {
  if (!(b instanceof asn1js.OctetString)) throw new Error("not an OCTET STRING");
  return b;
}
function shorten(b: asn1js.BaseBlock): void {
  b.lenBlock.longFormUsed = false;
  for (const c of members(b)) shorten(c);
}
/** The answer with its SignerInfo (and SignedData) open for a change. */
function tamper(change: (signerInfo: asn1js.Constructed, signedData: asn1js.Constructed) => void) {
  const outer = asn1js.fromDER(GRANTED.slice().buffer).result;
  const signedData = constructed(at(outer, 1, 1, 0));
  change(constructed(at(signedData, 4, 0)), signedData);
  shorten(outer);
  return new Uint8Array(outer.toBER(false));
}
const OID = { md: "1.2.840.113549.1.9.4", sc2: "1.2.840.113549.1.9.16.2.47" };
const attributes = (si: asn1js.Constructed) => members(at(si, 3));
const attribute = (si: asn1js.Constructed, oid: string) => {
  const found = attributes(si).find((a) => at(a, 0).toString().includes(oid));
  if (found === undefined) throw new Error(`no attribute ${oid}`);
  return constructed(found);
};
/** Flips one bit of the OCTET STRING at `parent[index]` (replaced, so it re-encodes). */
function flip(parent: asn1js.BaseBlock, index: number, position = 0) {
  const block = octets(at(parent, index));
  const copy = Uint8Array.from(block.valueBlock.valueHexView);
  copy[position] = (copy[position] ?? 0) ^ 1;
  members(parent)[index] = new asn1js.OctetString({ valueHex: copy.buffer });
}
const withStatus = (status: number, keepToken: boolean) => {
  const outer = asn1js.fromDER(GRANTED.slice().buffer).result;
  const token = at(outer, 1);
  const info = new asn1js.Sequence({ value: [new asn1js.Integer({ value: status })] });
  return new Uint8Array(new asn1js.Sequence({ value: keepToken ? [info, token] : [info] }).toBER(false)); // prettier-ignore
};
const grantedWith = (cms: Uint8Array) => {
  const status = new asn1js.Sequence({ value: [new asn1js.Integer({ value: 0 })] });
  return new Uint8Array(new asn1js.Sequence({ value: [status, asn1js.fromDER(cms.slice().buffer).result] }).toBER(false)); // prettier-ignore
};

describe("genTimeRfc3339", () => {
  it("writes the token's GeneralizedTime as RFC 3339, every digit kept; past microseconds is null", () => {
    expect(genTimeRfc3339("20261224013255Z")).toBe("2026-12-24T01:32:55Z");
    expect(genTimeRfc3339("20261224013255.000123Z")).toBe("2026-12-24T01:32:55.000123Z");
    expect(genTimeRfc3339("20261224013255.0001234Z")).toBeNull();
  });
});

describe("tsaSetup (ADR-035 §3.2)", () => {
  const trust = pem("ca.crt");
  it.each([
    [{}, "anchor_tsa_off reason=url_unset"],
    [{ LEVYRAIL_TSA_URL: "http://tsa.example/x", LEVYRAIL_TSA_TRUST: trust }, "anchor_tsa_off reason=url_malformed"], // prettier-ignore
    [{ LEVYRAIL_TSA_URL: "https://u:p@tsa.example/x", LEVYRAIL_TSA_TRUST: trust }, "anchor_tsa_off reason=url_malformed"], // prettier-ignore
    [{ LEVYRAIL_TSA_URL: "https://tsa.example/x" }, "anchor_tsa_off reason=trust_unset"],
    [{ LEVYRAIL_TSA_URL: "https://tsa.example/x", LEVYRAIL_TSA_TRUST: trust, LEVYRAIL_TSA_POLICY_OID: "1.x" }, "anchor_tsa_off reason=policy_malformed"], // prettier-ignore
    [{ LEVYRAIL_TSA_URL: "https://tsa.example/x", LEVYRAIL_TSA_TRUST: trust, LEVYRAIL_TSA_AUTH: "Basic a\r\nX: y" }, "anchor_tsa_off reason=auth_malformed"], // prettier-ignore
    [{ LEVYRAIL_TSA_URL: "https://tsa.example/x", LEVYRAIL_TSA_TRUST: trust, LEVYRAIL_TSA_AUTH: AUTH }, "anchor_tsa_on"], // prettier-ignore
  ])("%j gives %s, never the URL or the credential", (env, note) => {
    const s = tsaSetup(env);
    expect(s.notes).toEqual([note]);
    expect(s.tsa === null).toBe(note !== "anchor_tsa_on");
  });

  it("the worker logs anchor_tsa_off once at start when the URL is unset", () => {
    const lines: string[] = [];
    expect(anchorTimestampSetup({ LEVYRAIL_TSA_AUTH: AUTH }, (l) => lines.push(l))).toBeNull();
    expect(lines).toEqual(["anchor_tsa_off reason=url_unset"]);
  });
});

describePg("anchor_timestamp job (ADR-035 §3.2–§3.4, real Postgres)", () => {
  let pgx: FreshPostgres;
  let fake: FakeTsa;
  const lines: string[] = [];
  let day = 0;
  const q = <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    pgx.adminPool.query<T>(text, values);
  const asOwner = async (text: string, values: unknown[]) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      await c.query(text, values);
      await c.query("commit");
    } finally {
      c.release();
    }
  };
  /** A batch with `root`, built at `builtAt` (else the database's now). */
  const batch = async (root: Buffer = randomBytes(32), builtAt?: Date) => {
    day += 1;
    const cut = new Date(Date.UTC(2025, 0, 1 + day));
    const r = await q<{ id: string }>(
      `with j as (insert into receipt_anchor_jobs (id, kind, status, run_after)
                  values (gen_random_uuid(), 'anchor_build', 'done', now()) returning id)
       insert into receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
       select gen_random_uuid(), $1::date, $2, 16, $3, j.id from j returning id`,
      [new Date(cut.getTime() - 86_400_000).toISOString().slice(0, 10), cut, root],
    );
    const id = r.rows[0]?.id ?? "";
    if (builtAt !== undefined) await asOwner("update receipt_anchor_batches set built_at = $2 where id = $1", [id, builtAt]); // prettier-ignore
    await q(`insert into receipt_anchor_jobs (id, kind, batch_id, status, run_after)
             values (gen_random_uuid(), 'anchor_timestamp', $1, 'queued', now())`, [id]); // prettier-ignore
    return id;
  };
  const claim = async (): Promise<AnchorJob> => {
    const [j] = await claimAnchorJobs(pgx.worker, 1, 300, ["anchor_timestamp"]);
    if (j === undefined) throw new Error("fixture: no timestamp job claimed");
    return j;
  };
  const due = (b: string) => q("update receipt_anchor_jobs set run_after = now() where batch_id = $1 and status = 'queued'", [b]); // prettier-ignore
  const rows = async (b: string) =>
    (
      await q<{ attempt: number; outcome: string | null; reason: string | null; tsa: string | null; gen: string | null; token: Buffer | null; nonce: Buffer }> // prettier-ignore
      (
        `select attempt, outcome, reason, tsa, to_json(gen_time) #>> '{}' as gen, token, nonce
           from receipt_anchor_timestamps where batch_id = $1 order by attempt`,
        [b],
      )
    ).rows;
  const states = async (b: string) =>
    (await q<{ state: string }>("select state from receipt_anchor_timestamp_events where batch_id = $1 order by seq", [b])).rows.map((r) => r.state); // prettier-ignore
  const jobOf = async (b: string) =>
    (await q<{ status: string; run_after: Date }>("select status, run_after from receipt_anchor_jobs where batch_id = $1 and kind = 'anchor_timestamp'", [b])).rows[0]; // prettier-ignore
  const setup = (path: string, env: Record<string, string> = {}, timeoutMs = 2_000): TsaSetup => {
    const s = tsaSetup(
      { LEVYRAIL_TSA_URL: `${fake.url(path)}?${URL_MARK}`, LEVYRAIL_TSA_AUTH: AUTH, LEVYRAIL_TSA_TRUST: fake.trustPem, ...env }, // prettier-ignore
      { ...fake.options, timeoutMs },
    ).tsa;
    if (s === null) throw new Error("fixture: tsa off");
    return s;
  };
  const deps = (tsa: TsaSetup | null, random?: () => Uint8Array): AnchorTimestampDeps => ({
    tsa,
    log: (l) => lines.push(l),
    ...(random === undefined ? {} : { random }),
  });
  /** One run against a recorded or derived answer to the vectors' request (root, nonce, clock). */
  const recorded = async (
    answer: Uint8Array,
    o: { root?: Buffer; nonce?: Uint8Array; env?: Record<string, string>; now?: Date } = {},
  ) => {
    fake.recorded = answer;
    const b = await batch(o.root ?? ROOT, new Date(GEN.getTime() - 300_000));
    const tsa = setup("/recorded", { LEVYRAIL_TSA_TRUST: pem("ca.crt"), LEVYRAIL_TSA_POLICY_OID: FAKE_POLICY, ...o.env }); // prettier-ignore
    const run = await runAnchorTimestamp(pgx.worker, deps(tsa, () => o.nonce ?? NONCE), await claim(), () => o.now ?? GEN); // prettier-ignore
    return { b, run, rows: await rows(b) };
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    fake = await startFakeTsa("/O=T\u00ean\u0001x/CN=Unit \u00e9");
  });
  afterAll(async () => {
    await fake.close();
    await pgx.close();
  });
  beforeEach(async () => {
    lines.length = 0;
    fake.seen.length = 0;
    // a job a failed case left behind is never claimed by the next one
    await asOwner("update receipt_anchor_jobs set status = 'done', claim_token = null, lease_until = null where status <> 'done'", []); // prettier-ignore
  });

  it("stores a granted token with its genTime and tsa, writes stamped and ends the job", async () => {
    const { b, run, rows: r } = await recorded(GRANTED);
    expect(run).toBe("stamped");
    expect(r).toHaveLength(1);
    const token = Buffer.from(r[0]?.token ?? []);
    expect(
      Buffer.from(GRANTED)
        .subarray(GRANTED.length - token.length)
        .equals(token),
    ).toBe(true);
    expect(r[0]).toMatchObject({ attempt: 1, outcome: "stamped", reason: null,
      tsa: "CN=Test time stamping unit (no legal value), O=Levyrail test", gen: "2026-12-24T01:32:55+00:00" }); // prettier-ignore
    expect(Buffer.from(r[0]?.nonce ?? []).equals(Buffer.from(NONCE))).toBe(true);
    expect(await states(b)).toEqual(["stamped"]);
    expect((await jobOf(b))?.status).toBe("done");
    // the request reached the one URL, with the credential and the content type of §3.2
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0]?.headers.authorization).toBe(AUTH);
    expect(fake.seen[0]?.headers["content-type"]).toBe("application/timestamp-query");
  });

  it("accepts grantedWithMods", async () => {
    const { run, rows: r } = await recorded(withStatus(1, true));
    expect([run, r[0]?.outcome]).toEqual(["stamped", "stamped"]);
  });

  it.each([
    [
      "rejection (status 2): tsa_refused, its code logged only",
      () => recorded(withStatus(2, false)),
      "tsa_refused",
    ],
    ["a wrong imprint", () => recorded(GRANTED, { root: randomBytes(32) }), "imprint_mismatch"],
    [
      "a wrong nonce",
      () => recorded(GRANTED, { nonce: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]) }),
      "nonce_mismatch",
    ],
    [
      "a wrong policy",
      () =>
        recorded(GRANTED, { env: { LEVYRAIL_TSA_POLICY_OID: vectors["other_policy_oid"] ?? "" } }),
      "policy_mismatch",
    ],
    [
      "a genTime 11 minutes off",
      () => recorded(GRANTED, { now: new Date(GEN.getTime() + 11 * 60_000) }),
      "time_out_of_range",
    ],
    [
      "no signed attributes",
      () =>
        recorded(
          tamper((si) => {
            members(si).splice(3, 1);
          }),
        ),
      "no_signed_attributes",
    ],
    ["a SHA-1 signature digest", () => recorded(read("tsa-sha1.tsr")), "weak_digest"],
    [
      "a message-digest of another TSTInfo",
      () =>
        recorded(
          tamper((_si, sd) => {
            const wrapper = at(sd, 2, 1);
            const tst = asn1js.fromDER(
              octets(at(wrapper, 0)).valueBlock.valueHexView.slice().buffer,
            ).result;
            members(tst)[3] = new asn1js.Integer({ value: 7 });
            members(wrapper)[0] = new asn1js.OctetString({ valueHex: tst.toBER(false) });
          }),
        ),
      "digest_mismatch",
    ],
    [
      "no signingCertificateV2",
      () =>
        recorded(
          tamper((si) => {
            const list = attributes(si);
            list.splice(list.indexOf(attribute(si, OID.sc2)), 1);
          }),
        ),
      "signer_cert_mismatch",
    ],
    [
      "an ESSCertIDv2 naming another certificate",
      () =>
        recorded(
          tamper((si) => {
            flip(at(attribute(si, OID.sc2), 1, 0, 0, 0), 0);
          }),
        ),
      "signer_cert_mismatch",
    ],
    [
      "a signature by another key",
      () =>
        recorded(
          tamper((si) => {
            flip(si, members(si).length - 1, 10);
          }),
        ),
      "bad_signature",
    ],
    [
      "a unit without the critical timeStamping EKU",
      () => recorded(grantedWith(read("cades-eku-noncritical.cms"))),
      "bad_eku",
    ],
    [
      "a chain to an unlisted anchor",
      () => recorded(GRANTED, { env: { LEVYRAIL_TSA_TRUST: pem("other-ca.crt") } }),
      "untrusted_tsa",
    ],
  ] as const)(
    "%s: rejected with its reason, no token, the job deferred",
    async (_name, run, reason) => {
      // prettier-ignore
      const { b, run: outcome, rows: r } = await run();
      expect(outcome).toBe("pending");
      expect(r).toEqual([expect.objectContaining({ attempt: 1, outcome: "rejected", reason, token: null, tsa: null, gen: null })]); // prettier-ignore
      expect(await states(b)).toEqual(["pending"]);
      const job = await jobOf(b);
      expect(job?.status).toBe("queued");
      expect(job?.run_after.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
      if (reason === "tsa_refused")
        expect(lines).toContain("anchor_timestamp_tsa_status attempt=1 status=2");
    },
  );

  it("asks the authority with its own request; a tsa with control and non-ASCII characters is stored escaped", async () => {
    const b = await batch();
    expect(await runAnchorTimestamp(pgx.worker, deps(setup("/ts")), await claim(), () => new Date())).toBe("stamped"); // prettier-ignore
    const r = await rows(b);
    expect(r[0]?.tsa).toBe("CN=Unit \\C3\\A9, O=T\\C3\\AAn\\01x");
    expect(r[0]?.gen).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/);
  });

  it("a timeout is unknown and the job deferred; the next attempt is a new request with a new nonce", async () => {
    const b = await batch();
    expect(await runAnchorTimestamp(pgx.worker, deps(setup("/hang", {}, 500)), await claim(), () => new Date())).toBe("pending"); // prettier-ignore
    expect(await rows(b)).toEqual([expect.objectContaining({ attempt: 1, outcome: "unknown", reason: "timeout" })]); // prettier-ignore
    expect((await jobOf(b))?.status).toBe("queued");
    await due(b);
    expect(await runAnchorTimestamp(pgx.worker, deps(setup("/ts")), await claim(), () => new Date())).toBe("stamped"); // prettier-ignore
    const r = await rows(b);
    expect(r.map((x) => x.outcome)).toEqual(["unknown", "stamped"]);
    expect(Buffer.from(r[0]?.nonce ?? []).equals(Buffer.from(r[1]?.nonce ?? []))).toBe(false);
    expect(fake.seen.map((s) => s.path)).toEqual(["/hang", "/ts"]);
    expect(fake.seen[0]?.body.equals(fake.seen[1]?.body ?? Buffer.alloc(0))).toBe(false);
  });

  it.each([
    ["/redirect", "redirect"],
    ["/big", "too_large"],
  ])("%s is refused: rejected, malformed_token, and never followed", async (path, error) => {
    const b = await batch();
    expect(await runAnchorTimestamp(pgx.worker, deps(setup(path)), await claim(), () => new Date())).toBe("pending"); // prettier-ignore
    expect(await rows(b)).toEqual([expect.objectContaining({ outcome: "rejected", reason: "malformed_token" })]); // prettier-ignore
    expect(fake.seen.map((s) => s.path)).toEqual([path]);
    expect(lines).toContain(`anchor_timestamp_answer_refused attempt=1 error=${error}`);
  });

  it("a stamp SQL refuses (gen_time before built_at) settles the same attempt rejected, time_out_of_range", async () => {
    const b = await batch();
    const real = setup("/ts");
    const tsa: TsaSetup = { ...real, port: async (req) => {
      const answer = await real.port(req);
      await asOwner("update receipt_anchor_batches set built_at = '2099-01-01' where id = $1", [b]);
      return answer;
    } }; // prettier-ignore
    expect(await runAnchorTimestamp(pgx.worker, deps(tsa), await claim(), () => new Date())).toBe("pending"); // prettier-ignore
    expect(await rows(b)).toEqual([expect.objectContaining({ attempt: 1, outcome: "rejected", reason: "time_out_of_range", token: null })]); // prettier-ignore
  });

  it("an open attempt of this job (its lease lapsed) is settled unknown, timeout, before any new request", async () => {
    const b = await batch();
    const first = await claim();
    await recordAnchorTimestampAttempt(pgx.worker, first, randomBytes(8));
    await q("update receipt_anchor_jobs set lease_until = now() - interval '1 second' where id = $1", [first.jobId]); // prettier-ignore
    const again = await claim();
    expect(again.jobId).toBe(first.jobId);
    expect(await runAnchorTimestamp(pgx.worker, deps(setup("/ts")), again, () => new Date())).toBe("open_settled"); // prettier-ignore
    expect(await rows(b)).toEqual([expect.objectContaining({ attempt: 1, outcome: "unknown", reason: "timeout" })]); // prettier-ignore
    expect(fake.seen).toEqual([]);
    expect((await jobOf(b))?.status).toBe("queued");
  });

  it("a job claimed while the URL is unset records no attempt, makes no call and is deferred", async () => {
    const b = await batch();
    expect(await runAnchorTimestamp(pgx.worker, deps(null), await claim(), () => new Date())).toBe("tsa_off"); // prettier-ignore
    expect(await rows(b)).toEqual([]);
    expect(await states(b)).toEqual([]);
    expect(fake.seen).toEqual([]);
    const job = await jobOf(b);
    expect(job?.status).toBe("queued");
    expect(job?.run_after.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
  });

  it("the anchor pass claims and runs the timestamp job", async () => {
    const b = await batch();
    const d = anchorPassDeps({ chains: ["eip155:84532"], senders: new Map(), readers: new Map(), notes: [] }, (l) => lines.push(l), undefined, setup("/ts")); // prettier-ignore
    if (d === null) throw new Error("fixture: anchoring off");
    await runAnchorPass(pgx.worker, d);
    expect((await rows(b)).map((r) => r.outcome)).toEqual(["stamped"]);
  });

  it("no URL or credential appears in any row, event or log line", async () => {
    await recorded(GRANTED);
    await recorded(withStatus(2, false));
    const b = await batch();
    await runAnchorTimestamp(pgx.worker, deps(setup("/hang", {}, 300)), await claim(), () => new Date()); // prettier-ignore
    const dump = (
      await q<{ t: string }>(
        `select row_to_json(t)::text as t from receipt_anchor_timestamps t
         union all select row_to_json(e)::text from receipt_anchor_timestamp_events e
         union all select row_to_json(j)::text from receipt_anchor_jobs j`,
      )
    ).rows.map((r) => r.t).join("\n") + lines.join("\n"); // prettier-ignore
    expect(lines.length).toBeGreaterThan(2);
    expect((await rows(b)).length).toBe(1);
    for (const secret of [
      AUTH,
      AUTH.slice(6),
      URL_MARK,
      TSA_HOST,
      "https://",
      "/recorded",
      "/hang",
    ])
      expect(dump).not.toContain(secret);
  });
});
