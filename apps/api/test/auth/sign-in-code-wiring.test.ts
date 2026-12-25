// ADR-005b through `createApp`, as production wires it: the code is in the e-mail and the verify
// route exists exactly when the session secret and the verify settings are both there. PGlite with
// all migrations. Two people, two orgs (hard rule 16).
import type { PGlite } from "@electric-sql/pglite";
import type { Db } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshPglite } from "../../../../packages/db/test/pglite.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import type { AuthDeps } from "../../src/auth/magic-link.js";
import { createApp } from "../../src/index.js";

let client: PGlite;
let db: Db;
let mail: FakeEmailSender;
beforeEach(async () => {
  ({ client, db } = await freshPglite());
  mail = new FakeEmailSender();
});
afterEach(async () => {
  await client.close();
});

const SESSION = { sessionSecret: "s".repeat(40) };
const VERIFY = { signupsPerIpDay: 50, freeBudgetMicros: 5_000_000n, signInCode: true };
const app = (over: { session?: boolean; verify?: boolean } = {}) =>
  createApp({
    db,
    apiKey: { pepper: "p".repeat(40) },
    ...(over.session === false ? {} : { session: SESSION }),
    auth: {
      authDb: db,
      limitDb: db,
      humanCheck: fakeHumanCheck(),
      emailSender: mail,
      ipHashKey: "k".repeat(32),
      appOrigin: "https://app.example.com",
      socketAddress: () => "203.0.113.7",
      ...(over.verify === false ? {} : { verify: VERIFY }),
    } satisfies AuthDeps,
  });
