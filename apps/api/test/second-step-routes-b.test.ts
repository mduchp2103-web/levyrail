// [C7] Route tests of the signed-in half of the second step against a fake store, without a
// database (ADR-041 §2.5, §2.7, §3): status, disable, new recovery codes and the account's
// requirement. The session is a fake of `signedInPerson`; the seal, the codes and the code window
// are the real ones. Two persons in every data case (rule 16).
import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/auth.js";
import { newRecoveryCodes, newTotpSecret } from "../src/auth/second-step/codes.js";
import { registerSecondStepRoutes } from "../src/auth/second-step/routes.js";
import { openSecondStep, sealSecondStep, sealedCodes } from "../src/auth/second-step/seal.js";
import type { Claim, CodeTry, SecondStepStore } from "../src/auth/second-step/store.js";
import { base32Decode, totpCode } from "../src/auth/totp.js";
import type { ApiDeps } from "../src/deps.js";

vi.mock("../src/routes/person-session.js", () => ({
  signedInPerson: (c: { req: { header: (n: string) => string | undefined } }) => {
    const personId = c.req.header("X-Test-Person");
    if (personId === undefined) return new Response("{}", { status: 401 });
    return {
      kind: "active",
      sessionId: `session-of-${personId}`,
      secretHash: `hash-of-${personId}`,
      session: { personId, orgId: "org", userId: "user", expiresAt: new Date(4e12) },
    };
  },
}));

const KEY = { id: "k1", key: randomBytes(32) };
const PERSON_A = "0b9f4a4e-6a55-4a0f-9a63-1c1a5f1e0a01";
const PERSON_B = "5d0c2f7e-2b1d-4f5e-8c7a-9e3b6a4d2c02";
const DB_STEP = 59_000_000;

interface Person {
  readonly secret: string;
  readonly codes: string[];
}
const people: Record<string, Person> = {
  [PERSON_A]: { secret: newTotpSecret(), codes: newRecoveryCodes() },
  [PERSON_B]: { secret: newTotpSecret(), codes: newRecoveryCodes() },
};
const person = (id: string): Person => {
  const p = people[id];
  if (p === undefined) throw new Error("unknown person");
  return p;
};
const appCode = (id: string): string => {
  const secret = base32Decode(person(id).secret);
  if (secret === null) throw new Error("bad secret");
  return totpCode(secret, DB_STEP);
};
/** A code that is certainly not the right one of this step window. */
const wrongAppCode = (id: string): string => {
  const secret = base32Decode(person(id).secret);
  if (secret === null) throw new Error("bad secret");
  const near = [-2, -1, 0, 1, 2].map((d) => totpCode(secret, DB_STEP + d));
  for (let n = 0; ; n++) {
    const code = String(n).padStart(6, "0");
    if (!near.includes(code)) return code;
  }
};
const recoveryCode = (id: string, n: number): string => {
  const code = person(id).codes[n - 1];
  if (code === undefined) throw new Error("no such code");
  return code;
};
/** As a person may type it: lower case, in groups with spaces. */
const typedLoose = (code: string): string =>
  ` ${code.slice(0, 4)} ${code.slice(4, 8)}  ${code.slice(8)} `.toLowerCase();

const okTry = (id: string, keyId = KEY.id): CodeTry => ({
  kind: "ok",
  dbStep: DB_STEP,
  sealed: { bytes: sealSecondStep(KEY, id, { secret: true }, person(id).secret), keyId },
  recovery: sealedCodes(KEY, id, person(id).codes).map((bytes, i) => ({ n: i + 1, bytes, keyId })),
});

type Call = readonly [name: string, ...args: unknown[]];

