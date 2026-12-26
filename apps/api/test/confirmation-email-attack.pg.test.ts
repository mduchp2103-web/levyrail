// REAL POSTGRES, ADR-034 §3.2 ("The client's address"): the code mail of the client org's confirmation
// address, attacked beyond the cases of its own file. What is proved: a code of an old address never
// checks a new one when the two race; two PUTs of one address at once leave exactly one valid code, the
// stored one; a checked address takes no second check with the same code; the limits' buckets and every
// stored row hold the address only as a keyed hash and the code not at all; one address in two spellings
// is one bucket.
import { randomUUID } from "node:crypto";
import { cmsSites } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { FakeEmailSender } from "../src/auth/email-sender.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { confirmationCodeHmac } from "../src/confirmation-email/code.js";
import { createApp } from "../src/index.js";

const SECRET = "s".repeat(40);
const PEPPER = "p".repeat(40);
const PUT = "/v1/client-org/confirmation-email";
const CHECK = "/v1/client-org/confirmation-email/check";

interface Person {
  cookie: string;
  csrf: string;
}

describePg("the client's confirmation address, attacked (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  const mail = new FakeEmailSender();
  const logs: string[] = [];
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "At");
    // High limits: the cases here race and repeat, and the limits have their own cases elsewhere.
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      confirmationEmail: { emailSender: mail, orgPerHour: 1000, addressPerHour: 1000 },
      logger: {
        error: (m, e) => {
          logs.push(`${m} ${e instanceof Error ? e.message : ""}`);
        },
      },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    mail.sent.length = 0;
    logs.length = 0;
  });

  const signIn = async (org: string, user: string): Promise<Person> => {
    const [personId, id] = [await w.personOf(user), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  /** Two agencies, a client org each with two sites; the agency's admin of each, signed in (B beside A). */
  const world = async () => {
    const [A, B] = await w.clients();
    for (const c of [A, B])
      await pgx.admin.insert(cmsSites).values({
        orgId: c.org,
        kind: "wordpress",
        baseUrl: `https://at-${String(++n)}-2.example`,
        credentialRef: "WP_DEMO",
      });
    const [a, b] = [await w.agent(A, "admin"), await w.agent(B, "admin")];
    return {
      A,
      B,
      pa: await signIn(A.org, a),
      pa2: await signIn(A.org, a),
      pb: await signIn(B.org, b),
    };
  };
  const send = (path: string, method: "PUT" | "POST", p: Person, body: unknown) =>
    app.request(path, {
      method,
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const put = (p: Person, email: string) => send(PUT, "PUT", p, { email });
  const check = (p: Person, code: string) => send(CHECK, "POST", p, { code });
  const codes = () => mail.sent.map((m) => /The code is (\d{6})\./.exec(m.text)?.[1] ?? "");
  const row = async (org: string) =>
    (
      await queryRows<{ email: string; checked: boolean; hmac: string | null; attempts: number }>(
        pgx.admin,
        sql`select email, checked_at is not null as checked, code_hmac as hmac, code_attempts as attempts
              from client_confirmation_emails where org_id = ${org}::uuid`,
      )
    )[0];
  const problemCode = async (r: Response) => ((await r.json()) as { code: string }).code;

  it("a code of the old address never checks the new one, whichever of the two PUT and check commits first", async () => {
    for (let round = 0; round < 8; round++) {
      const { A, B, pa, pa2, pb } = await world();
      const [oldAddress, newAddress] = [
        `old-${String(round)}@example.test`,
        `new-${String(round)}@example.test`,
      ];
      expect((await put(pa, oldAddress)).status).toBe(200);
      // B, another org, holds the very address that A is about to change to.
      expect((await put(pb, newAddress)).status).toBe(200);
      const [oldCode, codeB] = codes();
      if (oldCode === undefined || codeB === undefined) throw new Error("no code mailed");
      const [changed, checked] = await Promise.all([put(pa2, newAddress), check(pa, oldCode)]);
      expect(changed.status).toBe(200);
      expect([200, 409]).toContain(checked.status);
      const after = await row(A.org);
      // One of two orders happened. The check first: the old address was checked, then the new one
      // replaced it unchecked. The change first: the check found another code and counted an attempt.
      // What never happens: the new address checked by the old address's code.
      expect(after, `round ${String(round)}`).toMatchObject({ email: newAddress, checked: false });
      if (checked.status === 409) expect(await problemCode(checked)).toBe("code_invalid");
      expect(after?.hmac).toBe(confirmationCodeHmac(SECRET, A.org, codes().at(-1) ?? ""));
      // A's rounds never touched B: its row is as it was, A's old code does not check it (even for
      // the same address), and its own code still does.
      expect(await row(B.org), `B, round ${String(round)}`).toMatchObject({
        email: newAddress,
        checked: false,
        hmac: confirmationCodeHmac(SECRET, B.org, codeB),
        attempts: 0,
      });
      if (oldCode !== codeB) {
        expect((await check(pb, oldCode)).status).toBe(409);
        expect((await row(B.org))?.checked).toBe(false);
      }
      expect((await check(pb, codeB)).status).toBe(200);
      mail.sent.length = 0;
    }
  }, 60_000);

  it("two PUTs of one address at once mail two codes, and exactly one of them checks: the stored one", async () => {
    const { A, pa, pa2 } = await world();
    const [r1, r2] = await Promise.all([
      put(pa, "twice@example.test"),
      put(pa2, "twice@example.test"),
    ]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    const [c1, c2] = codes();
    expect(codes()).toHaveLength(2);
    if (c1 === undefined || c2 === undefined) throw new Error("two codes were not mailed");
    const stored = (await row(A.org))?.hmac;
    const matches = [c1, c2].filter((c) => confirmationCodeHmac(SECRET, A.org, c) === stored);
    // Booleans only, so a failure never prints a code. (Two equal codes by chance would match both.)
    expect(matches.length, "the stored code is one of the two mailed").toBeGreaterThanOrEqual(1);
    const outcomes: number[] = [];
    for (const c of c1 === c2 ? [c1] : [c1, c2]) outcomes.push((await check(pa, c)).status);
    expect(outcomes.filter((s) => s === 200)).toHaveLength(1);
    expect(outcomes.filter((s) => s === 409).length).toBe(c1 === c2 ? 0 : 1);
    expect(await row(A.org)).toMatchObject({
      email: "twice@example.test",
      checked: true,
      hmac: null,
    });
  });

  it("a checked address takes no second check: the same right code is refused like any other, and stays checked", async () => {
    const { A, B, pa, pb } = await world();
    await put(pa, "once@example.test");
    await put(pb, "once@example.test");
    const [code, codeB] = codes();
    if (code === undefined || codeB === undefined) throw new Error("no code mailed");
    expect((await check(pa, code)).status).toBe(200);
    const replay = await check(pa, code);
    expect(replay.status).toBe(409);
    expect(await problemCode(replay)).toBe("code_invalid");
    expect(await row(A.org)).toMatchObject({ checked: true, hmac: null });
    // A's check changed nothing of B's: B's address is still unchecked, A's code does not check it,
    // and B's own code does.
    expect(await row(B.org)).toMatchObject({ checked: false, attempts: 0 });
    if (code !== codeB) expect((await check(pb, code)).status).toBe(409);
    expect((await check(pb, codeB)).status).toBe(200);
  });

  it("a stored code copied into another org's row is no code of that org, even for the right digits", async () => {
    const { A, B, pa, pb } = await world();
    await put(pa, "moved@example.test");
    await put(pb, "moved@example.test");
    const [code, codeB] = codes();
    if (code === undefined || codeB === undefined) throw new Error("no code mailed");
    const storedA = (await row(A.org))?.hmac;
    await pgx.admin.execute(
      sql`update client_confirmation_emails set code_hmac = ${storedA} where org_id = ${B.org}::uuid`,
    );
    const moved = await check(pb, code);
    expect(moved.status).toBe(409);
    expect(await problemCode(moved)).toBe("code_invalid");
    expect(await row(B.org)).toMatchObject({ checked: false });
    // and A's own row is as it was: its code still checks
    expect((await check(pa, code)).status).toBe(200);
  });

  it("one address in two spellings is one bucket; no bucket, row or log line holds the address or the code in clear", async () => {
    const { A, pa, pb } = await world();
    const spellings = [
      "Spell.Case@EXAMPLE.test",
      " spell.case@example.test",
      "SPELL.CASE@Example.TEST",
    ];
    for (const s of spellings) expect((await put(pa, s)).status).toBe(200);
    // The per-address bucket counts across orgs (ADR-034 §3.2): B's PUT of the same address joins it.
    expect((await put(pb, "SPELL.case@example.TEST")).status).toBe(200);
    const buckets = await queryRows<{ bucket: string; count: number }>(
      pgx.admin,
      sql`select bucket, count from rate_limit_buckets where bucket like 'confirm_code_addr:%'`,
    );
    // The three spellings of A and the one of B were counted together: one bucket holds 4.
    expect(buckets.some((b) => b.count === 4)).toBe(true);
    const everything = JSON.stringify(
      await queryRows(
        pgx.admin,
        sql`select b.bucket as v from rate_limit_buckets b where b.bucket like 'confirm_code_%'
            union all select to_jsonb(e)::text from confirmation_events e where e.org_id = ${A.org}::uuid`,
      ),
    );
    const clear = ["spell.case", "example.test"];
    for (const part of [...clear, ...codes()])
      expect(
        everything.includes(part),
        "a part of the address or a code in a bucket or an event",
      ).toBe(false);
    for (const l of logs) for (const part of clear) expect(l.includes(part)).toBe(false);
  });
});
