// What the confirmation routes refuse, pinned to the exact status and problem code, against a running
// stack and two tenants (ADR-034 §3.2, §3.3, api-spec §6.6j, hard rules 2 and 5). The journey file
// beside it shows the accepted paths; this one shows that each refusal is the same answer every
// time, that another org's id is the generic 404 and never a 403, and that a refusal records nothing.
//
// Runs only with E2E_BASE_URL, E2E_OUTBOX_SECRET and E2E_VERIFY_URL (a page the verifier can read)
// and E2E_CONFIRMATIONS=1; otherwise it is skipped. One run makes 2 sign-ups.
import { describe, expect, it } from "vitest";
import { json } from "./client.js";
import type { Reply } from "./client.js";
import { agentKey, outboxSecret, runAction, signUp, stack, target, waitFor } from "./support.js";
import type { Session } from "./support.js";

const verifyUrl = process.env.E2E_VERIFY_URL ?? "";
const verifyText = process.env.E2E_VERIFY_TEXT ?? "";
const enabled =
  target !== null &&
  outboxSecret !== "" &&
  verifyUrl !== "" &&
  process.env.E2E_CONFIRMATIONS === "1";
const describeRefusals = describe.skipIf(!enabled);

const run = Math.random().toString(36).slice(2, 10);
const NO_SUCH = "0190f5d2-0000-7000-8000-00000000e2e8";

interface Tenant {
  session: Session;
  key: string;
  id: string;
}
const t: { a?: Tenant; b?: Tenant } = {};
const need = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("an earlier step did not run");
  return v;
};
const confirmations = (id: string) => `/v1/actions/${id}/confirmations`;
const requests = (id: string) => `/v1/actions/${id}/confirmation-requests`;
const problem = (r: Reply) => json(r) as { code: string; status: number };
const rows = async (tenant: Tenant) => {
  const r = await stack().request(confirmations(tenant.id), { bearer: tenant.key });
  expect(r.status).toBe(200);
  return (json(r) as { data: { id: string; withdraws: string | null }[] }).data;
};