function setup(over: Partial<SecondStepStore> = {}, key: typeof KEY | null = KEY) {
  const calls: Call[] = [];
  const lines: string[] = [];
  const personOf = (s: { sessionId: string }) => s.sessionId.replace("session-of-", "");
  const store: SecondStepStore = {
    status: (s) => {
      calls.push(["status", s.sessionId]);
      return Promise.resolve(
        personOf(s) === PERSON_A
          ? { enabled: true, recoveryCodesLeft: 7 }
          : { enabled: false, recoveryCodesLeft: 0 },
      );
    },
    tryCode: (s, kind) => {
      calls.push(["tryCode", s.sessionId, kind]);
      return Promise.resolve(okTry(personOf(s)));
    },
    begin: () => Promise.reject(new Error("not in this file")),
    confirm: () => Promise.reject(new Error("not in this file")),
    disable: (s, claim) => {
      calls.push(["disable", s.sessionId, claim]);
      return Promise.resolve("ok");
    },
    newRecoveryCodes: (s, claim, codes, keyId) => {
      calls.push(["newRecoveryCodes", s.sessionId, claim, codes, keyId]);
      return Promise.resolve(true);
    },
    setRequired: (s, required, claim) => {
      calls.push(["setRequired", s.sessionId, required, claim]);
      return Promise.resolve("ok");
    },
    ...over,
  };
  const log = (...a: unknown[]) => void lines.push(a.map((x) => String(x)).join(" "));
  const deps = {
    session: { sessionSecret: "s".repeat(64) },
    db: {},
    logger: { error: log, warn: log, info: log, debug: log },
  } as unknown as ApiDeps;
  const app = new Hono<Env>();
  registerSecondStepRoutes(app, deps, { store, key, issuer: "Levyrail (test)" });
  const call = (method: string, path: string, who: string | null, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        ...(who === null ? {} : { "X-Test-Person": who }),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const named = (name: string) => calls.filter((c) => c[0] === name);
  return { call, calls, named, lines };
}

const DISABLE = "/v1/auth/second-step/disable";
const CODES = "/v1/auth/second-step/recovery-codes";
const REQUIREMENT = "/v1/account/two-step-requirement";
const BOTH = [
  [PERSON_A, PERSON_B],
  [PERSON_B, PERSON_A],
] as const;

const problem = async (r: Response): Promise<{ status: number; code: unknown }> => ({
  status: r.status,
  code: ((await r.json()) as { code?: unknown }).code,
});

beforeEach(() => vi.clearAllMocks());

describe("GET /v1/auth/second-step", () => {
  it("answers what the store says of each person's own session", async () => {
    const t = setup();
    const a = await t.call("GET", "/v1/auth/second-step", PERSON_A);
    const b = await t.call("GET", "/v1/auth/second-step", PERSON_B);
    expect(a.status).toBe(200);
    expect(a.headers.get("Cache-Control")).toBe("no-store");
    expect(await a.json()).toEqual({ enabled: true, recovery_codes_left: 7 });
    expect(await b.json()).toEqual({ enabled: false, recovery_codes_left: 0 });
    expect(t.calls).toEqual([
      ["status", `session-of-${PERSON_A}`],
      ["status", `session-of-${PERSON_B}`],
    ]);
  });

  it("is 401 when the store knows no such session", async () => {
    const t = setup({ status: () => Promise.resolve(null) });
    for (const who of [PERSON_A, PERSON_B])
      expect((await t.call("GET", "/v1/auth/second-step", who)).status).toBe(401);
  });

  it("without a session the store is never asked", async () => {
    const t = setup();
    expect((await t.call("GET", "/v1/auth/second-step", null)).status).toBe(401);
    expect(t.calls).toEqual([]);
  });
});

describe("POST /v1/auth/second-step/disable", () => {
  for (const [me] of BOTH) {
    it(`a right app code of ${me.slice(0, 4)} passes its step`, async () => {
      const t = setup();
      const r = await t.call("POST", DISABLE, me, { code: appCode(me) });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ enabled: false, recovery_codes_left: 0 });
      expect(t.calls).toEqual([
        ["tryCode", `session-of-${me}`, "app"],
        ["disable", `session-of-${me}`, { step: DB_STEP }],
      ]);
    });

    it(`a right recovery code of ${me.slice(0, 4)}, lower case with spaces, passes its number`, async () => {
      const t = setup();
      const r = await t.call("POST", DISABLE, me, { code: typedLoose(recoveryCode(me, 4)) });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ enabled: false, recovery_codes_left: 0 });
      expect(t.calls).toEqual([
        ["tryCode", `session-of-${me}`, "recovery"],
        ["disable", `session-of-${me}`, { recoveryN: 4 }],
      ]);
    });
  }

  it("a wrong code and a store that says wrong_code answer the same 400", async () => {
    const wrong = setup();
    const typed = await wrong.call("POST", DISABLE, PERSON_A, { code: wrongAppCode(PERSON_A) });
    expect(wrong.named("tryCode")).toHaveLength(1);
    expect(wrong.named("disable")).toEqual([]);

    const refused = setup({ disable: () => Promise.resolve("wrong_code") });
    const said = await refused.call("POST", DISABLE, PERSON_B, { code: appCode(PERSON_B) });

    expect(typed.status).toBe(400);
    expect(said.status).toBe(400);
    const body = await typed.text();
    expect(await said.text()).toBe(body);
    expect((JSON.parse(body) as { code: string }).code).toBe("invalid_second_step");
    expect([...said.headers]).toEqual([...typed.headers]);
  });

  it("the store's other outcomes: required is 403 two_step_required, no_session 401", async () => {
    const required = setup({ disable: () => Promise.resolve("required") });
    expect(
      await problem(await required.call("POST", DISABLE, PERSON_A, { code: appCode(PERSON_A) })),
    ).toEqual({
      status: 403,
      code: "two_step_required",
    });
    const gone = setup({ disable: () => Promise.resolve("no_session") });
    expect((await gone.call("POST", DISABLE, PERSON_B, { code: appCode(PERSON_B) })).status).toBe(
      401,
    );
  });

  it("a throttled try is 429 with the seconds left; a refused try is the 400", async () => {
    const slow = setup({
      tryCode: () => Promise.resolve({ kind: "throttled", retryAfterSeconds: 77 }),
    });
    const r = await slow.call("POST", DISABLE, PERSON_A, { code: appCode(PERSON_A) });
    expect(r.status).toBe(429);
    expect(r.headers.get("Retry-After")).toBe("77");
    expect(slow.named("disable")).toEqual([]);
    const no = setup({ tryCode: () => Promise.resolve({ kind: "refused" }) });
    expect(
      await problem(await no.call("POST", DISABLE, PERSON_B, { code: appCode(PERSON_B) })),
    ).toEqual({
      status: 400,
      code: "invalid_second_step",
    });
  });

  it("a body of another shape is 400 before any try is counted", async () => {
    const t = setup();
    for (const body of [{}, { code: "" }, { code: appCode(PERSON_A), extra: 1 }])
      expect((await t.call("POST", DISABLE, PERSON_A, body)).status).toBe(400);
    expect(t.calls).toEqual([]);
  });
});

