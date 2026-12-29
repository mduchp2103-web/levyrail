// REAL POSTGRES: the worker builds and signs the lists of an evidence pack (ADR-034 §4.2, §4.3). Two
// agencies with a client org each. A download of the stored list verifies as `valid` with the SDK; what
// cannot be signed costs no other tenant its signing; an unknown outcome is read back (rule 5).
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import {
  type Db,
  type EvidencePackSignJob,
  ReceiptSignRefused,
  ReceiptSignerDbError,
  claimEvidencePackSignJobs,
  latestEvidencePack,
  recordEvidencePack,
  withOrg,
} from "@levyrail/db";
import {
  MAX_PACK_BYTES,
  type PackContent,
  PackTooLargeError,
  packFiles,
  packList,
  servePack,
} from "@levyrail/evidence-pack";
import { verifyEvidencePack } from "@levyrail/sdk";
import { DrizzleQueryError, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type Client, confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  KeyUnusableError,
  type PackBuilder,
  runEvidencePackSign,
  runEvidencePackSignPass,
} from "../src/evidence-pack-sign-job.js";
import type { JwsSubject } from "../src/jws-sign-job.js";
import type { SigningDeps } from "../src/receipt-sign-job.js";
import { SigningGate, readSigningConfig } from "../src/receipt-signing.js";

