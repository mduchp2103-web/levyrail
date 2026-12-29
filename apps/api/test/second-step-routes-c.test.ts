// [C7] ADR-041 §2.3, §2.4 points 5, 6 and 10: the counted try and the one answer of the signed-in
// routes that take a code (disable, recovery-codes, two-step-requirement), against a fake store and
// without a database. The session is a fake of `signedInPerson`; two persons in every data case.
import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerSecondStepRoutes } from "../src/auth/second-step/routes.js";
import { sealSecondStep } from "../src/auth/second-step/seal.js";
import type {
  Claim,
  CodeTry,
  DisableOutcome,
  RequirementOutcome,
  SecondStepStore,
} from "../src/auth/second-step/store.js";
import { STEP_SECONDS, base32Encode, totpCode } from "../src/auth/totp.js";

vi.mock("../src/routes/person-session.js", () => ({
  signedInPerson: (c: { req: { header(name: string): string | undefined } }) => {
    const who = c.req.header("X-Test-Person") === "b" ? "b" : "a";
    const n = who === "a" ? "1" : "2";
    return Promise.resolve({
      kind: "active",
      sessionId: `00000000-0000-4000-8000-00000000000${n}`,
      secretHash: `hash-of-${who}`,
      session: {
        personId: `${n}${n}${n}${n}${n}${n}${n}${n}-0000-4000-8000-000000000000`,
        orgId: `0000000${n}-aaaa-4000-8000-000000000000`,
        userId: `0000000${n}-bbbb-4000-8000-000000000000`,
        expiresAt: new Date("2030-01-01T00:00:00Z"),
      },
    });
  },
}));

/** The 15-minute window of the tries (ADR-041 §2.3), in seconds. */
const TRY_WINDOW_SECONDS = 15 * 60;
const KEY = { id: "k1", key: randomBytes(32) };
const DB_STEP = 61_234_567;
type Who = "a" | "b";
const PERSON: Record<Who, string> = {
  a: "11111111-0000-4000-8000-000000000000",
  b: "22222222-0000-4000-8000-000000000000",
};
const RECOVERY: Record<Who, string> = { a: "ABCDEFGHIJKL", b: "MNOPQRSTUVWX" };

/** A secret whose codes of the steps around `DB_STEP` and of `otherStep` all differ. */
function secretFor(otherStep: number): Uint8Array {
  for (;;) {
    const s = randomBytes(20);
    const steps = [DB_STEP - 2, DB_STEP - 1, DB_STEP, DB_STEP + 1, DB_STEP + 2, otherStep];
    if (new Set(steps.map((x) => totpCode(s, x))).size === steps.length) return s;
  }
}
const FAR = new Date("2001-02-03T04:05:06Z");
const FAR_STEP = Math.floor(FAR.getTime() / 1000 / STEP_SECONDS);
const SECRET: Record<Who, Uint8Array> = { a: secretFor(FAR_STEP), b: secretFor(FAR_STEP) };

const okTry = (who: Who, dbStep = DB_STEP): CodeTry => ({
  kind: "ok",
  dbStep,
  sealed: {
    bytes: sealSecondStep(KEY, PERSON[who], { secret: true }, base32Encode(SECRET[who])),
    keyId: KEY.id,
  },
  recovery: [
    {
      n: 1,
      keyId: KEY.id,
      bytes: sealSecondStep(KEY, PERSON[who], { recoveryN: 1 }, "ZZZZZZZZZZZZ"),
    },
    {
      n: 2,
      keyId: KEY.id,
      bytes: sealSecondStep(KEY, PERSON[who], { recoveryN: 2 }, RECOVERY[who]),
    },
  ],
});

interface Harness {
  readonly app: Hono;
  readonly calls: string[];
  readonly tries: { sessionId: string; kind: string }[];
  readonly claims: Claim[];
  readonly logged: unknown[];
  tryResult: (sessionId: string) => CodeTry;
  disable: DisableOutcome;
  newCodes: boolean;
  setRequired: RequirementOutcome;
}