describe("a code is one person's (§3)", () => {
  for (const [me, other] of BOTH) {
    it(`a recovery code sealed for ${other.slice(0, 4)} never matches for ${me.slice(0, 4)}`, async () => {
      // The other person's plain code, typed by `me`, whose own rows are what the try hands out.
      const t = setup();
      const r = await t.call("POST", DISABLE, me, { code: recoveryCode(other, 1) });
      expect(await problem(r)).toEqual({ status: 400, code: "invalid_second_step" });
      expect(t.named("disable")).toEqual([]);
    });

    it(`the app code of ${other.slice(0, 4)} is no code of ${me.slice(0, 4)}`, async () => {
      const mine = [-1, 0, 1].map((d) => {
        const s = base32Decode(person(me).secret);
        return s === null ? "" : totpCode(s, DB_STEP + d);
      });
      const theirs = appCode(other);
      if (mine.includes(theirs)) return; // one in a few hundred thousand: nothing to tell apart
      const t = setup();
      const r = await t.call("POST", DISABLE, me, { code: theirs });
      expect(await problem(r)).toEqual({ status: 400, code: "invalid_second_step" });
      expect(t.named("disable")).toEqual([]);
    });
  }

  for (const [me, other] of BOTH) {
    it(`rows sealed for ${other.slice(0, 4)} and handed to ${me.slice(0, 4)} do not open: 503, never a match`, async () => {
      const t = setup({ tryCode: () => Promise.resolve(okTry(other)) });
      const r = await t.call("POST", DISABLE, me, { code: recoveryCode(other, 1) });
      expect(r.status).toBe(503);
      expect(t.named("disable")).toEqual([]);
    });
  }
});