const ISS = "https://api.packjob.example";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
const jwks = { issuer: ISS, keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", kid, x: raw.toString("base64url"), status: "active" }] }; // prettier-ignore
const now = () => new Date();
const CANARY = "Secret draft title";

describePg("the evidence-pack signing job (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let lines: string[] = [];
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Pj");
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [kid, raw, ISS]);
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    lines = [];
    await w.raw(sql`delete from evidence_pack_sign_jobs`);
  });

  const signer = async (over: Partial<SigningDeps> = {}): Promise<SigningDeps> => {
    const config = readSigningConfig(
      {
        LEVYRAIL_RECEIPT_SIGNING_KEY: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), // prettier-ignore
        LEVYRAIL_RECEIPT_SIGNING_KID: kid,
        LEVYRAIL_RECEIPT_ISSUER: ISS,
      },
      "production",
    );
    const gate = new SigningGate(config, (l) => lines.push(l));
    expect(await gate.refresh(pgx.worker, now())).toBe(true);
    return { gate, log: (l) => lines.push(l), ...over };
  };

  /** The pack of these tests: which signatures there are comes from the rows, as the real reader's. */
  const read = async (q: { kind: string; receiptId: string; orgId: string }): Promise<PackContent> => {
    const rows = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select c.id from receipt_confirmations c where ${q.receiptId}::uuid in (c.action_id, c.verification_id)
             and exists (select 1 from confirmation_signatures s where s.confirmation_id = c.id) order by c.id`,
    );
    return {
      issuer: ISS,
      // what a private receipt always says of itself: an ended action, a finished verification
      receipt: { id: q.receiptId, org: q.orgId, sandbox: false, execution: { status: "SUCCEEDED" }, state: "done" },
      signatures: ["h.p.s"],
      keys: jwks,
      anchors: [],
      evidence: [{ check: "title", value: { title_sha256: "ab" } }],
      snapshots: [{ check: "title", value: { title: CANARY } }],
      confirmations: rows.map((r) => ({ id: r.id, signatures: ["h.c.s"] })),
      signaturesWithheld: false,
      orgErased: false,
      stateAsOf: "2026-12-25T03:00:00.000Z",
    };
  }; // prettier-ignore
  const drawn: string[] = [];
  const builder: PackBuilder = {
    read: (_db, job, key) => {
      expect(key).toBe(kid);
      return read(job);
    },
    summary: (of, c, list) => {
      expect(JSON.stringify(c).includes(CANARY)).toBe(of.audience === "private");
      drawn.push(`${of.audience}: ${list.files.map((f) => f.path).join(" ")}`);
      return Promise.resolve(Buffer.from(`%PDF ${of.audience}`));
    },
  };
  const queue = async (t: Client, kind: "action" | "verification", receipt: string) => {
    await w.raw(sql`delete from evidence_pack_sign_jobs`);
    const id = kind === "action" ? sql`${receipt}::uuid, null` : sql`null, ${receipt}::uuid`;
    await queryRows(pgx.admin, sql`select queue_evidence_packs(${t.org}::uuid, ${id})`);
  };
  const claimed = async (audience = "private"): Promise<EvidencePackSignJob> => {
    const j = (await claimEvidencePackSignJobs(pgx.worker, 100, 60)).find((x) => x.audience === audience); // prettier-ignore
    if (j === undefined) throw new Error("no job was claimed");
    return j;
  };
  const one = async (t: Client) => {
    const receiptId = await w.verification(t);
    await queue(t, "verification", receiptId);
    return claimed();
  };
  const status = async (j: EvidencePackSignJob) =>
    (
      await queryRows<{ status: string; n: number; wait: number }>(
        pgx.admin,
        sql`select status, extract(epoch from run_after - now())::int as wait, (select count(*)::int from evidence_packs p
              where p.audience = j.audience and ${j.receiptId}::uuid in (p.action_id, p.verification_id)) as n
              from evidence_pack_sign_jobs j where id = ${j.jobId}::uuid`,
      )
    )[0];
  const run = async (
    j: EvidencePackSignJob,
    over: Partial<JwsSubject> = {},
    signing?: SigningDeps,
    b = builder,
  ) =>
    // prettier-ignore
    runEvidencePackSign(pgx.worker, signing ?? (await signer()), j, now, b, over);

  it("signs each list of a receipt in each org; a download of the stored list is valid", async () => {
    const [A, B] = await w.clients();
    for (const [t, other, kind] of [
      [A, B, "action"],
      [B, A, "verification"],
    ] as const) {
      const receiptId = kind === "action" ? await w.action(t) : await w.verification(t);
      await queue(t, kind, receiptId);
      drawn.length = 0;
      const errors: unknown[] = [];
      const pass = () =>
        runEvidencePackSignPass({ db: pgx.worker, signing: undefined, now }, builder, 60, 10, (e) =>
          errors.push(e),
        );
      expect(await pass()).toBe(0); // no signer: nothing is claimed
      const signing = await signer();
      expect(await runEvidencePackSignPass({ db: pgx.worker, signing, now }, builder, 60, 10, (e) => errors.push(e))).toBe(2); // prettier-ignore
      expect(errors).toEqual([]);
      const files = "README.txt evidence/title.json jwks.json receipt.json receipt.jws";
      // the withheld snapshot is not among the files the summary may show with a hash
      expect(drawn.sort()).toEqual([
        `private: ${files} snapshot/title.json`,
        `private_withheld: ${files}`,
      ]);
      for (const audience of ["private", "private_withheld"] as const) {
        const q = { kind, receiptId, audience };
        const stored = await withOrg(pgx.app, t.org, (tx) => latestEvidencePack(tx, q));
        const served = servePack(q, await read({ ...q, orgId: t.org }), stored);
        expect(served.current).toBe(true);
        const o = { expectedKind: kind, expectedReceiptId: receiptId, expectedIssuer: ISS };
        const v = await verifyEvidencePack(served.zip, jwks, o);
        expect(v).toMatchObject({ result: "valid", audience });
        expect(v.files).toContain("summary.pdf");
        expect(v.files?.includes("snapshot/title.json")).toBe(audience === "private");
        expect(await withOrg(pgx.app, other.org, (tx) => latestEvidencePack(tx, q))).toBeNull();
      }
      // the next change makes both pending: served unsigned at once
      const id = kind === "action" ? sql`${receiptId}::uuid, null` : sql`null, ${receiptId}::uuid`;
      await queryRows(pgx.admin, sql`select queue_evidence_packs(${t.org}::uuid, ${id})`);
      for (const audience of ["private", "private_withheld"] as const) {
        const q = { kind, receiptId, audience };
        const later = await withOrg(pgx.app, t.org, (tx) => latestEvidencePack(tx, q));
        expect(servePack(q, await read({ ...q, orgId: t.org }), later).current).toBe(false);
      }
    }
  });

  it("the same list again stores nothing and ends the job", async () => {
    const [A] = await w.clients();
    const j = await one(A);
    expect(await run(j)).toBe("signed");
    await queue(A, "verification", j.receiptId);
    const again = await claimed();
    expect(await run(again)).toBe("signed");
    expect(await status(again)).toMatchObject({ status: "done", n: 1 });
  });

  it("with signing off nothing is built and the job waits", async () => {
    const [A] = await w.clients();
    const j = await one(A);
    const off = await signer();
    off.gate.turnOff(now(), "key_unusable");
    drawn.length = 0;
    expect(await run(j, {}, off)).toBe("released");
    expect([drawn, (await status(j))?.status]).toEqual([[], "queued"]);
  });

  it("a list that is never signed: the job of an erased org ends; one of a signable receipt waits", async () => {
    const [A, B] = await w.clients();
    const erased: PackBuilder = {
      ...builder,
      read: async (_db, job) => ({ ...(await read(job)), orgErased: true }),
    };
    const ja = await one(A);
    await w.markErased(A.org);
    expect(await run(ja, {}, undefined, erased)).toBe("ended_void");
    expect(await status(ja)).toMatchObject({ status: "cancelled", n: 0 });
    // read as open while the database says that it can be signed: the other tenant's job is not over
    const jb = await one(B);
    const signing = await signer();
    expect(await run(jb, {}, signing, erased)).toBe("held_no_pack");
    expect(await status(jb)).toMatchObject({ status: "queued", n: 0 });
    expect(signing.gate.on).toBe(true);
  });

  it("a confirmation signed during the build is never left out: the list waits and is built again", async () => {
    const [A] = await w.clients();
    const j = await one(A);
    const late: PackBuilder = {
      ...builder,
      summary: async (...a) => {
        const id = randomUUID();
        await w.raw(sql`insert into receipt_confirmations (id, org_id, verification_id, receipt_version, receipt_payload_sha256, party, user_id, confirmed_at)
          values (${id}::uuid, ${A.org}::uuid, ${j.receiptId}::uuid, 1, sha256('x'), 'agency', ${await w.agent(A)}::uuid, now())`);
        await w.raw(sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature)
          values (gen_random_uuid(), ${A.org}::uuid, ${id}::uuid, ${kid}, '{}', sha256('{}'), decode(repeat('22', 64), 'hex'))`);
        return builder.summary(...a);
      },
    };
    expect(await run(j, {}, undefined, late)).toBe("released_content_changed");
    expect(await status(j)).toMatchObject({ status: "queued", n: 0 });
    await w.raw(sql`update evidence_pack_sign_jobs set run_after = now()`);
    expect(await run(await claimed())).toBe("signed");
  });

  it("a public list whose receipt is no longer public ends its job for good", async () => {
    const [A] = await w.clients();
    const x = await w.action(A);
    await w.raw(sql`insert into receipt_publications (id, org_id, action_id, public, public_id, actor_user_id)
                    values (gen_random_uuid(), ${A.org}::uuid, ${x}::uuid, true, ${"A".repeat(22)}, ${await w.person(A, "owner")}::uuid)`);
    await queue(A, "action", x);
    // the fixture's receipt has no public evidence, so it is not publishable
    const j = await claimed("public");
    const publicBuilder = {
      ...builder,
      read: async (_: Db, q: EvidencePackSignJob) => ({ ...(await read(q)), evidence: [], snapshots: [] }), // prettier-ignore
    };
    expect(await run(j, {}, undefined, publicBuilder)).toBe("ended_void");
    expect(await status(j)).toMatchObject({ status: "cancelled", n: 0 });
  });

  it("a pack that is too large, or not that of its files, is held; signing stays on for the others", async () => {
    const [A] = await w.clients();
    const signing = await signer();
    const j = await one(A);
    const huge = { ...builder, summary: () => Promise.resolve(new Uint8Array(25 * 1024 * 1024 + 1)) }; // prettier-ignore
    expect(await run(j, {}, signing, huge)).toBe("held_too_large");
    expect(await status(j)).toMatchObject({ status: "queued", n: 0 });
    expect((await status(j))?.wait).toBeGreaterThan(3500);
    const k = await one(A);
    // what is signed is another list than the one in the ZIP
    const input = () => Promise.resolve({ schema: "levyrail.evidence_pack.v1", receipt_kind: k.kind, receipt_id: k.receiptId, audience: k.audience, files_sha256: "0".repeat(64), file_count: "7" }); // prettier-ignore
    expect(await run(k, { input }, signing)).toBe("held_payload_malformed");
    expect([signing.gate.on, (await status(k))?.n]).toEqual([true, 0]);
    expect(lines.filter((l) => l.startsWith("signing_held_for_review"))).toHaveLength(2);
    expect(lines.join("\n")).not.toContain(CANARY);
  }, 60_000);

  it("a list whose files are no longer the ones it names is held, in either org; signing stays on", async () => {
    const signing = await signer();
    for (const t of await w.clients()) {
      const j = await one(t);
      // a builder's fault: it writes into the buffer that it gave away, once the list is made
      const reuses: PackBuilder = {
        ...builder,
        summary: () => {
          const pdf = Buffer.from("%PDF private");
          setImmediate(() => pdf.write("%PDF another"));
          return Promise.resolve(pdf);
        },
      };
      expect(await run(j, {}, signing, reuses)).toBe("held_payload_malformed");
      expect([signing.gate.on, await status(j)]).toMatchObject([true, { status: "queued", n: 0 }]);
      expect(await run(await one(t), {}, signing)).toBe("signed");
    }
  });

  it("a pack that cannot be built is held for an hour with its reason, not built ten times and dropped", async () => {
    const [A, B] = await w.clients();
    const signing = await signer();
    const cases: [PackBuilder, string][] = [
      [{ ...builder, read: () => Promise.reject(new Error(CANARY)) }, "error=Error"],
      [{ ...builder, read: async (_, q) => ({ ...(await read(q)), stateAsOf: "now" }) }, "error=Error"], // prettier-ignore
      [{ ...builder, summary: () => Promise.reject(new TypeError(CANARY)) }, "error=TypeError"],
      // the query would fail on this data every time; a file of the program is missing
      [
        {
          ...builder,
          read: () =>
            Promise.reject(
              new DrizzleQueryError(
                "q",
                [CANARY],
                Object.assign(new Error(CANARY), { code: "22P02" }),
              ),
            ),
        },
        "error=DrizzleQueryError",
      ],
      [
        {
          ...builder,
          summary: () => Promise.reject(Object.assign(new Error(CANARY), { code: "ENOENT" })),
        },
        "error=Error",
      ],
      // the database refuses the list itself: an empty summary
      [{ ...builder, summary: () => Promise.resolve(new Uint8Array()) }, "error=refused"],
    ];
    for (const [i, [b, reason]] of cases.entries()) {
      const j = await one(i % 2 === 0 ? A : B);
      expect(await run(j, {}, signing, b)).toBe("held_not_built");
      expect(await status(j)).toMatchObject({ status: "queued", n: 0 });
      expect((await status(j))?.wait).toBeGreaterThan(3500);
      expect(lines.at(-1)).toBe(
        `signing_held_for_review evidence_pack=${j.kind}/${j.receiptId}/private reason=not_built ${reason}`,
      );
    }
    expect(signing.gate.on).toBe(true);
    expect(lines.join("\n")).not.toContain(CANARY);
    // a database that does not answer is no fault of the pack: the claim lapses and it runs again
    const j = await one(A);
    const downs = [
      new DrizzleQueryError("select 1", [], new Error("connection refused")),
      Object.assign(new Error("x"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("x"), { code: "57P01" }),
      Object.assign(new Error("x"), { code: "EAI_AGAIN" }),
      new Error("x", { cause: Object.assign(new Error("y"), { code: "ECONNRESET" }) }),
      new ReceiptSignerDbError("x", undefined, new Error("y")),
      new Error("Query read timeout"),
      new Error("Cannot use a pool after calling end on the pool"),
      new Error("Connection terminated unexpectedly"),
      new Error("timeout exceeded when trying to connect"),
    ];
    for (const down of downs)
    await expect(run(j, {}, signing, { ...builder, read: () => Promise.reject(down) })).rejects.toBe(down); // prettier-ignore
    expect(await status(j)).toMatchObject({ status: "claimed", n: 0 });
  });

  it("a pack that cannot be built, of an org that was erased since the claim, ends its job", async () => {
    const [A] = await w.clients();
    const j = await one(A);
    await w.markErased(A.org);
    const broken = { ...builder, read: () => Promise.reject(new Error("x")) };
    expect(await run(j, {}, undefined, broken)).toBe("ended_void");
    expect(await status(j)).toMatchObject({ status: "cancelled", n: 0 });
  });

  it("a signer that throws is not a pack that cannot be built", async () => {
    const [A] = await w.clients();
    const j = await one(A);
    const broken = new Error("signer");
    const signing = await signer({
      sign: () => {
        throw broken;
      },
    });
    await expect(run(j, {}, signing)).rejects.toBe(broken);
    expect(await status(j)).toMatchObject({ status: "claimed", n: 0 });
  });

  it("a job that is no longer ours is not said to be held", async () => {
    const [A] = await w.clients();
    const signing = await signer();
    const release = () => Promise.reject(new KeyUnusableError("lr-202601-0badc0de"));
    for (const [e, by] of [
      [new PackTooLargeError("x"), "summary"],
      [new Error("x"), "summary"],
      [null, "read"],
    ] as const) {
      const j = await one(A);
      const gone = async () => {
        await w.raw(sql`update evidence_pack_sign_jobs set claim_token = gen_random_uuid() where id = ${j.jobId}::uuid`); // prettier-ignore
        return e === null ? release() : Promise.reject(e);
      };
      expect(await run(j, {}, signing, { ...builder, [by]: gone })).toBe("unknown_left");
      expect(await status(j)).toMatchObject({ status: "claimed", n: 0 });
    }
  });

  it("a claim that is gone just before each call on the database is left: nothing stored, ended or sent twice", async () => {
    for (const t of await w.clients()) {
      const signing = await signer();
      const taken = (j: EvidencePackSignJob) =>
        w.raw(
          sql`update evidence_pack_sign_jobs set claim_token = gen_random_uuid() where id = ${j.jobId}::uuid`,
        );
      const steps: [string, (j: EvidencePackSignJob) => { b?: PackBuilder; over?: Partial<JwsSubject> }, string][] = [
        // the pack is built, the claim is gone, then the database is asked what to sign
        ["input", (j) => ({ b: { ...builder, summary: async (...a) => { await taken(j); return builder.summary(...a); } } }), "lease_lapsed"],
        // signed and checked, the claim is gone, then the list is recorded: read back, never sent again
        ["record", (j) => ({ over: { verify: async () => { await taken(j); return "valid"; } } }), "unknown_left"],
        // the org is said to be erased, the claim is gone, then the job is ended
        ["end", (j) => ({ over: { input: async () => { await taken(j); throw new ReceiptSignRefused("receipt_org_erased"); } } }), "unknown_left"],
      ]; // prettier-ignore
      for (const [step, make, outcome] of steps) {
        const j = await one(t);
        const { b, over } = make(j);
        expect([step, await run(j, over ?? {}, signing, b)]).toEqual([step, outcome]);
        expect([step, await status(j)]).toMatchObject([step, { status: "claimed", n: 0 }]);
      }
      expect(signing.gate.on).toBe(true);
    }
    expect(lines).toEqual([]);
  });

  it("the summary is drawn for the very list that is signed", async () => {
    const [A] = await w.clients();
    const j = await one(A);
    let given: readonly unknown[] = [];
    const spy: PackBuilder = {
      ...builder,
      summary: (of, c, l) => {
        given = l.listed;
        return builder.summary(of, c, l);
      },
    };
    expect(await run(j, {}, undefined, spy)).toBe("signed");
    const stored = await withOrg(pgx.app, A.org, (tx) => latestEvidencePack(tx, j));
    const { files } = JSON.parse(Buffer.from(stored?.manifest ?? []).toString("utf8")) as { files: { path: string }[] }; // prettier-ignore
    expect(given).toEqual(files.filter((f) => f.path !== "summary.pdf"));
    expect(given).not.toHaveLength(files.length);
  });

  it("files within the limit whose ZIP is over it: the list is not stored as signed, and the job waits", async () => {
    const [A] = await w.clients();
    const signing = await signer();
    const j = await one(A);
    // does not compress, and leaves room for the other files in the sum, but not for the ZIP's headers
    const others = packFiles(j, await read(j), true).reduce((n, f) => n + f.data.length, 0);
    const pdf = randomBytes(MAX_PACK_BYTES - others);
    const full = { ...builder, summary: () => Promise.resolve(pdf) };
    expect(packList(j, [...packFiles(j, await read(j), true), { path: "summary.pdf", meaning: "summary", data: pdf }]).files.length).toBeGreaterThan(1); // prettier-ignore
    expect(await run(j, {}, signing, full)).toBe("held_too_large");
    expect(await status(j)).toMatchObject({ status: "queued", n: 0 });
    expect(signing.gate.on).toBe(true);
  }, 60_000);

  it("a key that cannot be listed: the signer's own turns signing off, another holds this list only", async () => {
    const [A, B] = await w.clients();
    const without = (k: string) => ({
      ...builder,
      read: () => Promise.reject(new KeyUnusableError(k)),
    });
    const signing = await signer();
    const j = await one(A);
    expect(await run(j, {}, signing, without("lr-202601-0badc0de"))).toBe("held_key_unusable");
    expect(await status(j)).toMatchObject({ status: "queued", n: 0 });
    expect((await status(j))?.wait).toBeGreaterThan(3500);
    expect(signing.gate.on).toBe(true);
    const k = await one(B);
    expect(await run(k, {}, signing, without(kid))).toBe("released");
    expect(await status(k)).toMatchObject({ status: "queued", n: 0 });
    expect(signing.gate.on).toBe(false);
  });

  it("a garbage signature is never stored and turns signing off", async () => {
    const [A] = await w.clients();
    const j = await one(A);
    const signing = await signer({ sign: () => new Uint8Array(64) });
    expect(await run(j, {}, signing)).toBe("self_check_failed");
    expect([signing.gate.on, (await status(j))?.n]).toEqual([false, 0]);
  });

  it("an answer lost after the commit is read back; one lost before it is called once more with the same list", async () => {
    const [A, B] = await w.clients();
    const lost = new Error("Connection terminated unexpectedly");
    const lose = async (t: Client, after: boolean) => {
      const j = await one(t);
      let built = 0;
      let calls = 0;
      const counting = { ...builder, read: (_: Db, q: EvidencePackSignJob) => (built++, read(q)) };
      const manifest: { m?: Uint8Array; pdf?: Uint8Array } = {};
      const spy: PackBuilder = {
        ...counting,
        summary: async (of, c, l) => {
          const pdf = await builder.summary(of, c, l);
          manifest.pdf = pdf;
          return pdf;
        },
      };
      const record: JwsSubject["record"] = async (s) => {
        calls++;
        if (!after && calls === 1) throw lost;
        const { signedPackList } = await import("@levyrail/evidence-pack");
        const list = signedPackList(j, await read(j), manifest.pdf ?? new Uint8Array());
        await recordEvidencePack(pgx.worker, j, { manifest: list.manifest, summaryPdf: manifest.pdf ?? null }, s); // prettier-ignore
        if (after) throw lost;
      };
      const outcome = await run(j, { record }, undefined, spy);
      return [outcome, calls, built, (await status(j))?.status, (await status(j))?.n];
    };
    expect(await lose(A, true)).toEqual(["reconciled_signed", 1, 1, "done", 1]);
    expect(await lose(B, false)).toEqual(["signed", 2, 1, "done", 1]);
  });
});
