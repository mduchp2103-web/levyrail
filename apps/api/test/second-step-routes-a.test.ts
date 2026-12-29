// ADR-041 §2.3, §2.8 (proposed): `setup` and `confirm` of the signed-in half, against a fake store
// and a fake session. No database: what is checked is what the route hands the store and answers.
// Two persons in two orgs throughout (hard rule 16).
import { randomBytes } from "node:crypto";
import type { ConnectorKey } from "@levyrail/db";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/auth.js";
import type { ApiDeps } from "../src/deps.js";
import type { ActiveSession } from "../src/routes/person-session.js";
import { registerSecondStepRoutes } from "../src/auth/second-step/routes.js";
import { openSecondStep, sealSecondStep } from "../src/auth/second-step/seal.js";
import type { Claim, CodeTry, Sealed, SecondStepStore } from "../src/auth/second-step/store.js";
import { base32Decode, base32Encode, totpCode } from "../src/auth/totp.js";

const state = vi.hoisted((): { current: unknown; view: unknown } => ({
  current: null,
  view: null,
}));

vi.mock("../src/routes/person-session.js", () => ({
  signedInPerson: () => Promise.resolve(state.current),
}));
vi.mock("../src/auth/session.js", async (original) => ({
  ...(await original<typeof import("../src/auth/session.js")>()),
  readSessionView: () => Promise.resolve(state.view),
}));

const SESSION_SECRET = "s".repeat(64);
const DB_STEP = 59_000_000;
const key: ConnectorKey = { id: "k1", key: randomBytes(32) };

const person = (n: number): ActiveSession =>
  ({
    kind: "active",
    sessionId: `00000000-0000-4000-8000-00000000000${String(n)}`,
    secretHash: `hash-${String(n)}`,
    session: {
      personId: `10000000-0000-4000-8000-00000000000${String(n)}`,
      orgId: `20000000-0000-4000-8000-00000000000${String(n)}`,
      userId: `30000000-0000-4000-8000-00000000000${String(n)}`,
      expiresAt: new Date(Date.now() + 3600_000),
    },
  }) as unknown as ActiveSession;
const A = person(1);
const B = person(2);
const viewOf = (s: ActiveSession) => ({
  user: { id: s.session.userId, display_name: null, email: `p@${s.session.orgId}.example` },
  org: { id: s.session.orgId, name: "Org" },
});

type ConfirmArgs = Parameters<SecondStepStore["confirm"]>[1];
interface Fake {
  readonly store: SecondStepStore;
  readonly order: string[];
  readonly tries: { s: ActiveSession; kind: string }[];
  readonly begins: { s: ActiveSession; pending: Sealed; claim: Claim | null }[];
  readonly confirms: { s: ActiveSession; o: ConfirmArgs }[];
  tryAnswer: (s: ActiveSession) => CodeTry;
  confirmAnswer: string | null;
}
function fakeStore(): Fake {
  const f: Fake = {
    order: [],
    tries: [],
    begins: [],
    confirms: [],
    tryAnswer: () => ({ kind: "ok", dbStep: DB_STEP, sealed: null, recovery: [] }),
    confirmAnswer: "00000000-0000-4000-8000-0000000000ff",
    store: {
      status: () => Promise.resolve(null),
      tryCode: (s, kind) => {
        f.order.push("tryCode");
        f.tries.push({ s: s as ActiveSession, kind });
        return Promise.resolve(f.tryAnswer(s as ActiveSession));
      },
      begin: (s, pending, claim) => {
        f.order.push("begin");
        f.begins.push({ s: s as ActiveSession, pending, claim });
        return Promise.resolve();
      },
      confirm: (s, o) => {
        f.order.push("confirm");
        f.confirms.push({ s: s as ActiveSession, o });
        return Promise.resolve(f.confirmAnswer);
      },
      disable: () => Promise.reject(new Error("not in this file")),
      newRecoveryCodes: () => Promise.reject(new Error("not in this file")),
      setRequired: () => Promise.reject(new Error("not in this file")),
    },
  };
  return f;
}

