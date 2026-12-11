// REAL POSTGRES: migration 0072 (ADR-011 slice 2: §2.1 flow table, §2.2 browser binding, §2.3
// identities, §2.4 functions and roles; acceptance tests 2 and 7 at the database, and the
// database half of 4 to 6). Every account made by a sign-in is its own tenant (an account org and
// its workspace), so every test here has two or more tenants.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ACCOUNT_LOCKED,
  type Db,
  type OauthCompleteLogin,
  type SignInInput,
  createMagicLink,
  oauthBeginLogin,
  oauthCompleteLogin,
  signInWithMagicLink,
  withOrg,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const IP = hash("ip-default");

describePg("OAuth sign-in at the database (0072, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let auth: Db;
  let authPool: pg.Pool;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 20 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  const address = (tag: string) => `${tag}-${String(++n)}@example.com`;
  const subject = (tag: string) => `${tag}-${String(++n)}`;
  const one = async <T>(q: ReturnType<typeof sql>): Promise<T> => {
    const [r] = await queryRows<T>(pgx.admin, q);
    if (r === undefined) throw new Error("no row");
    return r;
  };
  const count = async (table: string) =>
    Number(
      (await one<{ n: string }>(sql`select count(*)::text as n from ${sql.identifier(table)}`)).n,
    );
  const everything = () =>
    Promise.all(
      ["people", "organizations", "users", "sessions", "user_identities", "magic_link_tokens"].map(
        count,
      ),
    );
  /** Starts a login flow and returns its state hash. */
  const begin = async (provider: "google" | "github", ttlSeconds = 600) => {
    const stateHash = fresh();
    await oauthBeginLogin(auth, { provider, stateHash, ipHmac: IP, ttlSeconds });
    return stateHash;
  };
  const completion = (
    stateHash: string,
    provider: "google" | "github",
    sub: string,
    email: string,
    over: Partial<OauthCompleteLogin> = {},
  ): OauthCompleteLogin => ({
    stateHash,
    provider,
    subject: sub,
    email,
    tokenHash: fresh(),
    bindingHash: fresh(),
    ipHmac: IP,
    tokenTtlSeconds: 60,
    ...over,
  });
  /** A whole callback: a fresh flow, completed. Returns what the browser would then hold. */
  const callback = async (provider: "google" | "github", sub: string, email: string) => {
    const c = completion(await begin(provider), provider, sub, email);
    return {
      outcome: await oauthCompleteLogin(auth, c),
      tokenHash: c.tokenHash,
      bindingHash: c.bindingHash,
    };
  };
  const signIn = (tokenHash: string, bindingHash?: string, over: Partial<SignInInput> = {}) =>
    signInWithMagicLink(auth, {
      tokenHash,
      sessionSecretHash: fresh(),
      ipHmac: IP,
      sessionTtlSeconds: 8 * 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: 5_000_000n,
      budgetCurrency: "USD",
      ...(bindingHash === undefined ? {} : { bindingHash }),
      ...over,
    });
  /** Callback and verify in the same browser; the session, or null. */
  const whole = async (provider: "google" | "github", sub: string, email: string) => {
    const c = await callback(provider, sub, email);
    expect(c.outcome).toBe("minted");
    return signIn(c.tokenHash, c.bindingHash);
  };
  const identities = (personId: string) =>
    queryRows<{ provider: string; subject: string }>(
      pgx.admin,
      sql`select provider, subject from user_identities where person_id = ${personId}::uuid order by provider`,
    );
  const sqlstate = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      for (let x: unknown = e; x instanceof Error; x = x.cause) {
        const code = (x as { code?: unknown }).code;
        if (typeof code === "string") return code;
      }
      return "error";
    }
    return "ok";
  };

  it("a flow completes once: a used, an expired, an unknown state and the state of another provider all answer flow_invalid and mint nothing", async () => {
    const before = await everything();
    const email = address("flow");
    const sub = subject("g");

    // unknown state
    expect(await oauthCompleteLogin(auth, completion(fresh(), "google", sub, email))).toBe(
      "flow_invalid",
    );
    // the state of a github flow does not complete as google, and is NOT consumed by the try
    const gh = await begin("github");
    expect(await oauthCompleteLogin(auth, completion(gh, "google", sub, email))).toBe(
      "flow_invalid",
    );
    // expired
    const old = await begin("google");
    await pgx.admin.execute(
      sql`update oauth_flows set created_at = created_at - interval '11 minutes',
            expires_at = expires_at - interval '11 minutes' where state_hash = ${old}`,
    );
    expect(await oauthCompleteLogin(auth, completion(old, "google", sub, email))).toBe(
      "flow_invalid",
    );
    expect(await everything()).toEqual(before);

    // the github flow is still good for github; then it is used
    expect(await oauthCompleteLogin(auth, completion(gh, "github", sub, email))).toBe("minted");
    expect(await oauthCompleteLogin(auth, completion(gh, "github", sub, email))).toBe(
      "flow_invalid",
    );
    const after = await everything();
    expect(after[5]).toBe((before[5] ?? 0) + 1); // one token
    expect(after.slice(0, 5)).toEqual(before.slice(0, 5)); // no person, no identity, no session
    const flow = await one<{ purpose: string; consumed: boolean; state: string }>(
      sql`select purpose, consumed_at is not null as consumed, state_hash as state from oauth_flows where state_hash = ${gh}`,
    );
    expect(flow).toEqual({ purpose: "login", consumed: true, state: gh });
  });

  it("two concurrent callbacks with one state: exactly one mints", async () => {
    for (let round = 0; round < 5; round++) {
      const state = await begin("google");
      const email = address("race");
      const sub = subject("g");
      const before = await count("magic_link_tokens");
      const outcomes = await Promise.all(
        Array.from({ length: 6 }, () =>
          oauthCompleteLogin(auth, completion(state, "google", sub, email)),
        ),
      );
      expect(outcomes.filter((o) => o === "minted")).toHaveLength(1);
      expect(outcomes.filter((o) => o === "flow_invalid")).toHaveLength(5);
      expect(await count("magic_link_tokens")).toBe(before + 1);
    }
  });

  it("begin and complete refuse malformed arguments and store nothing raw", async () => {
    const flows = await count("oauth_flows");
    const tokens = await count("magic_link_tokens");
    const bad = (over: object) =>
      oauthBeginLogin(auth, {
        provider: "google",
        stateHash: fresh(),
        ipHmac: IP,
        ttlSeconds: 600,
        ...over,
      } as never);
    await expectDbError(bad({ provider: "apple" }), /invalid argument/);
    await expectDbError(bad({ provider: "notion" }), /invalid argument/);
    await expectDbError(bad({ stateHash: "not-a-hash" }), /invalid argument/);
    await expectDbError(bad({ ipHmac: "1.2.3.4" }), /invalid argument/);
    await expectDbError(bad({ ttlSeconds: 601 }), /invalid argument/);
    await expectDbError(bad({ ttlSeconds: 0 }), /invalid argument/);
    // a state is unique: the same hash cannot start two flows
    const state = await begin("google");
    expect(
      await sqlstate(
        oauthBeginLogin(auth, {
          provider: "github",
          stateHash: state,
          ipHmac: IP,
          ttlSeconds: 600,
        }),
      ),
    ).toBe("23505");
    expect(await count("oauth_flows")).toBe(flows + 1);

    const email = address("args");
    const c = (over: Partial<OauthCompleteLogin>) =>
      oauthCompleteLogin(auth, completion(state, "google", "sub-1", email, over));
    await expectDbError(c({ subject: "" }), /invalid argument/);
    await expectDbError(c({ subject: "has space" }), /invalid argument/);
    await expectDbError(c({ subject: "x".repeat(256) }), /invalid argument/);
    await expectDbError(c({ tokenHash: "raw-token" }), /invalid argument/);
    await expectDbError(c({ bindingHash: "raw-cookie" }), /invalid argument/);
    await expectDbError(c({ tokenTtlSeconds: 61 }), /invalid argument/);
    await expectDbError(c({ tokenTtlSeconds: 0 }), /invalid argument/);
    // an address that is not normalised is refused by the token table, and the flow is NOT used up
    expect(await sqlstate(c({ email: " Upper@Example.com" }))).toBe("23514");
    expect(await count("magic_link_tokens")).toBe(tokens);
    expect(await c({})).toBe("minted");
  });

  it("a token that carries an identity verifies only with the binding of its callback, and is not burnt by a wrong one", async () => {
    const email = address("bind");
    const mine = await callback("google", subject("g"), email);
    const other = await callback("google", subject("g"), address("other"));
    expect([mine.outcome, other.outcome]).toEqual(["minted", "minted"]);
    const before = await everything();

    expect(await signIn(mine.tokenHash)).toBeNull(); // no cookie
    expect(await signIn(mine.tokenHash, fresh())).toBeNull(); // a stranger's cookie
    expect(await signIn(mine.tokenHash, other.bindingHash)).toBeNull(); // the cookie of another flow
    expect(await everything()).toEqual(before);
    await expectDbError(signIn(mine.tokenHash, "raw-cookie"), /invalid argument/);

    const s = await signIn(mine.tokenHash, mine.bindingHash);
    expect(s?.created).toBe(true);
    expect(await signIn(mine.tokenHash, mine.bindingHash)).toBeNull(); // once
    // the other flow's token is untouched by all of that
    expect((await signIn(other.tokenHash, other.bindingHash))?.created).toBe(true);
  });

  it("the identity token dies after 60 seconds and the old consume function never returns it", async () => {
    const email = address("ttl");
    const c = await callback("github", subject("gh"), email);
    const row = await one<{ secs: string; provider: string; binding: string }>(
      sql`select extract(epoch from expires_at - created_at)::text as secs, identity_provider as provider,
                 binding_hash as binding from magic_link_tokens where token_hash = ${c.tokenHash}`,
    );
    expect(row).toEqual({ secs: "60.000000", provider: "github", binding: c.bindingHash });
    // 0105 (#385): the old function is the owner's only; it still knows no binding. The sign-in
    // role reaches the token through sign_in_with_magic_link alone, which wants the binding.
    expect(
      await queryRows(pgx.admin, sql`select email from consume_magic_link(${c.tokenHash})`),
    ).toEqual([]);
    await expectDbError(
      auth.execute(sql`select email from consume_magic_link(${c.tokenHash})`),
      /permission denied for function consume_magic_link/,
    );
    expect(await signIn(c.tokenHash)).toBeNull();
    await pgx.admin.execute(
      sql`update magic_link_tokens set created_at = created_at - interval '61 seconds',
            expires_at = expires_at - interval '61 seconds' where token_hash = ${c.tokenHash}`,
    );
    expect(await signIn(c.tokenHash, c.bindingHash)).toBeNull();
    // a stored identity token outside the 60 seconds, or half an identity, is refused by the table
    const insert = (cols: string, vals: string) =>
      pgx.adminPool.query(
        `insert into magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at, ${cols})
         values (gen_random_uuid(), 'x@example.com', '${fresh()}', '${IP}', now(), now() + interval '61 seconds', ${vals})`,
      );
    await expectDbError(
      insert("identity_provider, identity_subject, binding_hash", `'google', 's', '${fresh()}'`),
      /magic_link_tokens_identity/,
    );
    await expectDbError(insert("identity_provider", `'google'`), /magic_link_tokens_identity/);
    await expectDbError(insert("binding_hash", `'${fresh()}'`), /magic_link_tokens_identity/);
  });

  it("an e-mailed magic link has no binding, ignores one that is sent, and is not counted against by provider sign-ins", async () => {
    const email = address("mail");
    // four provider sign-ins of this address within the hour …
    const sub = subject("g");
    for (let i = 0; i < 4; i++) expect(await whole("google", sub, email)).not.toBeNull();
    // … do not use up the three magic links per hour of the same address
    const links: string[] = [];
    for (let i = 0; i < 3; i++) {
      const tokenHash = fresh();
      expect(
        await createMagicLink(auth, { email, tokenHash, ipHmac: IP, ttlSeconds: 900, maxLive: 3 }),
      ).toBe(true);
      links.push(tokenHash);
    }
    expect(
      await createMagicLink(auth, {
        email,
        tokenHash: fresh(),
        ipHmac: IP,
        ttlSeconds: 900,
        maxLive: 3,
      }),
    ).toBe(false);
    expect(await signIn(links[0] ?? "")).not.toBeNull(); // no cookie
    expect(await signIn(links[1] ?? "", fresh())).not.toBeNull(); // some left-over cookie
  });

  it("first sign-in provisions one account and one identity; the same subject with another address is the same person", async () => {
    const email = address("first");
    const sub = subject("g");
    const before = await everything();
    const s1 = await whole("google", sub, email);
    expect(s1?.created).toBe(true);
    const after = await everything();
    expect(after.map((x, i) => x - (before[i] ?? 0))).toEqual([1, 2, 1, 1, 1, 1]);
    expect(await identities(s1?.personId ?? "")).toEqual([{ provider: "google", subject: sub }]);

    const moved = address("moved");
    const s2 = await whole("google", sub, moved);
    expect(s2).toMatchObject({ created: false, personId: s1?.personId, orgId: s1?.orgId });
    expect(await count("people")).toBe(after[0]);
    // the provider's new address did not replace ours, and made no person
    expect(
      (
        await one<{ email: string }>(
          sql`select email from people where id = ${s1?.personId ?? ""}::uuid`,
        )
      ).email,
    ).toBe(email);
    expect(await queryRows(pgx.admin, sql`select 1 from people where email = ${moved}`)).toEqual(
      [],
    );
    const used = await one<{ later: boolean }>(
      sql`select last_used_at > created_at as later from user_identities where provider = 'google' and subject = ${sub}`,
    );
    expect(used.later).toBe(true);
  });

  it("linking by the verified address: magic link then google then github is one person; a second github subject is refused; another address never reaches the person", async () => {
    const email = address("link");
    const tokenHash = fresh();
    await createMagicLink(auth, { email, tokenHash, ipHmac: IP, ttlSeconds: 900, maxLive: 3 });
    const m = await signIn(tokenHash);
    expect(m?.created).toBe(true);
    const person = m?.personId ?? "";
    expect(await identities(person)).toEqual([]);

    const g = subject("g");
    const gh = subject("gh");
    expect(await whole("google", g, email)).toMatchObject({ created: false, personId: person });
    expect(await whole("github", gh, email)).toMatchObject({ created: false, personId: person });
    expect(await identities(person)).toEqual([
      { provider: "github", subject: gh },
      { provider: "google", subject: g },
    ]);

    // tenant two: another address with its own subjects is another person and another org
    const stranger = await whole("github", subject("gh"), address("stranger"));
    expect(stranger?.created).toBe(true);
    expect(stranger?.personId).not.toBe(person);
    expect(stranger?.orgId).not.toBe(m?.orgId);

    // a second github subject that shows the same verified address
    const before = await everything();
    const c = completion(await begin("github"), "github", subject("gh2"), email);
    expect(await oauthCompleteLogin(auth, c)).toBe("identity_conflict");
    expect(await everything()).toEqual(before); // no token, no person, no identity
    // its flow is used up
    expect(await oauthCompleteLogin(auth, { ...c, subject: gh })).toBe("flow_invalid");
    expect(await identities(person)).toEqual([
      { provider: "github", subject: gh },
      { provider: "google", subject: g },
    ]);
    // the known subject still signs in
    expect(await whole("github", gh, email)).toMatchObject({ personId: person });
  });

  it("the backstop inside sign-in: a token whose identity would be a second subject of the person makes no session and stays unused", async () => {
    const email = address("backstop");
    const first = await whole("github", subject("gh"), email);
    // A token minted before the first identity was linked (two flows of two GitHub accounts that
    // show one address, completed before either verified): written as the owner, as the race
    // would leave it.
    const tokenHash = fresh();
    const bindingHash = fresh();
    await pgx.admin.execute(
      sql`insert into magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at,
                                         identity_provider, identity_subject, binding_hash)
          values (gen_random_uuid(), ${email}, ${tokenHash}, ${IP}, now(), now() + interval '60 seconds',
                  'github', ${subject("gh2")}, ${bindingHash})`,
    );
    const before = await everything();
    expect(await signIn(tokenHash, bindingHash)).toBeNull();
    expect(await everything()).toEqual(before);
    const t = await one<{ consumed: boolean }>(
      sql`select consumed_at is not null as consumed from magic_link_tokens where token_hash = ${tokenHash}`,
    );
    expect(t.consumed).toBe(false);
    expect(await identities(first?.personId ?? "")).toHaveLength(1);
  });

  it("a subject that becomes another person's while a first sign-in runs: no session, no second account, the token stays unused", async () => {
    const owner = await whole("github", subject("gh"), address("owner"));
    const sub = subject("g");
    const email = address("late");
    const c = await callback("google", sub, email);
    const before = await everything();
    // Another sign-in links the subject to the owner but has not committed yet.
    const other = await pgx.adminPool.connect();
    let pending: Promise<unknown>;
    try {
      await other.query("begin");
      await other.query(
        `insert into user_identities (id, person_id, provider, subject, created_at, last_used_at)
         values (gen_random_uuid(), $1, 'google', $2, now(), now())`,
        [owner?.personId, sub],
      );
      pending = signIn(c.tokenHash, c.bindingHash);
      // It waits on the unique (provider, subject).
      for (let i = 0; i < 100; i++) {
        const w = await one<{ n: string }>(
          sql`select count(*)::text as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
        );
        if (w.n !== "0") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await other.query("commit");
    } finally {
      other.release();
    }
    expect(await pending).toBeNull();
    const after = await everything();
    expect(after.map((x, i) => x - (before[i] ?? 0))).toEqual([0, 0, 0, 0, 1, 0]);
    expect(await queryRows(pgx.admin, sql`select 1 from people where email = ${email}`)).toEqual(
      [],
    );
    const t = await one<{ consumed: boolean }>(
      sql`select consumed_at is not null as consumed from magic_link_tokens where token_hash = ${c.tokenHash}`,
    );
    expect(t.consumed).toBe(false);
    // The token is still good: now the identity is known, and it signs the owner in.
    expect(await signIn(c.tokenHash, c.bindingHash)).toMatchObject({ personId: owner?.personId });
  });

  it("two first sign-ins of one new identity at once make one person and one identity", async () => {
    const email = address("twice");
    const sub = subject("g");
    const a = await callback("google", sub, email);
    const b = await callback("google", sub, email);
    const before = await everything();
    const [sa, sb] = await Promise.all([
      signIn(a.tokenHash, a.bindingHash),
      signIn(b.tokenHash, b.bindingHash),
    ]);
    expect(sa?.personId).toBe(sb?.personId);
    expect([sa?.created, sb?.created].sort()).toEqual([false, true]);
    const after = await everything();
    expect(after.map((x, i) => x - (before[i] ?? 0))).toEqual([1, 2, 1, 2, 1, 0]);
  });

  it("a locked account gets no session through a provider either, and the token is kept", async () => {
    const email = address("locked");
    const sub = subject("g");
    const s = await whole("google", sub, email);
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'test lock')", [
      s?.orgId,
    ]);
    const c = await callback("google", sub, email);
    const sessions = await count("sessions");
    expect(await sqlstate(signIn(c.tokenHash, c.bindingHash))).toBe(ACCOUNT_LOCKED);
    expect(await count("sessions")).toBe(sessions);
    const t = await one<{ consumed: boolean }>(
      sql`select consumed_at is not null as consumed from magic_link_tokens where token_hash = ${c.tokenHash}`,
    );
    expect(t.consumed).toBe(false);
  });

  it("levyrail_app can run neither function and reads neither table; levyrail_auth has no grant on the tables", async () => {
    const privileges = await queryRows<{ role: string; what: string }>(
      pgx.admin,
      sql`select r.name as role, t.name as what
          from (values ('levyrail_app'), ('levyrail_auth'), ('levyrail_ops'), ('public')) r(name),
               (values ('oauth_flows'), ('user_identities')) t(name)
          where r.name <> 'public' and has_table_privilege(r.name, 'public.' || t.name,
                  'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          union all
          select r.name, p.proname
          from (values ('levyrail_app'), ('levyrail_ops'), ('public')) r(name), pg_proc p
          where p.proname in ('oauth_begin_login', 'oauth_complete_login', 'sign_in_with_magic_link')
            and has_function_privilege(r.name, p.oid, 'execute')`,
    );
    expect(privileges).toEqual([]);
    const rls = await queryRows<{ t: string; rls: boolean; policies: string }>(
      pgx.admin,
      sql`select c.relname as t, c.relrowsecurity as rls,
                 (select count(*)::text from pg_policy p where p.polrelid = c.oid) as policies
          from pg_class c where c.relname in ('oauth_flows', 'user_identities') order by 1`,
    );
    expect(rls).toEqual([
      { t: "oauth_flows", rls: true, policies: "0" },
      { t: "user_identities", rls: true, policies: "0" },
    ]);

    const s = await whole("google", subject("g"), address("role"));
    const org = s?.orgId ?? "";
    for (const q of [
      sql`select 1 from oauth_flows`,
      sql`select 1 from user_identities`,
      sql`select oauth_begin_login('google', ${fresh()}, ${IP}, interval '10 minutes')`,
      sql`select oauth_complete_login(${fresh()}, 'google', 's', 'a@example.com', ${fresh()}, ${fresh()}, ${IP}, interval '60 seconds')`,
    ]) {
      await expectDbError(
        withOrg(app, org, (tx) => tx.execute(q)),
        /permission denied/,
      );
      await expectDbError(app.execute(q), /permission denied/);
    }
    // the auth role works through the functions only
    await expectDbError(auth.execute(sql`select 1 from oauth_flows`), /permission denied/);
    await expectDbError(auth.execute(sql`select 1 from user_identities`), /permission denied/);
    // exactly one sign-in function: the seven-argument one is gone
    const sigs = await queryRows<{ args: string }>(
      pgx.admin,
      sql`select pg_get_function_identity_arguments(oid) as args from pg_proc where proname = 'sign_in_with_magic_link'`,
    );
    expect(sigs).toHaveLength(1);
    expect(sigs[0]?.args).toMatch(/p_binding_hash text$/);
  });

  it("the flow table holds login rows with no tenant and refuses a half connect row", async () => {
    const insert = (cols: string, vals: string) =>
      pgx.adminPool.query(
        `insert into oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at${cols})
         values (gen_random_uuid(), ${vals})`,
      );
    const base = (purpose: string, provider: string, ttl = "10 minutes") =>
      `'${purpose}', '${provider}', '${fresh()}', '${IP}', now(), now() + interval '${ttl}'`;
    await insert("", base("login", "google"));
    await expectDbError(insert("", base("login", "notion")), /oauth_flows_purpose/);
    await expectDbError(insert("", base("connect", "notion")), /oauth_flows_purpose/);
    await expectDbError(insert("", base("login", "google", "11 minutes")), /oauth_flows_times/);
    const s = await whole("google", subject("g"), address("flowrow"));
    await expectDbError(
      insert(", org_id", `${base("login", "github")}, '${s?.orgId ?? ""}'`),
      /oauth_flows_purpose/,
    );
  });
});
