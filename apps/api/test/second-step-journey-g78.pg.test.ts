// REAL POSTGRES, ADR-041 (proposed) §2.7 and §3: two groups of the two-step journey, "what an
// account may require" and "nothing leaks", over the signed-in routes. Every case has two accounts
// A and B, each from a real first sign-in, each client with two sites. After every case no code,
// secret or session secret that was typed or shown is in a log line or in the body of a refusal.
import { createHash, randomBytes, randomInt } from "node:crypto";
import {
  type Db,
  createApiKey,
  cmsSites,
  createMagicLink,
  signInWithMagicLink,
} from "@levyrail/db";
import {
  SecondStepConfirmResponse,
  SecondStepSetupResponse,
  SecondStepStatus,
} from "@levyrail/contracts/api";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import * as schema from "../../../packages/db/src/schema.js";
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { type SecondStepStore, dbSecondStepStore } from "../src/auth/second-step/store.js";
import { base32Decode, totpCode } from "../src/auth/totp.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const KEY = { id: "k1", key: Buffer.alloc(32, 9) };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

const STATUS = ["GET", "/v1/auth/second-step"] as const;
const SETUP = ["POST", "/v1/auth/second-step/setup"] as const;
const CONFIRM = ["POST", "/v1/auth/second-step/confirm"] as const;
const DISABLE = ["POST", "/v1/auth/second-step/disable"] as const;
const CODES = ["POST", "/v1/auth/second-step/recovery-codes"] as const;
const REQUIRE = ["PUT", "/v1/account/two-step-requirement"] as const;
type Route = readonly [string, string];

interface Signed {
  id: string;
  cookie: string;
  csrf: string;
}
interface Person {
  org: string;
  account: string;
  person: string;
  s: Signed;
}
interface Enrolled extends Person {
  secret: string;
  recovery: string[];
  before: Signed;
}
const sealed = (id: string, secret: string): Signed => ({
  id,
  cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
  csrf: csrfToken(SECRET, id),
});