describe("POST /v1/auth/second-step/recovery-codes", () => {
  for (const [me, other] of BOTH) {
    it(`a right code of ${me.slice(0, 4)}: ten shown codes, ten sealed for that person under 1 to 10`, async () => {
      const t = setup();
      const r = await t.call("POST", CODES, me, { code: appCode(me) });
      expect(r.status).toBe(200);
      const body = (await r.json()) as { recovery_codes: string[] };
      expect(Object.keys(body)).toEqual(["recovery_codes"]);
      expect(body.recovery_codes).toHaveLength(10);
      expect(new Set(body.recovery_codes).size).toBe(10);
      for (const shown of body.recovery_codes)
        expect(shown).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){2}$/);

      const [call, ...rest] = t.named("newRecoveryCodes");
      expect(rest).toEqual([]);
      const [, sessionId, claim, sealed, keyId] = call as unknown as [
        string,
        string,
        Claim,
        Buffer[],
        string,
      ];
      expect(sessionId).toBe(`session-of-${me}`);
      expect(claim).toEqual({ step: DB_STEP });
      expect(keyId).toBe(KEY.id);
      expect(sealed).toHaveLength(10);
      sealed.forEach((bytes, i) => {
        expect(Buffer.isBuffer(bytes)).toBe(true);
        const row = { bytes, keyId: KEY.id };
        const shown = body.recovery_codes[i]?.replace(/-/g, "");
        expect(openSecondStep(KEY, me, { recoveryN: i + 1 }, row)).toBe(shown);
        // Under no other number, for no other person, and not as a secret.
        for (let n = 0; n <= 11; n++)
          if (n !== i + 1) expect(openSecondStep(KEY, me, { recoveryN: n }, row)).toBeNull();
        expect(openSecondStep(KEY, other, { recoveryN: i + 1 }, row)).toBeNull();
        expect(openSecondStep(KEY, me, { secret: true }, row)).toBeNull();
        // The plain code is nowhere in the stored bytes.
        expect(bytes.includes(Buffer.from(shown ?? "", "utf8"))).toBe(false);
      });
    });
  }

  it("a recovery code is a right code too, and passes its number", async () => {
    const t = setup();
    const r = await t.call("POST", CODES, PERSON_B, {
      code: typedLoose(recoveryCode(PERSON_B, 10)),
    });
    expect(r.status).toBe(200);
    expect(t.named("newRecoveryCodes")[0]?.[2]).toEqual({ recoveryN: 10 });
  });

  it("a wrong code stores nothing; a store that says false is the same 400 and shows no code", async () => {
    const wrong = setup();
    const typed = await wrong.call("POST", CODES, PERSON_A, { code: wrongAppCode(PERSON_A) });
    expect(wrong.named("newRecoveryCodes")).toEqual([]);
    const refused = setup({ newRecoveryCodes: () => Promise.resolve(false) });
    const said = await refused.call("POST", CODES, PERSON_B, { code: appCode(PERSON_B) });
    expect(typed.status).toBe(400);
    expect(said.status).toBe(400);
    const body = await typed.text();
    expect(await said.text()).toBe(body);
    expect(body).toContain("invalid_second_step");
    expect(body).not.toContain("recovery_codes");
  });
});

describe("PUT /v1/account/two-step-requirement", () => {
  for (const [me] of BOTH)
    for (const required of [true, false])
      it(`${me.slice(0, 4)} sets required=${String(required)} with the claim of the code`, async () => {
        const t = setup();
        const r = await t.call("PUT", REQUIREMENT, me, { required, code: appCode(me) });
        expect(r.status).toBe(200);
        expect(await r.json()).toEqual({ required });
        expect(t.calls).toEqual([
          ["tryCode", `session-of-${me}`, "app"],
          ["setRequired", `session-of-${me}`, required, { step: DB_STEP }],
        ]);
      });

  it("a recovery code passes its number", async () => {
    const t = setup();
    const code = typedLoose(recoveryCode(PERSON_A, 2));
    expect((await t.call("PUT", REQUIREMENT, PERSON_A, { required: true, code })).status).toBe(200);
    expect(t.named("setRequired")).toEqual([
      ["setRequired", `session-of-${PERSON_A}`, true, { recoveryN: 2 }],
    ]);
  });

  it("a wrong code never reaches the store; wrong_code from the store is the same 400", async () => {
    const wrong = setup();
    const typed = await wrong.call("PUT", REQUIREMENT, PERSON_A, {
      required: false,
      code: wrongAppCode(PERSON_A),
    });
    expect(wrong.named("setRequired")).toEqual([]);
    const refused = setup({ setRequired: () => Promise.resolve("wrong_code") });
    const said = await refused.call("PUT", REQUIREMENT, PERSON_B, {
      required: true,
      code: appCode(PERSON_B),
    });
    expect(typed.status).toBe(400);
    expect(said.status).toBe(400);
    const body = await typed.text();
    expect(await said.text()).toBe(body);
    expect(body).toContain("invalid_second_step");
  });

  it("not the holder of the account: 403 not_account_holder; no session: 401", async () => {
    const other = setup({ setRequired: () => Promise.resolve("not_holder") });
    const r = await other.call("PUT", REQUIREMENT, PERSON_B, {
      required: true,
      code: appCode(PERSON_B),
    });
    expect(await problem(r)).toEqual({ status: 403, code: "not_account_holder" });
    const gone = setup({ setRequired: () => Promise.resolve("no_session") });
    const g = await gone.call("PUT", REQUIREMENT, PERSON_A, {
      required: true,
      code: appCode(PERSON_A),
    });
    expect(g.status).toBe(401);
  });

  it("a body without `required`, or with another type, is 400 before any try", async () => {
    const t = setup();
    for (const body of [{ code: appCode(PERSON_A) }, { required: "yes", code: appCode(PERSON_A) }])
      expect((await t.call("PUT", REQUIREMENT, PERSON_A, body)).status).toBe(400);
    expect(t.calls).toEqual([]);
  });
});

