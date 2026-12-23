// Personal data vault: encryption, crypto-shredding, legal holds (brief 11, PR E).
// Test values are fictional and are never printed: assertions compare, they do not log.
import { randomBytes } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type Db,
  PiiKeyError,
  PiiShreddedError,
  appendLedgerEntry,
  kekFromBytes,
  kekFromEnv,
  piiErasureLog,
  piiLookupToken,
  piiValues,
  placeLegalHold,
  readPii,
  shredSubject as shredInOrg,
  storePii,
  verifyLedgerChain,
  withOrg,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { freshPglite } from "./pglite.js";

const kek = kekFromBytes(randomBytes(32));
const NAME = "Jan Kowalski (fictional)";
const AT = new Date("2027-03-04T10:00:00Z");
/** Set-up: a shred runs in the subject's own org's session (0155). */
const shredSubject = (
  d: Db,
  o: string,
  ...a: Parameters<typeof shredInOrg> extends [Db, string, ...infer R] ? R : never
) => withOrg(d, o, (tx) => shredInOrg(tx, o, ...a));
let client: PGlite;
let db: Db;
let org: string;
beforeEach(async () => {
  ({ client, db } = await freshPglite());
  org = await createOrg(db, "A");
});

async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const out: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) out.push(e.message);
    return out.join(" <- ");
  }
  return "succeeded";
}

describe("encryption", () => {
  it("round-trips, and the database holds only ciphertext", async () => {
    const id = await storePii(db, kek, org, "party:1", "display_name", NAME);
    expect(await readPii(db, kek, org, id)).toBe(NAME);
    const [row] = await db.select().from(piiValues);
    expect(row?.ciphertext.includes(Buffer.from("Kowalski"))).toBe(false);
  });

  it("a wrong KEK fails with a clear error", async () => {
    const id = await storePii(db, kek, org, "party:1", "display_name", NAME);
    const other = kekFromBytes(randomBytes(32));
    await expect(readPii(db, other, org, id)).rejects.toThrow(PiiKeyError);
    await expect(readPii(db, other, org, id)).rejects.toThrow(
      /wrapped with kek-.* but the configured KEK is kek-/,
    );
  });

  it("reads the KEK from LEVYRAIL_PII_KEK and refuses a bad one", () => {
    const key = randomBytes(32);
    expect(kekFromEnv({ LEVYRAIL_PII_KEK: key.toString("base64") }).id).toBe(kekFromBytes(key).id);
    expect(() => kekFromEnv({})).toThrow(/LEVYRAIL_PII_KEK is not set/);
    expect(() => kekFromEnv({ LEVYRAIL_PII_KEK: "c2hvcnQ=" })).toThrow(/32 bytes/);
  });

  it("lookup tokens: same value and org → same token; another org → another token", async () => {
    const orgB = await createOrg(db, "B");
    const a = piiLookupToken(kek, org, "PL5260001246");
    expect(piiLookupToken(kek, org, "PL5260001246")).toBe(a);
    expect(piiLookupToken(kek, orgB, "PL5260001246")).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("crypto-shredding", () => {
  it("after shredding the value can never be read again; the attempt is logged", async () => {
    const id = await storePii(db, kek, org, "party:1", "display_name", NAME);
    expect(
      await shredSubject(db, org, "party:1", {
        requestedBy: "dpo",
        reason: "GDPR art. 17 request",
        at: AT,
      }),
    ).toBe("shredded");
    await expect(readPii(db, kek, org, id)).rejects.toThrow(PiiShreddedError);
    expect(
      await shredSubject(db, org, "party:1", { requestedBy: "dpo", reason: "again", at: AT }),
    ).toBe("already_shredded");
    expect((await db.select().from(piiErasureLog)).map((l) => l.result)).toEqual([
      "shredded",
      "already_shredded",
    ]);
    // The ciphertext is still there (append-only); only the key is gone.
    expect(await db.select().from(piiValues)).toHaveLength(1);
  });

  it("the ledger hash chain still verifies after a subject is shredded", async () => {
    await storePii(db, kek, org, "party:1", "display_name", NAME);
    for (const [i, kind] of ["sale", "refund"].entries())
      await appendLedgerEntry(db, {
        orgId: org,
        transactionId: null,
        entryKind: kind,
        account: "party:1",
        amount: { num: BigInt(i + 1), den: 1n },
        currency: "EUR",
      });
    expect(await verifyLedgerChain(db, org)).toEqual({ ok: true, count: 2 });
    await shredSubject(db, org, "party:1", { requestedBy: "dpo", reason: "erasure", at: AT });
    expect(await verifyLedgerChain(db, org)).toEqual({ ok: true, count: 2 });
  });

  it("an active legal hold refuses the shred; after it ends the shred goes through", async () => {
    const id = await storePii(db, kek, org, "party:1", "display_name", NAME);
    await placeLegalHold(db, org, "party:1", {
      reason: "tax records must be kept (GDPR art. 17(3)(b))",
      from: new Date("2027-01-01T00:00:00Z"),
      until: new Date("2032-01-01T00:00:00Z"),
    });
    expect(
      await shredSubject(db, org, "party:1", { requestedBy: "dpo", reason: "request", at: AT }),
    ).toBe("refused_legal_hold");
    expect(await readPii(db, kek, org, id)).toBe(NAME);
    expect(
      await shredSubject(db, org, "party:1", {
        requestedBy: "dpo",
        reason: "request",
        at: new Date("2032-01-02T00:00:00Z"),
      }),
    ).toBe("shredded");
  });

  it("the key table allows no other change, even for the owner", async () => {
    await storePii(db, kek, org, "party:1", "display_name", NAME);
    expect(
      await failure(
        client.query(
          "update pii_subject_keys set wrapped_dek = null, shredded_at = now(), shred_reason = 'x'",
        ),
      ),
    ).toMatch(/only allowed change is a shred through shred_pii_subject/);
    expect(await failure(client.query("update pii_subject_keys set kek_id = 'x'"))).toMatch(
      /only allowed change/,
    );
    expect(await failure(client.query("delete from pii_subject_keys"))).toMatch(/append-only/);
    expect(await failure(client.query("truncate pii_subject_keys cascade"))).toMatch(/append-only/);
    await shredSubject(db, org, "party:1", { requestedBy: "dpo", reason: "erasure", at: AT });
    for (const t of ["pii_values", "pii_erasure_log"])
      for (const stmt of [`update ${t} set id = id`, `delete from ${t}`, `truncate ${t} cascade`])
        expect(await failure(client.query(stmt))).toMatch(/append-only/);
  });
});
