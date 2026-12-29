// ADR-038 §8 item 4: the keyed account hash on a check asked with an agent key (real Postgres).
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { newPublicVerificationId } from "../src/index.js";
import {
  createPublicCheck,
  createPublicCheckForAsker,
  expirePublicChecks,
  publicCheckResult,
  publicCheckResultForAsker,
} from "../src/verifications/public-check.js";
import { describePg, type FreshPostgres, freshPostgres, queryRows } from "./pg.js";
import { H } from "./verification-fixtures.js";

const TEXT = "The library is open today";
const KEY = randomBytes(32);
const asker = (account: string) => createHmac("sha256", KEY).update(account).digest();
const secret = () => createHash("sha256").update(randomBytes(32)).digest("hex");

describePg("a check asked by an account (ADR-038 §8 item 4, real Postgres)", () => {
  let pgx: FreshPostgres;
  const accountA = asker(randomUUID());
  const accountB = asker(randomUUID());
  beforeAll(async () => {
    pgx = await freshPostgres();
  }, 60_000);
  afterAll(async () => {
    await pgx.close();
  });
  const make = async (site: string, by: Buffer | null) => {
    const m = { verificationId: randomUUID(), publicId: newPublicVerificationId(), url: `https://${site}/news`, site, contains: TEXT, expectedSha256: H, secretSha256: secret() }; // prettier-ignore
    if (by) await createPublicCheckForAsker(pgx.app, { ...m, askerSha256: by });
    else await createPublicCheck(pgx.app, m);
    return m;
  };

  it("only the asking account reads its check; a check without an account is read by no account", async () => {
    const ofA = await make("one.example.com", accountA);
    const ofB = await make("two.example.org", accountB);
    const open = await make("three.example.net", null);
    expect((await publicCheckResultForAsker(pgx.app, ofA.publicId, accountA))?.verificationId).toBe(ofA.verificationId); // prettier-ignore
    expect((await publicCheckResultForAsker(pgx.app, ofB.publicId, accountB))?.verificationId).toBe(ofB.verificationId); // prettier-ignore
    expect(await publicCheckResultForAsker(pgx.app, ofA.publicId, accountB)).toBeNull();
    expect(await publicCheckResultForAsker(pgx.app, ofB.publicId, accountA)).toBeNull();
    expect(await publicCheckResultForAsker(pgx.app, open.publicId, accountA)).toBeNull();
    expect(
      await publicCheckResultForAsker(pgx.app, newPublicVerificationId(), accountA),
    ).toBeNull();
    // the path with the secret is as it was
    expect(await publicCheckResult(pgx.app, open.publicId, open.secretSha256)).not.toBeNull();
    expect(await publicCheckResult(pgx.app, open.publicId, secret())).toBeNull();
  });

  it("a hash that is not 32 bytes is refused, and the hash cannot be changed", async () => {
    await expect(make("four.example.com", Buffer.alloc(31))).rejects.toThrow();
    const ofA = await make("five.example.com", accountA);
    await expect(
      pgx.admin.execute(sql`update verifications set public_check_asker_sha256 = decode(${accountB.toString("hex")}, 'hex') where id = ${ofA.verificationId}::uuid`), // prettier-ignore
    ).rejects.toThrow();
  });

  it("at the end of retention the hash goes with the address, and the read ends", async () => {
    const ofA = await make("six.example.com", accountA);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`update verifications set state = 'done', verdict = 'VERIFIED', matched_by = 'reported', decided_at = now(), created_at = now() - interval '91 days' where id = ${ofA.verificationId}::uuid`); // prettier-ignore
    });
    expect(await publicCheckResultForAsker(pgx.app, ofA.publicId, accountA)).toBeNull();
    expect(await expirePublicChecks(pgx.worker, 10)).toBeGreaterThanOrEqual(1);
    const rows = await queryRows(pgx.admin, sql`select public_check_url, public_check_asker_sha256 from verifications where id = ${ofA.verificationId}::uuid`); // prettier-ignore
    expect(rows[0]).toEqual({ public_check_url: null, public_check_asker_sha256: null });
  });
});