function harness(): Harness {
  const h: Harness = {
    app: new Hono(),
    calls: [],
    tries: [],
    claims: [],
    logged: [],
    tryResult: (sessionId) => okTry(sessionId.endsWith("1") ? "a" : "b"),
    disable: "ok",
    newCodes: true,
    setRequired: "ok",
  };
  const store: SecondStepStore = {
    status: () => Promise.resolve(null),
    tryCode: (s, kind) => {
      h.calls.push("tryCode");
      h.tries.push({ sessionId: s.sessionId, kind });
      return Promise.resolve(h.tryResult(s.sessionId));
    },
    begin: () => Promise.resolve(),
    confirm: () => Promise.resolve(null),
    disable: (_s, claim) => {
      h.calls.push("disable");
      h.claims.push(claim);
      return Promise.resolve(h.disable);
    },
    newRecoveryCodes: (_s, claim) => {
      h.calls.push("newRecoveryCodes");
      h.claims.push(claim);
      return Promise.resolve(h.newCodes);
    },
    setRequired: (_s, _required, claim) => {
      h.calls.push("setRequired");
      h.claims.push(claim);
      return Promise.resolve(h.setRequired);
    },
  };
  const log = (...args: unknown[]) => void h.logged.push(...args);
  const deps = {
    session: { sessionSecret: randomBytes(32) },
    db: {},
    logger: { error: log, warn: log, info: log, debug: log },
  };
  registerSecondStepRoutes(h.app as never, deps as never, {
    store,
    key: KEY,
    issuer: "Levyrail test",
  });
  return h;
}

const ROUTES = [
  { name: "disable", method: "POST", path: "/v1/auth/second-step/disable", extra: {} },
  {
    name: "recovery-codes",
    method: "POST",
    path: "/v1/auth/second-step/recovery-codes",
    extra: {},
  },
  {
    name: "two-step-requirement",
    method: "PUT",
    path: "/v1/account/two-step-requirement",
    extra: { required: true },
  },
] as const;
type Route = (typeof ROUTES)[number];
const WORK = {
  disable: "disable",
  "recovery-codes": "newRecoveryCodes",
  "two-step-requirement": "setRequired",
};

const send = (h: Harness, r: Route, code: string, who: Who = "a") =>
  h.app.request(r.path, {
    method: r.method,
    headers: { "Content-Type": "application/json", "X-Test-Person": who },
    body: JSON.stringify({ ...r.extra, code }),
  });

/** Status, body text and every header but Date, as one comparable text. */
async function shape(res: Response): Promise<string> {
  const headers = [...res.headers.entries()]
    .filter(([k]) => k.toLowerCase() !== "date")
    .sort(([x], [y]) => x.localeCompare(y));
  return JSON.stringify({ status: res.status, headers, body: await res.text() });
}

async function expectInvalid(res: Response): Promise<void> {
  expect(res.status).toBe(400);
  expect(((await res.clone().json()) as { code: string }).code).toBe("invalid_second_step");
}

const good = (who: Who, step = DB_STEP) => totpCode(SECRET[who], step);
/** Six digits that are no code of the person's window. */
function wrong(who: Who): string {
  const window = [DB_STEP - 1, DB_STEP, DB_STEP + 1].map((s) => good(who, s));
  return ["000000", "111111", "222222", "333333"].find((c) => !window.includes(c)) ?? "444444";
}