const post = (a: ReturnType<typeof app>, route: string, body: unknown) =>
  a.request(route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const ask = async (a: ReturnType<typeof app>, email: string) => {
  const before = mail.sent.length;
  const res = await post(a, "/v1/auth/magic-link", { email, turnstile_token: "fake-human-token" });
  expect(res.status).toBe(202);
  await expect.poll(() => mail.sent.length).toBe(before + 1);
  return mail.sent.at(-1)?.text ?? "";
};
const codeOf = (text: string) => /type this code on the sign-in page: (\d{6})/.exec(text)?.[1];
const routes = (a: ReturnType<typeof app>) =>
  a.routes.filter((r) => r.path.startsWith("/v1/auth/")).map((r) => `${r.method} ${r.path}`);

describe("the sign-in code through createApp", () => {
  it("with the session secret and the verify settings: the e-mail has a code and it signs in, for two people in two orgs", async () => {
    const a = app();
    expect(routes(a)).toContain("POST /v1/auth/sign-in-code/verify");
    const ann = await ask(a, "ann@example.com");
    const bob = await ask(a, "bob@example.com");
    const [annCode, bobCode] = [codeOf(ann), codeOf(bob)];
    expect(annCode).toMatch(/^\d{6}$/);
    expect(bobCode).toMatch(/^\d{6}$/);
    const ra = await post(a, "/v1/auth/sign-in-code/verify", {
      email: "ann@example.com",
      code: annCode,
    });
    const rb = await post(a, "/v1/auth/sign-in-code/verify", {
      email: "bob@example.com",
      code: bobCode,
    });
    expect([ra.status, rb.status]).toEqual([200, 200]);
    const orgA = ((await ra.json()) as { org: { id: string } }).org.id;
    const orgB = ((await rb.json()) as { org: { id: string } }).org.id;
    expect(orgA).not.toBe(orgB);
  });

  // C4's condition (levyrail-ops #5 8069227504): the off state, unset and `false`, two people in two orgs.
  it.each([
    ["unset", {}],
    ["false", { signInCode: false }],
  ] as const)(
    "the switch is %s: no code in the e-mail and none stored, the route answers like an unknown one, and the link still signs in",
    async (_name, setting) => {
      const off = createApp({
        db,
        apiKey: { pepper: "p".repeat(40) },
        session: SESSION,
        auth: {
          authDb: db,
          limitDb: db,
          humanCheck: fakeHumanCheck(),
          emailSender: mail,
          ipHashKey: "k".repeat(32),
          appOrigin: "https://app.example.com",
          socketAddress: () => "203.0.113.7",
          verify: { signupsPerIpDay: 50, freeBudgetMicros: 5_000_000n, ...setting },
        } satisfies AuthDeps,
      });
      expect(routes(off)).not.toContain("POST /v1/auth/sign-in-code/verify");
      expect(routes(off)).toContain("POST /v1/auth/magic-link/verify");
      const unknown = await post(off, "/v1/auth/not-a-route", { email: "ann@example.com" });
      const orgs: string[] = [];
      for (const who of ["ann@example.com", "bob@example.com"]) {
        const text = await ask(off, who);
        expect(codeOf(text)).toBeUndefined();
        expect(text).not.toMatch(/\b\d{6}\b/);
        const token = /#token=([^\s&]+)/.exec(text)?.[1];
        expect(token).toBeTruthy();
        const refused = await post(off, "/v1/auth/sign-in-code/verify", {
          email: who,
          code: "123456",
        });
        expect(refused.status).toBe(404);
        // The same answer as an unknown path, apart from `instance`, which names the path asked.
        const bare = (body: unknown) => ({ ...(body as Record<string, unknown>), instance: null });
        expect(bare(await refused.json())).toEqual(bare(await unknown.clone().json()));
        const linked = await post(off, "/v1/auth/magic-link/verify", { token });
        expect(linked.status).toBe(200);
        orgs.push(((await linked.json()) as { org: { id: string } }).org.id);
      }
      expect(orgs[0]).not.toBe(orgs[1]);
      // No code was stored for either token.
      const stored = await client.query<{ n: number }>(
        "select count(*)::int as n from magic_link_tokens where code_hmac is not null",
      );
      expect(stored.rows[0]?.n).toBe(0);
    },
  );

  it("on, then off, then on: a code asked for while on is refused after an e-mail sent while off (which stored none); the other person's code is untouched", async () => {
    const on = app();
    const off = createApp({
      db,
      apiKey: { pepper: "p".repeat(40) },
      session: SESSION,
      auth: {
        authDb: db,
        limitDb: db,
        humanCheck: fakeHumanCheck(),
        emailSender: mail,
        ipHashKey: "k".repeat(32),
        appOrigin: "https://app.example.com",
        socketAddress: () => "203.0.113.7",
        verify: { signupsPerIpDay: 50, freeBudgetMicros: 5_000_000n },
      } satisfies AuthDeps,
    });
    const live = async () =>
      (
        await client.query<{ n: number }>(
          "select count(*)::int as n from magic_link_tokens where code_hmac is not null and consumed_at is null",
        )
      ).rows[0]?.n;
    const [ann, bob] = ["ann@example.com", "bob@example.com"]; // two people, two orgs
    const annFirst = codeOf(await ask(on, ann)) ?? "";
    const bobCode = codeOf(await ask(on, bob)) ?? "";
    expect(await live()).toBe(2);
    // While off: the e-mail has no code, none is stored, and the earlier code of this address is void.
    expect(codeOf(await ask(off, ann))).toBeUndefined();
    expect(await live()).toBe(1);
    // On again: the first code is refused with the one answer, the other person's code works.
    const refused = await post(on, "/v1/auth/sign-in-code/verify", { email: ann, code: annFirst });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { code: string }).code).toBe("invalid_code");
    expect(
      (await post(on, "/v1/auth/sign-in-code/verify", { email: bob, code: bobCode })).status,
    ).toBe(200);
    // A new e-mail while on carries a new code that works.
    const annSecond = codeOf(await ask(on, ann)) ?? "";
    expect(annSecond).toMatch(/^\d{6}$/);
    expect(
      (await post(on, "/v1/auth/sign-in-code/verify", { email: ann, code: annSecond })).status,
    ).toBe(200);
  });

  it("a signInCodeSecret passed in by the caller does not send a code while the switch is off", async () => {
    const off = createApp({
      db,
      apiKey: { pepper: "p".repeat(40) },
      session: SESSION,
      auth: {
        authDb: db,
        limitDb: db,
        humanCheck: fakeHumanCheck(),
        emailSender: mail,
        ipHashKey: "k".repeat(32),
        appOrigin: "https://app.example.com",
        socketAddress: () => "203.0.113.7",
        signInCodeSecret: "x".repeat(40),
        verify: { signupsPerIpDay: 50, freeBudgetMicros: 5_000_000n },
      } satisfies AuthDeps,
    });
    for (const who of ["ann@example.com", "bob@example.com"]) {
      expect(codeOf(await ask(off, who))).toBeUndefined();
    }
  });

  it("with the switch on (a second person, a second org): the e-mail has the code and the route exists", async () => {
    const on = app();
    expect(routes(on)).toContain("POST /v1/auth/sign-in-code/verify");
    expect(codeOf(await ask(on, "bob@example.com"))).toMatch(/^\d{6}$/);
  });

  it("without the verify settings the e-mail is the link alone and the route does not exist", async () => {
    const a = app({ verify: false });
    expect(routes(a)).not.toContain("POST /v1/auth/sign-in-code/verify");
    const text = await ask(a, "ann@example.com");
    expect(codeOf(text)).toBeUndefined();
    expect(text).toContain("/auth/callback#token=");
    expect(text).not.toMatch(/\b\d{6}\b/);
    const res = await post(a, "/v1/auth/sign-in-code/verify", {
      email: "ann@example.com",
      code: "123456",
    });
    expect(res.status).toBe(404);
  });

  it("without the session secret the e-mail is the link alone", async () => {
    const a = app({ session: false, verify: false });
    const text = await ask(a, "ann@example.com");
    expect(codeOf(text)).toBeUndefined();
    expect(routes(a)).not.toContain("POST /v1/auth/sign-in-code/verify");
  });

  it("a refused code shows on /ready in Levyrail-Signin-Code-Wrong-1h, and a code that signs in does not (#2235)", async () => {
    const a = app();
    const ann = "ann@example.com";
    const bob = "bob@example.com"; // a second person, a second org
    const annCode = codeOf(await ask(a, ann)) ?? "";
    const bobCode = codeOf(await ask(a, bob)) ?? "";
    const wrong = annCode === "000000" ? "000001" : "000000";
    const ready = async () =>
      (await a.request("/ready")).headers.get("Levyrail-Signin-Code-Wrong-1h");
    expect(await ready()).toBe("0");
    expect(
      (await post(a, "/v1/auth/sign-in-code/verify", { email: ann, code: wrong })).status,
    ).toBe(400);
    expect(await ready()).toBe("1");
    expect(
      (await post(a, "/v1/auth/sign-in-code/verify", { email: bob, code: bobCode })).status,
    ).toBe(200);
    expect(await ready()).toBe("1");
    expect(
      (await post(a, "/v1/auth/sign-in-code/verify", { email: ann, code: annCode })).status,
    ).toBe(200);
    expect(await ready()).toBe("1");
  });
});