describe("the sealing key (§3)", () => {
  const routes = [
    ["POST", DISABLE, {}],
    ["POST", CODES, {}],
    ["PUT", REQUIREMENT, { required: true }],
  ] as const;

  for (const [method, path, extra] of routes) {
    it(`${method} ${path}: a value sealed under another key id is 503, and nothing changes`, async () => {
      for (const [me] of BOTH) {
        const t = setup({ tryCode: () => Promise.resolve(okTry(me, "k0")) });
        const app = await t.call(method, path, me, { ...extra, code: appCode(me) });
        expect(await problem(app)).toEqual({ status: 503, code: "service_unavailable" });
        const rec = await t.call(method, path, me, { ...extra, code: recoveryCode(me, 1) });
        expect(rec.status).toBe(503);
        expect(t.calls).toEqual([]);
        expect(t.lines.join("\n")).not.toContain(appCode(me));
        expect(t.lines.join("\n")).not.toContain(recoveryCode(me, 1));
      }
    });

    it(`${method} ${path}: without a key it is 503 and no try is counted`, async () => {
      const t = setup({}, null);
      const r = await t.call(method, path, PERSON_A, { ...extra, code: appCode(PERSON_A) });
      expect(r.status).toBe(503);
      expect(t.calls).toEqual([]);
    });
  }
});

describe("an error of the database becomes one answer", () => {
  const raised = (code: string, typed: string) =>
    // As the driver wraps it: the SQLSTATE is on the cause, and the text holds what was sent.
    Object.assign(new Error(`Failed query: params: ${typed}`), {
      cause: Object.assign(new Error(`sealed ${typed}`), { code }),
    });
  const routes = [
    ["POST", DISABLE, "disable", {}],
    ["POST", CODES, "newRecoveryCodes", {}],
    ["PUT", REQUIREMENT, "setRequired", { required: true }],
  ] as const;

  for (const [method, path, fn, extra] of routes) {
    it(`${method} ${path}: LRS10 is 403 sign_in_again, LRS12 the 400, LRS11 401`, async () => {
      for (const [me] of BOTH) {
        const code = appCode(me);
        const send = (state: string) =>
          setup({ [fn]: () => Promise.reject(raised(state, code)) }).call(method, path, me, {
            ...extra,
            code,
          });
        expect(await problem(await send("LRS10"))).toEqual({ status: 403, code: "sign_in_again" });
        expect(await problem(await send("LRS12"))).toEqual({
          status: 400,
          code: "invalid_second_step",
        });
        expect((await send("LRS11")).status).toBe(401);
      }
    });

    it(`${method} ${path}: any other error is 503 and the log line has no typed code`, async () => {
      for (const [me] of BOTH)
        for (const state of ["57014", undefined]) {
          const code = typedLoose(recoveryCode(me, 3));
          const error = state === undefined ? new Error(`boom ${code}`) : raised(state, code);
          const t = setup({ [fn]: () => Promise.reject(error) });
          const r = await t.call(method, path, me, { ...extra, code });
          expect(await problem(r)).toEqual({ status: 503, code: "service_unavailable" });
          const body = await (await t.call(method, path, me, { ...extra, code })).text();
          expect(body).not.toContain(recoveryCode(me, 3));
          expect(t.lines.length).toBeGreaterThan(0);
          const log = t.lines.join("\n");
          expect(log).toContain(state ?? "no code");
          for (const secret of [code, code.trim(), recoveryCode(me, 3), "sealed", "boom", "params"])
            expect(log.toLowerCase()).not.toContain(secret.toLowerCase());
        }
    });
  }

  it("GET status: a database error is 503 as well, with the SQLSTATE only", async () => {
    const t = setup({ status: () => Promise.reject(raised("08006", "hash-of-someone")) });
    expect((await t.call("GET", "/v1/auth/second-step", PERSON_A)).status).toBe(503);
    expect(t.lines).toEqual(["second step status: failed (08006)"]);
  });
});