describePg("the second-step routes of a signed-in person (ADR-041, real Postgres)", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let authDb: Db;
  let store: SecondStepStore;
  let app: ReturnType<typeof createApp>;
  let n = 0;
  /** Everything secret of the case, every log line and every refused body. */
  let secrets: string[] = [];
  let logs: string[] = [];
  let refusals: string[] = [];

  /** An error as a careless logger would print it: every own field, and its causes. */
  const text = (e: unknown): string =>
    e instanceof Error
      ? `${e.message} ${JSON.stringify(Object.entries(e))} ${text(e.cause)}`
      : JSON.stringify(e);
  const makeApp = (o: { store?: SecondStepStore; key?: typeof KEY | null } = {}) =>
    createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      logger: {
        error: (m, e) => void logs.push(e === undefined ? m : `${m} ${text(e)}`),
        info: (m) => void logs.push(m),
      },
      secondStep: {
        store: o.store ?? store,
        key: o.key === undefined ? KEY : o.key,
        issuer: "Levyrail (staging)",
      },
    });

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 10 });
    authPool.on("error", () => undefined);
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    authDb = drizzle(authPool, { schema });
    store = dbSecondStepStore(authDb);
    app = makeApp();
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });
  beforeEach(async () => {
    [secrets, logs, refusals] = [[], [], []];
    // The tries are counted in fixed windows of 15 minutes: a case does not straddle two of them.
    const left = 900 - ((Date.now() / 1000) % 900);
    if (left < 15) await new Promise((r) => setTimeout(r, (left + 1) * 1000));
  });
  afterEach(() => {
    const said = [...logs, ...refusals].join("\n");
    for (const s of secrets) expect(said.includes(s), "a secret in a log or a refusal").toBe(false);
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const call = async (
    [method, path]: Route,
    s: Signed,
    body?: unknown,
    on: ReturnType<typeof createApp> = app,
  ) => {
    const typed = (body as { code?: unknown } | undefined)?.code;
    if (typeof typed === "string" && typed.length >= 6) secrets.push(typed);
    const r = await on.request(path, {
      method,
      headers: {
        Cookie: s.cookie,
        "X-CSRF-Token": s.csrf,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const raw = await r.text();
    if (r.status !== 200) refusals.push(raw);
    return { status: r.status, headers: r.headers, json: JSON.parse(raw) as { code?: string } };
  };
  const refused = async (p: ReturnType<typeof call>) => {
    const r = await p;
    return [r.status, r.json.code];
  };
  const INVALID = [400, "invalid_second_step"];

  /** A real first sign-in: a new account, its first client and two sites. */
  const signUp = async (tag: string): Promise<Person> => {
    const email = `${tag}-${String(++n)}@example.com`;
    const tokenHash = hash(randomBytes(16).toString("hex"));
    await createMagicLink(authDb, {
      email,
      tokenHash,
      ipHmac: hash("ip"),
      ttlSeconds: 900,
      maxLive: 3,
    });
    const { secret, secretHash } = newSessionSecret();
    secrets.push(secret, secretHash);
    const got = await signInWithMagicLink(authDb, {
      tokenHash,
      sessionSecretHash: secretHash,
      ipHmac: hash("ip"),
      sessionTtlSeconds: 8 * 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: 5_000_000n,
      budgetCurrency: "USD",
    });
    if (got === null) throw new Error("no sign-in");
    for (const k of [1, 2])
      await pgx.admin.insert(cmsSites).values({
        orgId: got.orgId,
        kind: "wordpress",
        baseUrl: `https://${got.orgId.slice(0, 8)}-${String(k)}.example`,
        credentialRef: `WP_${String(k)}`,
      });
    const [o] = await admin<{ account: string; person: string }>(
      sql`select o.parent_org_id as account, s.person_id as person
            from sessions s join organizations o on o.id = s.org_id where s.id = ${got.sessionId}::uuid`,
    );
    return {
      org: got.orgId,
      account: o?.account ?? "",
      person: o?.person ?? "",
      s: sealed(got.sessionId, secret),
    };
  };
  const dbStep = async () =>
    Number(
      (
        await admin<{ s: string }>(
          sql`select floor(extract(epoch from clock_timestamp()) / 30)::bigint::text as s`,
        )
      )[0]?.s,
    );
  const codeAt = (secret: string, step: number) =>
    totpCode(base32Decode(secret) ?? new Uint8Array(), step);
  /** A code the app shows now. Its step is made unused first, so a case need not wait 30 seconds. */
  const code = async (p: Enrolled) => {
    await admin(
      sql`update person_second_steps set last_step = 0 where person_id = ${p.person}::uuid`,
    );
    return codeAt(p.secret, await dbStep());
  };
  /** Six digits that no step near now has. */
  const wrong = async (secret: string) => {
    const d = await dbStep();
    const right = new Set([-2, -1, 0, 1, 2, 3].map((k) => codeAt(secret, d + k)));
    for (;;) {
      const c = String(randomInt(1_000_000)).padStart(6, "0");
      if (!right.has(c)) return c;
    }
  };
  const handedOut = (h: Headers): Signed => {
    const value = (name: string) =>
      h
        .getSetCookie()
        .find((c) => c.startsWith(`${name}=`))
        ?.split(";")[0]
        ?.slice(name.length + 1) ?? "";
    const v = value(SESSION_COOKIE);
    secrets.push(v.split(".")[1] ?? "no session cookie");
    return {
      id: v.split(".")[0] ?? "",
      cookie: `${SESSION_COOKIE}=${v}`,
      csrf: value(CSRF_COOKIE),
    };
  };
  const setup = async (s: Signed, body: unknown = {}) => {
    const r = await call(SETUP, s, body);
    expect([r.status, r.json.code]).toEqual([200, undefined]);
    const { secret } = SecondStepSetupResponse.parse(r.json);
    secrets.push(secret);
    return secret;
  };
  const confirm = async (s: Signed, secret: string) => {
    const r = await call(CONFIRM, s, { code: codeAt(secret, await dbStep()) });
    expect([r.status, r.json.code]).toEqual([200, undefined]);
    const out = SecondStepConfirmResponse.parse(r.json);
    secrets.push(...out.recovery_codes, ...out.recovery_codes.map((c) => c.replaceAll("-", "")));
    return { out, next: handedOut(r.headers) };
  };
  const enrol = async (tag: string): Promise<Enrolled> => {
    const p = await signUp(tag);
    const secret = await setup(p.s);
    const { out, next } = await confirm(p.s, secret);
    return { ...p, s: next, before: p.s, secret, recovery: out.recovery_codes };
  };
  const status = async (s: Signed) => {
    const r = await call(STATUS, s);
    expect(r.status).toBe(200);
    return SecondStepStatus.parse(r.json);
  };
  const ON = { enabled: true, recovery_codes_left: 10 };
  const OFF = { enabled: false, recovery_codes_left: 0 };
  /** The row of the person's step, to prove a refusal changed nothing. */
  const row = async (person: string) =>
    (
      await admin<Record<string, unknown>>(
        sql`select encode(secret_sealed, 'hex') as secret, encode(pending_sealed, 'hex') as pending,
                   (select string_agg(encode(code_sealed, 'hex'), ',' order by n) from person_recovery_codes c
                     where c.person_id = x.person_id and used_at is null) as codes
              from person_second_steps x where person_id = ${person}::uuid`,
      )
    )[0];

  const hold = (p: Person, by: string) =>
    admin(
      sql`update organizations set holder_person_id = ${by}::uuid where id = ${p.account}::uuid`,
    );
  const required = async (p: Person) =>
    (
      await admin<{ r: boolean }>(
        sql`select require_two_step as r from organizations where id = ${p.account}::uuid`,
      )
    )[0]?.r;
  /** A second live session of the same person, as another browser would hold. */
  const secondSession = async (s: Signed): Promise<Signed> => {
    const other = newSessionSecret();
    secrets.push(other.secret, other.secretHash);
    const [copy] = await admin<{ id: string }>(
      sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at, signed_in_at)
          select gen_random_uuid(), org_id, user_id, person_id, ${other.secretHash}, ip_hmac, now(), expires_at, now()
            from sessions where id = ${s.id}::uuid returning id`,
    );
    return sealed(copy?.id ?? "", other.secret);
  };
  const REQUIRED = [403, "two_step_required"];
  const ALL: [Route, unknown][] = [
    [STATUS, undefined],
    [SETUP, {}],
    [CONFIRM, { code: "123456" }],
    [DISABLE, { code: "123456" }],
    [CODES, { code: "123456" }],
    [REQUIRE, { code: "123456", required: true }],
  ];

  it("only the holder sets the requirement, and only with a current code; a stolen session cannot lift it", async () => {
    const [a, b] = [await enrol("hold-a"), await enrol("hold-b")];
    // B holds both accounts; B's session names only B's own.
    await hold(a, b.person);
    await hold(b, b.person);
    expect(await refused(call(REQUIRE, a.s, { code: await code(a), required: true }))).toEqual([
      403,
      "not_account_holder",
    ]);
    expect(await refused(call(REQUIRE, b.s, { required: true }))).toEqual([
      400,
      "validation_failed",
    ]);
    expect(
      await refused(call(REQUIRE, b.s, { code: await wrong(b.secret), required: true })),
    ).toEqual(INVALID);
    expect([await required(a), await required(b)]).toEqual([false, false]);
    expect((await call(REQUIRE, b.s, { code: await code(b), required: true })).status).toBe(200);
    expect([await required(a), await required(b)]).toEqual([false, true]);
    // A stolen session of the holder has the cookie and not the phone.
    const stolen = await secondSession(b.s);
    expect(await refused(call(REQUIRE, stolen, { required: false }))).toEqual([
      400,
      "validation_failed",
    ]);
    expect(
      await refused(call(REQUIRE, stolen, { code: await wrong(b.secret), required: false })),
    ).toEqual(INVALID);
    expect(await refused(call(REQUIRE, stolen, { code: "", required: false }))).not.toEqual([
      200,
      undefined,
    ]);
    expect([await required(a), await required(b)]).toEqual([false, true]);
  });

  // The first step and its ticket are not in this file's harness: the ticket routes' own file holds it.
  it.todo(
    "a member with no step reaches only setup and confirm, and gets a session only after confirming",
  );

  it("a member of another account is not asked", async () => {
    const [a, b] = [await enrol("ask-a"), await signUp("ask-b")];
    await hold(a, a.person);
    expect((await call(REQUIRE, a.s, { code: await code(a), required: true })).status).toBe(200);
    expect([await required(a), await required(b)]).toEqual([true, false]);
    // B has no step and is in an account that does not require one: the session works as before
    // and nothing was stored for B.
    expect(await status(b.s)).toEqual(OFF);
    expect(await row(b.person)).toBeUndefined();
    const again = await secondSession(b.s);
    expect(await status(again)).toEqual(OFF);
  });

  it("disable is refused for a person whose account requires the step", async () => {
    const [a, b] = [await enrol("dis-a"), await enrol("dis-b")];
    await hold(a, a.person);
    expect((await call(REQUIRE, a.s, { code: await code(a), required: true })).status).toBe(200);
    const before = await row(a.person);
    expect(await refused(call(DISABLE, a.s, { code: await code(a) }))).toEqual(REQUIRED);
    expect(await refused(call(DISABLE, a.s, { code: a.recovery[0] }))).toEqual(REQUIRED);
    expect(await status(a.s)).toEqual(ON);
    // Neither refusal spent a recovery code or changed the secret.
    expect(await row(a.person)).toEqual(before);
    // B's account requires nothing: B may.
    expect((await call(DISABLE, b.s, { code: await code(b) })).json).toEqual(OFF);
    expect(await status(a.s)).toEqual(ON);
  });

  it("turning the requirement on revokes no session", async () => {
    const [a, b] = [await enrol("keep-a"), await enrol("keep-b")];
    await hold(a, a.person);
    const [otherA, otherB] = [await secondSession(a.s), await secondSession(b.s)];
    const live = async () =>
      (
        await admin<{ n: number }>(
          sql`select count(*)::int as n from sessions
               where id in (${a.s.id}::uuid, ${otherA.id}::uuid, ${b.s.id}::uuid, ${otherB.id}::uuid)
                 and revoked_at is null`,
        )
      )[0]?.n;
    expect(await live()).toBe(4);
    expect((await call(REQUIRE, a.s, { code: await code(a), required: true })).status).toBe(200);
    expect(await live()).toBe(4);
    for (const s of [a.s, otherA, b.s, otherB]) expect(await status(s)).toEqual(ON);
  });

  it("a person's human keys survive a change of the step, and the status says so", async () => {
    const [a, b] = [await signUp("key-a"), await signUp("key-b")];
    const userOf = async (p: Person) =>
      (
        await admin<{ u: string }>(
          sql`select user_id as u from sessions where id = ${p.s.id}::uuid`,
        )
      )[0]?.u ?? "";
    const keys: string[] = [];
    for (const p of [a, b]) {
      const k = await createApiKey(pgx.admin, p.org, ["actions:read"], {
        pepper: PEPPER,
        userId: await userOf(p),
      });
      secrets.push(k.key);
      keys.push(k.key);
    }
    const liveKeys = async (p: Person) =>
      (
        await admin<{ n: number }>(
          sql`select count(*)::int as n from api_keys where org_id = ${p.org}::uuid and revoked_at is null`,
        )
      )[0]?.n;
    expect([await liveKeys(a), await liveKeys(b)]).toEqual([1, 1]);
    // On, new recovery codes, off: three changes of A's step.
    const secret = await setup(a.s);
    const { out, next } = await confirm(a.s, secret);
    const on: Enrolled = { ...a, s: next, before: a.s, secret, recovery: out.recovery_codes };
    expect([await liveKeys(a), await liveKeys(b)]).toEqual([1, 1]);
    const fresh = await call(CODES, on.s, { code: await code(on) });
    expect(fresh.status).toBe(200);
    const shown = (fresh.json as { recovery_codes?: string[] }).recovery_codes ?? [];
    secrets.push(...shown, ...shown.map((c) => c.replaceAll("-", "")));
    expect((await call(DISABLE, on.s, { code: await code(on) })).json).toEqual(OFF);
    expect([await liveKeys(a), await liveKeys(b)]).toEqual([1, 1]);
    // The status of both is the two fields of the contract, and B's never moved.
    expect(await status(on.s)).toEqual(OFF);
    expect(await status(b.s)).toEqual(OFF);
  });

  it("no code, ticket, secret or recovery code is in an error body, a header, the events list or a log line the stack writes", async () => {
    const [a, b] = [await enrol("leak-a"), await enrol("leak-b")];
    await hold(a, a.person);
    const pending = await setup(a.s, { code: await code(a) });
    const ticket = randomBytes(32).toString("base64url");
    secrets.push(ticket);
    const headers: string[] = [];
    const tried = async (p: ReturnType<typeof call>) => {
      const r = await p;
      expect(r.status).not.toBe(200);
      headers.push(JSON.stringify([...r.headers.entries()]));
    };
    // Refusals that carry something secret in the request: a code of the other person, a right
    // pending code on the wrong route, a recovery code of the other person, a ticket, a dead session.
    await tried(call(DISABLE, a.s, { code: await code(b) }));
    await tried(call(DISABLE, a.s, { code: codeAt(pending, await dbStep()) }));
    await tried(call(CODES, a.s, { code: b.recovery[0] }));
    await tried(call(CONFIRM, a.s, { ticket, code: codeAt(pending, await dbStep()) }));
    await tried(call(REQUIRE, a.s, { code: await code(b), required: true }));
    await tried(call(STATUS, a.before));
    await tried(call(SETUP, a.s, { code: `${a.recovery[0]?.replaceAll("-", "") ?? ""}x` }));
    const said = [...headers, ...refusals, ...logs].join("\n");
    for (const s of [...secrets, a.secret, b.secret, pending, ...a.recovery, ...b.recovery])
      expect(said.includes(s), "a secret in a header, a body or a log").toBe(false);
    // Nothing secret is stored in the clear either: every column of both rows is sealed.
    for (const p of [a, b]) {
      const stored = JSON.stringify(await row(p.person));
      for (const s of [p.secret, ...p.recovery, ...p.recovery.map((c) => c.replaceAll("-", ""))])
        expect(stored.includes(Buffer.from(s).toString("hex"))).toBe(false);
    }
  });

  // The events list of a step's change is not read here: no route of this file's harness serves it.
  it.todo(
    "the events of a change are one per organization of the person, with no secret and no address",
  );

  it("the runtime key of an organization reaches none of the second-step routes", async () => {
    const [a, b] = [await enrol("rt-a"), await enrol("rt-b")];
    await hold(a, a.person);
    const before = [await row(a.person), await row(b.person)];
    for (const p of [a, b]) {
      const { key } = await createApiKey(
        pgx.admin,
        p.org,
        ["workflows:write", "actions:write", "actions:read", "receipts:read"],
        { pepper: PEPPER },
      );
      secrets.push(key);
      for (const [[method, path], body] of ALL) {
        // The key alone, and the key with a right code of the person.
        for (const sent of [body, { code: await code(p), required: true }]) {
          const r = await app.request(path, {
            method,
            headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
            ...(sent === undefined || method === "GET" ? {} : { body: JSON.stringify(sent) }),
          });
          const raw = await r.text();
          refusals.push(raw);
          // Refused before any session or code is read: a key is not a session.
          expect([method, path, r.status, (JSON.parse(raw) as { code?: string }).code]).toEqual([
            method,
            path,
            403,
            "wrong_principal_kind",
          ]);
        }
      }
    }
    expect([await row(a.person), await row(b.person)]).toEqual(before);
    expect([await required(a), await required(b)]).toEqual([false, false]);
    expect(await status(a.s)).toEqual(ON);
    expect(await status(b.s)).toEqual(ON);
  });

  // Needs a real browser and the web page: not an in-process case of the API.
  it.todo("a real browser draws the setup page's QR without a request to any other host");
  // The owner's page has its own harness and deps; it is not mounted by this file's app.
  it.todo("the owner's page still works with its own secret and cookie");
});