function appWith(f: Fake, k: ConnectorKey | null = key): Hono<Env> {
  const app = new Hono<Env>();
  const deps = { session: { sessionSecret: SESSION_SECRET }, db: {} } as unknown as ApiDeps;
  registerSecondStepRoutes(app, deps, { store: f.store, key: k, issuer: "Levyrail Test" });
  return app;
}

const post = (app: Hono<Env>, path: string, as: ActiveSession, body: unknown) => {
  state.current = as;
  state.view = viewOf(as);
  return app.request(`/v1/auth/second-step/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": "t" },
    body: JSON.stringify(body),
  });
};
const problemCode = async (r: Response): Promise<unknown> =>
  ((await r.json()) as { code?: unknown }).code;

/** A pending secret of each person, sealed for that person, and the try that hands it out. */
function pendings(f: Fake) {
  const secrets = new Map<ActiveSession, { bytes: Uint8Array; sealed: Sealed }>();
  for (const s of [A, B]) {
    const bytes = randomBytes(20);
    const sealed = {
      bytes: sealSecondStep(key, s.session.personId, { secret: true }, base32Encode(bytes)),
      keyId: key.id,
    };
    secrets.set(s, { bytes, sealed });
  }
  const of = (s: ActiveSession) => {
    const p = secrets.get(s);
    if (p === undefined) throw new Error("no such person");
    return p;
  };
  f.tryAnswer = (s) => ({ kind: "ok", dbStep: DB_STEP, sealed: of(s).sealed, recovery: [] });
  return { of, code: (s: ActiveSession) => totpCode(of(s).bytes, DB_STEP) };
}

let f: Fake;
beforeEach(() => {
  f = fakeStore();
});

describe("POST /v1/auth/second-step/setup (ADR-041 §2.3)", () => {
  it("without a code: begins with no claim and answers the secret it sealed for that person", async () => {
    const app = appWith(f);
    const shown: string[] = [];
    for (const s of [A, B]) {
      const r = await post(app, "setup", s, {});
      expect(r.status).toBe(200);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      const body = (await r.json()) as { secret: string; otpauth_url: string };
      expect(body.secret).toMatch(/^[A-Z2-7]{32}$/);
      expect(body.otpauth_url.startsWith("otpauth://totp/")).toBe(true);
      expect(new URL(body.otpauth_url).searchParams.get("secret")).toBe(body.secret);
      shown.push(body.secret);
    }
    expect(shown[0]).not.toBe(shown[1]);
    expect(f.order).toEqual(["begin", "begin"]);
    expect(f.tries).toEqual([]);
    for (const [i, s] of [A, B].entries()) {
      const b = f.begins[i];
      if (b === undefined) throw new Error("begin was not called");
      expect(b.s).toBe(s);
      expect(b.claim).toBeNull();
      expect(b.pending.keyId).toBe("k1");
      // The stored bytes open to the shown secret for that person, and for nobody else.
      const other = s === A ? B : A;
      expect(openSecondStep(key, s.session.personId, { secret: true }, b.pending)).toBe(shown[i]);
      expect(openSecondStep(key, other.session.personId, { secret: true }, b.pending)).toBeNull();
    }
  });

  it("with a ticket next to a session: 400 invalid_second_step, nothing counted or begun", async () => {
    const app = appWith(f);
    for (const s of [A, B]) {
      const r = await post(app, "setup", s, { ticket: "x".repeat(43) });
      expect(r.status).toBe(400);
      expect(await problemCode(r)).toBe("invalid_second_step");
    }
    expect(f.order).toEqual([]);
  });

  it("with a current code of the active step: counted as `app` first, then begun with its step", async () => {
    const p = pendings(f); // the same sealing as an active secret (seal.ts: one kind)
    const app = appWith(f);
    const r = await post(app, "setup", A, { code: p.code(A) });
    expect(r.status).toBe(200);
    expect(f.order).toEqual(["tryCode", "begin"]);
    expect(f.tries[0]).toEqual({ s: A, kind: "app" });
    expect(f.begins[0]?.claim).toEqual({ step: DB_STEP });
    // The other person's code is not a code of this person: refused after the count, nothing begun.
    const r2 = await post(app, "setup", A, { code: p.code(B) });
    expect(r2.status).toBe(400);
    expect(await problemCode(r2)).toBe("invalid_second_step");
    expect(f.order).toEqual(["tryCode", "begin", "tryCode"]);
  });

  it("without the sealing key: 503 and the store is never called", async () => {
    const app = appWith(f, null);
    for (const s of [A, B]) {
      expect((await post(app, "setup", s, {})).status).toBe(503);
      expect((await post(app, "confirm", s, { code: "123456" })).status).toBe(503);
    }
    expect(f.order).toEqual([]);
  });
});

describe("POST /v1/auth/second-step/confirm (ADR-041 §2.3, §2.8)", () => {
  it("the right code of the pending secret: the matched step, ten sealed codes, a new session", async () => {
    const p = pendings(f);
    const app = appWith(f);
    const sets: string[][] = [];
    for (const s of [A, B]) {
      const r = await post(app, "confirm", s, { code: p.code(s) });
      expect(r.status).toBe(200);
      const body = (await r.json()) as {
        recovery_codes: string[];
        session: { user: { id: string }; org: { id: string }; expires_at: string };
      };
      expect(body.recovery_codes).toHaveLength(10);
      expect(new Set(body.recovery_codes).size).toBe(10);
      for (const code of body.recovery_codes)
        expect(code).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
      expect(body.session.user.id).toBe(s.session.userId);
      expect(body.session.org.id).toBe(s.session.orgId);
      expect(body.session.expires_at).toBe(s.session.expiresAt.toISOString());
      const cookies = r.headers.getSetCookie();
      expect(cookies.some((c) => c.startsWith("__Host-levyrail_session="))).toBe(true);
      expect(cookies.some((c) => c.startsWith("__Host-levyrail_csrf="))).toBe(true);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      sets.push(body.recovery_codes);
    }
    expect(f.order).toEqual(["tryCode", "confirm", "tryCode", "confirm"]);
    expect(f.tries.map((t) => t.kind)).toEqual(["pending", "pending"]);
    for (const [i, s] of [A, B].entries()) {
      const call = f.confirms[i];
      if (call === undefined) throw new Error("confirm was not called");
      const other = s === A ? B : A;
      expect(call.s).toBe(s);
      expect(call.o.step).toBe(DB_STEP);
      expect(call.o.keyId).toBe("k1");
      expect(call.o.pending.equals(p.of(s).sealed.bytes)).toBe(true);
      expect(call.o.newSecretHash).not.toBe(s.secretHash);
      expect(call.o.codes).toHaveLength(10);
      for (const [n0, bytes] of call.o.codes.entries()) {
        const sealed = { bytes, keyId: "k1" };
        const plain = openSecondStep(key, s.session.personId, { recoveryN: n0 + 1 }, sealed);
        // Each opens under its own number for that person only, to the code that was shown.
        expect(plain).toBe(sets[i]?.[n0]?.replace(/-/g, ""));
        expect(
          openSecondStep(key, other.session.personId, { recoveryN: n0 + 1 }, sealed),
        ).toBeNull();
        expect(
          openSecondStep(key, s.session.personId, { recoveryN: ((n0 + 1) % 10) + 1 }, sealed),
        ).toBeNull();
      }
    }
    expect(f.confirms[0]?.o.newSecretHash).not.toBe(f.confirms[1]?.o.newSecretHash);
  });

  it("a wrong code, or the other person's right code: 400 and nothing confirmed", async () => {
    const p = pendings(f);
    const app = appWith(f);
    const wrong = p.code(A) === "000000" ? "000001" : "000000";
    for (const code of [wrong, p.code(B)]) {
      const r = await post(app, "confirm", A, { code });
      expect(r.status).toBe(400);
      expect(await problemCode(r)).toBe("invalid_second_step");
      expect(r.headers.getSetCookie()).toEqual([]);
    }
    expect(f.order).toEqual(["tryCode", "tryCode"]);
  });

  it("a recovery-shaped code never confirms: counted first, then 400", async () => {
    pendings(f);
    const app = appWith(f);
    for (const s of [A, B]) {
      const r = await post(app, "confirm", s, { code: "ABCD-EFGH-2345" });
      expect(r.status).toBe(400);
      expect(await problemCode(r)).toBe("invalid_second_step");
    }
    expect(f.order).toEqual(["tryCode", "tryCode"]);
    expect(f.tries).toEqual([
      { s: A, kind: "pending" },
      { s: B, kind: "pending" },
    ]);
  });

  it("a text that reads as no code is counted too, then 400", async () => {
    pendings(f);
    const r = await post(appWith(f), "confirm", A, { code: "12345" });
    expect(r.status).toBe(400);
    expect(f.order).toEqual(["tryCode"]);
  });

  it("a throttled or refused try: 429 with Retry-After, or 400; nothing compared or confirmed", async () => {
    const p = pendings(f);
    const app = appWith(f);
    f.tryAnswer = () => ({ kind: "throttled", retryAfterSeconds: 77 });
    const r = await post(app, "confirm", A, { code: p.code(A) });
    expect(r.status).toBe(429);
    expect(r.headers.get("Retry-After")).toBe("77");
    f.tryAnswer = () => ({ kind: "refused" });
    const r2 = await post(app, "confirm", B, { code: p.code(B) });
    expect(r2.status).toBe(400);
    expect(await problemCode(r2)).toBe("invalid_second_step");
    expect(f.order).toEqual(["tryCode", "tryCode"]);
  });

  it("no pending secret: 400 after the count", async () => {
    const r = await post(appWith(f), "confirm", A, { code: "123456" });
    expect(r.status).toBe(400);
    expect(await problemCode(r)).toBe("invalid_second_step");
    expect(f.order).toEqual(["tryCode"]);
  });

  it("a pending secret sealed for another person does not open: 503, never `wrong code`", async () => {
    const p = pendings(f);
    f.tryAnswer = () => ({ kind: "ok", dbStep: DB_STEP, sealed: p.of(B).sealed, recovery: [] });
    const r = await post(appWith(f), "confirm", A, { code: p.code(B) });
    expect(r.status).toBe(503);
    expect(f.order).toEqual(["tryCode"]);
  });

  it("the store turns nothing on (null): 400, no cookie and no recovery code in the answer", async () => {
    const p = pendings(f);
    f.confirmAnswer = null;
    const app = appWith(f);
    for (const s of [A, B]) {
      const r = await post(app, "confirm", s, { code: p.code(s) });
      expect(r.status).toBe(400);
      expect(r.headers.getSetCookie()).toEqual([]);
      const body = (await r.json()) as Record<string, unknown>;
      expect(body.code).toBe("invalid_second_step");
      expect(body.recovery_codes).toBeUndefined();
    }
    expect(f.order).toEqual(["tryCode", "confirm", "tryCode", "confirm"]);
  });

  it("a ticket next to a session: 400 before any count", async () => {
    const p = pendings(f);
    const r = await post(appWith(f), "confirm", A, { code: p.code(A), ticket: "x".repeat(43) });
    expect(r.status).toBe(400);
    expect(await problemCode(r)).toBe("invalid_second_step");
    expect(f.order).toEqual([]);
  });

  it("the shown secret of `setup` confirms: its code at the database's step is the matched step", async () => {
    const app = appWith(f);
    const set = (await (await post(app, "setup", A, {})).json()) as { secret: string };
    const pending = f.begins[0]?.pending;
    const bytes = base32Decode(set.secret);
    if (pending === undefined || bytes === null) throw new Error("setup stored nothing");
    f.tryAnswer = () => ({ kind: "ok", dbStep: DB_STEP, sealed: pending, recovery: [] });
    const r = await post(app, "confirm", A, { code: totpCode(bytes, DB_STEP) });
    expect(r.status).toBe(200);
    expect(f.confirms[0]?.o.step).toBe(DB_STEP);
  });
});