describe.each(ROUTES)("ADR-041 tries and the one answer: $name", (r) => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers a right code of each person, with that person's session and claim", async () => {
    for (const who of ["a", "b"] as const) {
      const res = await send(h, r, good(who), who);
      expect(res.status).toBe(200);
    }
    expect(h.tries.map((t) => t.sessionId)).toEqual([
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
    ]);
    expect(h.claims).toEqual([{ step: DB_STEP }, { step: DB_STEP }]);
    expect(h.calls).toEqual(["tryCode", WORK[r.name], "tryCode", WORK[r.name]]);
  });

  it.each(["12345", "abc", "ABCDEFGHIJK", "1234567", "ABCDEFGHIJK9"])(
    "counts the try before any compare for the badly formed code %s, then 400",
    async (code) => {
      // A store that answers `ok` with nothing to compare: the count still happened first.
      for (const who of ["a", "b"] as const) {
        const res = await send(h, r, code, who);
        await expectInvalid(res);
      }
      expect(h.calls).toEqual(["tryCode", "tryCode"]);
      expect(h.tries.map((t) => t.kind)).toEqual(["app", "app"]);
    },
  );

  it("counts a try even when the store then refuses, and never reaches the work", async () => {
    h.tryResult = () => ({ kind: "refused" });
    for (const code of [good("a"), "abc", RECOVERY.a]) await expectInvalid(await send(h, r, code));
    expect(h.calls).toEqual(["tryCode", "tryCode", "tryCode"]);
  });

  it("tries as `app` for six digits and as `recovery` for a 12-character base32 code", async () => {
    expect((await send(h, r, good("a"))).status).toBe(200);
    expect((await send(h, r, "123 456")).status).toBeGreaterThan(0);
    expect((await send(h, r, RECOVERY.a)).status).toBe(200);
    expect((await send(h, r, "mnop-qrst-uvwx", "b")).status).toBe(200);
    expect(h.tries.map((t) => t.kind)).toEqual(["app", "app", "recovery", "recovery"]);
    expect(h.claims.slice(-2)).toEqual([{ recoveryN: 2 }, { recoveryN: 2 }]);
  });

  it.each([1, 17, 899, TRY_WINDOW_SECONDS])(
    "throttled (%i s left) is 429 with Retry-After and the RateLimit headers",
    async (left) => {
      h.tryResult = () => ({ kind: "throttled", retryAfterSeconds: left });
      for (const who of ["a", "b"] as const) {
        const res = await send(h, r, good(who), who);
        expect(res.status).toBe(429);
        expect(res.headers.get("Retry-After")).toBe(String(left));
        expect(res.headers.get("RateLimit-Limit")).toBe("5");
        expect(res.headers.get("RateLimit-Remaining")).toBe("0");
        expect(res.headers.get("RateLimit-Reset")).toBe(String(left));
        expect(((await res.json()) as { code: string }).code).toBe("rate_limited");
      }
      expect(h.calls).toEqual(["tryCode", "tryCode"]);
    },
  );

  it.each([0, -3, -100_000])("a throttled reset of %i s is clamped up to 1", async (left) => {
    h.tryResult = () => ({ kind: "throttled", retryAfterSeconds: left });
    const res = await send(h, r, good("a"));
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("1");
    expect(res.headers.get("RateLimit-Reset")).toBe("1");
  });

  // src/auth/second-step/shared.ts:28 (`tooManyTries`): `Math.max(1, retryAfterSeconds)` has no
  // upper bound, so a store answer beyond the window is repeated as it is; the task's expectation
  // is a reset within [1, TRY_WINDOW_SECONDS].
  it.fails("a throttled reset beyond the window is clamped down to the window", async () => {
    h.tryResult = () => ({ kind: "throttled", retryAfterSeconds: TRY_WINDOW_SECONDS + 1 });
    const res = await send(h, r, good("a"));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("RateLimit-Reset"))).toBeLessThanOrEqual(TRY_WINDOW_SECONDS);
    expect(Number(res.headers.get("Retry-After"))).toBeLessThanOrEqual(TRY_WINDOW_SECONDS);
  });

  it("the throttled answer is the same whatever was typed and whoever typed it", async () => {
    h.tryResult = () => ({ kind: "throttled", retryAfterSeconds: 300 });
    const shapes = new Set<string>();
    for (const [code, who] of [
      [good("a"), "a"],
      [wrong("a"), "a"],
      ["abc", "b"],
      [RECOVERY.b, "b"],
    ] as const)
      shapes.add(await shape(await send(h, r, code, who)));
    expect(shapes.size).toBe(1);
  });

  it("one answer, byte for byte: wrong, malformed, refused, the store's no, another person's code", async () => {
    const shapes: Record<string, string> = {};
    const take = async (label: string, res: Response) => {
      await expectInvalid(res);
      shapes[label] = await shape(res);
    };
    await take("wrong app code", await send(h, r, wrong("a")));
    await take("wrong recovery code", await send(h, r, "QQQQ-QQQQ-QQQQ"));
    await take("malformed 5", await send(h, r, "12345"));
    await take("malformed letters", await send(h, r, "abc"));
    await take("malformed 11", await send(h, r, "ABCDEFGHIJK"));
    await take("app code of b in a's session", await send(h, r, good("b"), "a"));
    await take("recovery code of b in a's session", await send(h, r, RECOVERY.b, "a"));
    await take("app code of a in b's session", await send(h, r, good("a"), "b"));
    await take("recovery code of a in b's session", await send(h, r, RECOVERY.a, "b"));
    await take("step two before", await send(h, r, good("a", DB_STEP - 2)));
    await take("step two after", await send(h, r, good("b", DB_STEP + 2), "b"));
    // Nothing above reached the work: no code matched.
    expect(h.calls.filter((c) => c !== "tryCode")).toEqual([]);

    // The store says no to a code the route matched (used meanwhile, a step already claimed).
    h.disable = "wrong_code";
    h.newCodes = false;
    h.setRequired = "wrong_code";
    await take("the store's no, app", await send(h, r, good("a")));
    await take("the store's no, recovery", await send(h, r, RECOVERY.b, "b"));
    expect(h.calls.filter((c) => c !== "tryCode")).toEqual([WORK[r.name], WORK[r.name]]);

    h.tryResult = () => ({ kind: "refused" });
    await take("refused, right code", await send(h, r, good("a")));
    await take("refused, malformed", await send(h, r, "abc", "b"));
    h.tryResult = (id) =>
      ({
        ...(okTry(id.endsWith("1") ? "a" : "b") as object),
        sealed: null,
        recovery: [],
      }) as CodeTry;
    await take("nothing to compare with", await send(h, r, good("a")));

    const distinct = new Set(Object.values(shapes));
    expect([...distinct]).toHaveLength(1);
    const one = JSON.parse([...distinct][0] ?? "{}") as { headers: [string, string][] };
    const names = one.headers.map(([k]) => k.toLowerCase());
    expect(names).toContain("cache-control");
    expect(names).not.toContain("retry-after");
    expect(names.filter((n) => n.startsWith("ratelimit"))).toEqual([]);
  });

  it("the window is the step of the try (the database's), not this process's clock", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(FAR);
    expect(Math.floor(Date.now() / 1000 / STEP_SECONDS)).toBe(FAR_STEP);
    for (const who of ["a", "b"] as const) {
      // The code of the process clock's step is no code.
      await expectInvalid(await send(h, r, good(who, FAR_STEP), who));
      expect(h.calls.filter((c) => c !== "tryCode")).toEqual([]);
    }
    for (const who of ["a", "b"] as const)
      for (const step of [DB_STEP - 1, DB_STEP, DB_STEP + 1])
        expect((await send(h, r, good(who, step), who)).status).toBe(200);
    expect(h.claims).toEqual(
      [DB_STEP - 1, DB_STEP, DB_STEP + 1, DB_STEP - 1, DB_STEP, DB_STEP + 1].map((step) => ({
        step,
      })),
    );
  });

  it("follows the step of each try: the same code stops matching when the database step moves", async () => {
    const code = good("a");
    expect((await send(h, r, code)).status).toBe(200);
    h.tryResult = () => okTry("a", DB_STEP + 2);
    await expectInvalid(await send(h, r, code));
    h.tryResult = () => okTry("a", DB_STEP + 1);
    expect((await send(h, r, code)).status).toBe(200);
    expect(h.claims).toEqual([{ step: DB_STEP }, { step: DB_STEP }]);
  });

  it.each([-2, 2, -3, 3])("refuses the code of the database step %i", async (d) => {
    for (const who of ["a", "b"] as const)
      await expectInvalid(await send(h, r, good(who, DB_STEP + d), who));
    expect(h.calls).toEqual(["tryCode", "tryCode"]);
  });

  it("no answer repeats the typed code and the logger never receives it", async () => {
    const marks = ["918273", "xq7-not-a-code-zz", "QWER-TYUI-OPAS", "73hx2 kd9w", "ABCDEFGHIJK"];
    const bodies: string[] = [];
    const run = async () => {
      for (const who of ["a", "b"] as const)
        for (const code of [...marks, good(who), RECOVERY[who], good(who === "a" ? "b" : "a")]) {
          const res = await send(h, r, code, who);
          const text = await res.text();
          const heads = JSON.stringify([...res.headers.entries()]);
          bodies.push(text);
          for (const typed of [code, code.replace(/[ -]/g, ""), code.toUpperCase()]) {
            expect(text).not.toContain(typed);
            expect(heads).not.toContain(typed);
          }
        }
    };
    await run();
    h.disable = "wrong_code";
    h.newCodes = false;
    h.setRequired = "wrong_code";
    await run();
    h.tryResult = () => ({ kind: "refused" });
    await run();
    h.tryResult = () => ({ kind: "throttled", retryAfterSeconds: 60 });
    await run();
    // A sealed value that does not open (503) logs its case, never the code.
    h.tryResult = () => okTry("b");
    const res = await send(h, r, good("a"), "a");
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain(good("a"));
    // A store that throws: the log has the route's name at most.
    h.tryResult = () => {
      throw new Error(`boom ${good("a")}`);
    };
    expect((await send(h, r, good("a"))).status).toBe(503);

    expect(bodies.length).toBeGreaterThan(0);
    expect(h.logged.length).toBeGreaterThan(0);
    const logText = h.logged
      .map((x) => (x instanceof Error ? `${x.message} ${x.stack ?? ""}` : JSON.stringify(x)))
      .join("\n");
    for (const who of ["a", "b"] as const)
      for (const typed of [...marks, good(who), RECOVERY[who], base32Encode(SECRET[who])])
        expect(logText).not.toContain(typed);
  });
});