describeRefusals("the confirmation routes refuse exactly, two tenants", () => {
  it("A and B each have a VERIFIED action and no confirmation", async () => {
    for (const name of ["a", "b"] as const) {
      const session = await signUp(`e2e-refuse-${name}-${run}@example.com`);
      const key = await agentKey(session);
      const flow = await runAction(
        session,
        key,
        `refuse-${name}-${run}`,
        verifyUrl,
        verifyText || undefined,
      );
      const state = await waitFor("verification", async () => {
        const r = await stack().request(`/v1/actions/${flow.id}`, { bearer: key });
        const s = json(r) as { status: { verification: string } };
        return s.status.verification === "NOT_CHECKED" ? undefined : s.status.verification;
      });
      expect(state, `the verification of ${name.toUpperCase()}`).toBe("VERIFIED");
      t[name] = { session, key, id: flow.id };
    }
    expect(await rows(need(t.a))).toEqual([]);
    expect(await rows(need(t.b))).toEqual([]);
  }, 90_000);

  it("the confirmation route: each refusal is one status and one code, and records nothing", async () => {
    const a = need(t.a);
    const post = confirmations(a.id);
    const cookieOnly = { session: { cookie: a.session.cookie } };
    const cases: [string, Promise<Reply>, number, string][] = [
      [
        "an agent key",
        stack().request(post, { bearer: a.key, body: { as: "agency" } }),
        403,
        "wrong_principal_kind",
      ],
      [
        "a session without its CSRF token",
        stack().request(post, { ...cookieOnly, body: { as: "agency" } }),
        403,
        "csrf_failed",
      ],
      ["no credential", stack().request(post, { body: { as: "agency" } }), 401, "unauthorized"],
      [
        "the client's side asked for over the agency's route",
        stack().request(post, { session: a.session, body: { as: "client" } }),
        400,
        "validation_failed",
      ],
      [
        "an extra key",
        stack().request(post, { session: a.session, body: { as: "agency", org: "x" } }),
        400,
        "validation_failed",
      ],
      [
        "an empty body",
        stack().request(post, { session: a.session, body: {} }),
        400,
        "validation_failed",
      ],
      [
        "a confirmation and a withdrawal in one body",
        stack().request(post, { session: a.session, body: { as: "agency", withdraws: NO_SUCH } }),
        400,
        "validation_failed",
      ],
      [
        "a withdrawal of something that is not an id",
        stack().request(post, { session: a.session, body: { withdraws: "nope" } }),
        400,
        "validation_failed",
      ],
      [
        "a withdrawal of a confirmation nobody made",
        stack().request(post, { session: a.session, body: { withdraws: NO_SUCH } }),
        409,
        "not_withdrawable",
      ],
    ];
    for (const [name, pending, status, code] of cases) {
      const r = await pending;
      expect([name, r.status, problem(r).code]).toEqual([name, status, code]);
    }
    expect(await rows(a)).toEqual([]);
  });

  it("another org's person and another org's key get the generic 404, on every route", async () => {
    const a = need(t.a);
    const b = need(t.b);
    const same = (x: Reply, y: Reply) => {
      expect(x.text.replace(a.id, "ID")).toBe(y.text.replace(NO_SUCH, "ID"));
    };
    for (const [what, make] of [
      [
        "confirm",
        (id: string) =>
          stack().request(confirmations(id), { session: b.session, body: { as: "agency" } }),
      ],
      [
        "ask for a link",
        (id: string) => stack().request(requests(id), { session: b.session, body: {} }),
      ],
      ["list", (id: string) => stack().request(confirmations(id), { bearer: b.key })],
    ] as const) {
      const foreign = await make(a.id);
      const unknown = await make(NO_SUCH);
      expect([what, foreign.status]).toEqual([what, 404]);
      expect([what, unknown.status]).toEqual([what, 404]);
      same(foreign, unknown);
    }
    expect(await rows(a)).toEqual([]);
    expect(await rows(b)).toEqual([]);
  });

  it("the request route: an agent key, no CSRF header and an extra key are refused; an unchecked address is 409", async () => {
    const a = need(t.a);
    const post = requests(a.id);
    const refused: [string, Promise<Reply>, number, string][] = [
      [
        "an agent key",
        stack().request(post, { bearer: a.key, body: {} }),
        403,
        "wrong_principal_kind",
      ],
      [
        "no CSRF header",
        stack().request(post, { session: { cookie: a.session.cookie }, body: {} }),
        403,
        "csrf_failed",
      ],
      [
        "an extra key (the address is never taken from the body)",
        stack().request(post, { session: a.session, body: { to: "x@example.com" } }),
        400,
        "validation_failed",
      ],
    ];
    for (const [name, pending, status, code] of refused) {
      const r = await pending;
      expect([name, r.status, problem(r).code]).toEqual([name, status, code]);
    }
    // The client's address was never checked, so no link is made. The receipt must be signed before
    // that is the answer: until then the receipt is not confirmable.
    const r = await waitFor("the address answer", async () => {
      const x = await stack().request(post, { session: a.session, body: {} });
      return x.status === 409 && problem(x).code === "not_confirmable" ? undefined : x;
    });
    expect([r.status, problem(r).code]).toEqual([409, "confirmation_email_unchecked"]);
  }, 60_000);

  it("A cannot withdraw B's confirmation, and is told no more than for an id nobody made; B's stays active", async () => {
    const a = need(t.a);
    const b = need(t.b);
    // The receipt is confirmable once it is signed: until then the answer is 409 `not_confirmable`.
    const made = await waitFor("B's confirmation", async () => {
      const x = await stack().request(confirmations(b.id), {
        session: b.session,
        body: { as: "agency" },
      });
      return x.status === 409 && problem(x).code === "not_confirmable" ? undefined : x;
    });
    expect(made.status).toBe(201);
    const theirs = (json(made) as { id: string }).id;
    const attempt = await stack().request(confirmations(a.id), {
      session: a.session,
      body: { withdraws: theirs },
    });
    // The answer is the one for an id nobody made: it tells A nothing about B's rows.
    expect([attempt.status, problem(attempt).code]).toEqual([409, "not_withdrawable"]);
    const nobody = await stack().request(confirmations(a.id), {
      session: a.session,
      body: { withdraws: NO_SUCH },
    });
    expect(attempt.text).toBe(nobody.text);
    expect((await rows(b)).map((r) => r.id)).toEqual([theirs]);
    expect(await rows(a)).toEqual([]);
  });
});
