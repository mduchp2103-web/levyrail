// Attacks on publication and the public receipt, over HTTP against a running stack (C10,
// independent tester; api-spec §6.6, ADR-005 §2.11, rules 2 and 6). Like journey.test.ts it runs
// only with E2E_BASE_URL and E2E_OUTBOX_SECRET (README.md); otherwise it is skipped.
//
// The one thing that must hold on every path: an action whose result is only self-reported is
// never public. The unreadable verification target of the sample action makes the verifier answer
// UNKNOWN, so SUCCEEDED + UNKNOWN is the case under attack, with a second tenant beside it.
import { describe, expect, it } from "vitest";
import { json, stackFromEnv } from "./client.js";

const target = stackFromEnv();
const outboxSecret = process.env.E2E_OUTBOX_SECRET ?? "";
const humanToken = process.env.E2E_HUMAN_TOKEN ?? "fake-human-token";
const describeStack = describe.skipIf(target === null || outboxSecret === "");
const stack = () => {
  if (target === null) throw new Error("E2E_BASE_URL not set");
  return target;
};

const run = Math.random().toString(36).slice(2, 10);
const LINK = /\/auth\/callback#token=([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/;
const NO_SUCH_ACTION = "0190f5d2-0000-7000-8000-00000000e2e1";
// A well-formed public id that nobody has (22 characters, the last one of A, Q, g, w).
const NO_SUCH_PUBLIC = "A".repeat(22);

interface Session {
  cookie: string;
  csrf: string;
  org: string;
}
interface Tenant {
  session: Session;
  key: string;
  actionId: string;
}
const tenants: Partial<Record<"A" | "B", Tenant>> = {};
const need = <T>(v: T | undefined, what: string): T => {
  if (v === undefined) throw new Error(`an earlier step did not set ${what}`);
  return v;
};

async function signUp(email: string): Promise<Session> {
  const sent = await stack().request("/v1/auth/magic-link", {
    body: { email, turnstile_token: humanToken },
  });
  expect(sent.status).toBe(202);
  const until = Date.now() + 5_000;
  let text: string;
  for (;;) {
    const r = await stack().request(`/internal/e2e/outbox?to=${encodeURIComponent(email)}`, {
      bearer: outboxSecret,
    });
    if (r.status === 200) {
      text = (json(r) as { text: string }).text;
      break;
    }
    if (r.status !== 404 || Date.now() > until) throw new Error(`outbox: ${String(r.status)}`);
    await new Promise((res) => setTimeout(res, 100));
  }
  const token = LINK.exec(text)?.[1];
  if (token === undefined) throw new Error("no sign-in link in the message");
  const reply = await stack().request("/v1/auth/magic-link/verify", { body: { token } });
  expect(reply.status).toBe(200);
  const body = json(reply) as { csrf_token: string; org: { id: string } };
  const cookie = reply.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .join("; ");
  return { cookie, csrf: body.csrf_token, org: body.org.id };
}

/** One delegated sample action taken to SUCCEEDED with the verifier's UNKNOWN (unreadable target). */
async function succeededUnverified(session: Session, key: string, tag: string): Promise<string> {
  const unreadable = `https://e2e-${run}-${tag}.unreadable.example/receipt`;
  const created = await stack().request("/v1/actions", {
    bearer: key,
    idempotencyKey: `e2e-pub-${run}-${tag}`,
    body: {
      type: "http.request",
      payload: {
        method: "POST",
        url: "https://api.example.com/v1/notes",
        summary: `publication attack ${tag}`,
        verification: { check: "http_check", url: unreadable, expect: { status: 200 } },
      },
      estimate: { amount_micros: "250000", currency: "USD" },
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });
  expect(created.status).toBe(201);
  const { action_id: id, snapshot_hash: hash } = json(created) as {
    action_id: string;
    snapshot_hash: string;
  };
  const decided = await stack().request(`/v1/approvals/${id}/decision`, {
    session,
    body: { decision: "approve", snapshot_hash: hash },
  });
  expect(decided.status).toBe(201);
  const token = await stack().request(`/v1/actions/${id}/execution-token`, {
    bearer: key,
    idempotencyKey: `e2e-pub-${run}-${tag}-token`,
    body: {},
  });
  expect(token.status).toBe(201);
  const reported = await stack().request(`/v1/actions/${id}/result`, {
    bearer: key,
    idempotencyKey: `e2e-pub-${run}-${tag}-result`,
    body: {
      execution_token: (json(token) as { execution_token: string }).execution_token,
      outcome: "succeeded",
      cost: { state: "reported", items: [] },
    },
  });
  expect(reported.status).toBe(201);
  const until = Date.now() + 30_000;
  for (;;) {
    const r = await stack().request(`/v1/actions/${id}`, { bearer: key });
    expect(r.status).toBe(200);
    const s = json(r) as { status: { verification: string }; evidence_level: string | null };
    if (s.status.verification !== "NOT_CHECKED") {
      expect(s.status.verification).toBe("UNKNOWN");
      expect(s.evidence_level).toBe("self_reported");
      return id;
    }
    if (Date.now() > until) throw new Error(`action ${id}: still NOT_CHECKED after 30 s`);
    await new Promise((res) => setTimeout(res, 500));
  }
}

const publish = (id: string, s: Session | undefined, body: unknown, csrf = s?.csrf) =>
  stack().request(`/v1/actions/${id}/publication`, {
    ...(s === undefined ? {} : { session: { cookie: s.cookie, ...(csrf ? { csrf } : {}) } }),
    body,
  });

describeStack("publication and the public receipt: attacks on an unverified action", () => {
  it("sets up two tenants, each with a SUCCEEDED action whose verification is UNKNOWN", async () => {
    for (const t of ["A", "B"] as const) {
      const session = await signUp(`e2e-pub-${t.toLowerCase()}-${run}@example.com`);
      const created = await stack().request("/v1/api-keys", {
        session,
        body: { kind: "agent", agent_name: "publication-agent" },
      });
      expect(created.status).toBe(201);
      const key = (json(created) as { key: string }).key;
      tenants[t] = { session, key, actionId: await succeededUnverified(session, key, t) };
    }
    expect(tenants.A?.session.org).not.toBe(tenants.B?.session.org);
  });

  it("publishing a SUCCEEDED action whose verification is UNKNOWN → 409 not_publishable, no public id", async () => {
    for (const t of ["A", "B"] as const) {
      const me = need(tenants[t], `tenant ${t}`);
      const reply = await publish(me.actionId, me.session, { public: true });
      expect(reply.status, t).toBe(409);
      expect((json(reply) as { code: string }).code).toBe("not_publishable");
      expect(reply.text).not.toMatch(/"public_id"\s*:\s*"/);
    }
  });

  it("withdrawing what was never public changes nothing: 200, public_id null, twice the same", async () => {
    const me = need(tenants.A, "tenant A");
    const first = await publish(me.actionId, me.session, { public: false });
    const second = await publish(me.actionId, me.session, { public: false });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(json(first)).toMatchObject({ action_id: me.actionId, public: false, public_id: null });
    expect(json(second)).toMatchObject({ public: false, public_id: null });
  });

  it("another tenant's session, or an unknown id, gets the same generic 404 byte for byte (rule 2)", async () => {
    const a = need(tenants.A, "tenant A");
    const b = need(tenants.B, "tenant B");
    const foreign = await publish(a.actionId, b.session, { public: true });
    const unknown = await publish(NO_SUCH_ACTION, b.session, { public: true });
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(foreign.text).toBe(unknown.text.replaceAll(NO_SUCH_ACTION, a.actionId));
    // Withdrawing is no oracle either.
    const foreignOff = await publish(a.actionId, b.session, { public: false });
    expect(foreignOff.status).toBe(404);
    expect(foreignOff.text).toBe(foreign.text);
  });

  it("an agent key cannot publish or withdraw: the route is session only", async () => {
    const a = need(tenants.A, "tenant A");
    for (const body of [{ public: true }, { public: false }]) {
      const reply = await stack().request(`/v1/actions/${a.actionId}/publication`, {
        bearer: a.key,
        body,
      });
      // api-spec §6.6: a session-only route; an agent key is `403 wrong_principal_kind`.
      expect(reply.status, JSON.stringify(body)).toBe(403);
      expect((json(reply) as { code?: string }).code, JSON.stringify(body)).toBe(
        "wrong_principal_kind",
      );
      expect(reply.text).not.toMatch(/"public_id"\s*:\s*"/);
    }
  });

  it("no credential at all → 401, and the answer does not depend on whether the action exists", async () => {
    const a = need(tenants.A, "tenant A");
    const real = await publish(a.actionId, undefined, { public: true });
    const none = await publish(NO_SUCH_ACTION, undefined, { public: true });
    expect(real.status).toBe(401);
    expect(none.status).toBe(401);
    expect(real.text.replaceAll(a.actionId, "ID")).toBe(none.text.replaceAll(NO_SUCH_ACTION, "ID"));
  });

  it("a session without its CSRF token, or with another session's, is refused and writes nothing", async () => {
    const a = need(tenants.A, "tenant A");
    const b = need(tenants.B, "tenant B");
    const without = await stack().request(`/v1/actions/${a.actionId}/publication`, {
      session: { cookie: a.session.cookie },
      body: { public: true },
    });
    const wrong = await publish(a.actionId, a.session, { public: true }, b.session.csrf);
    for (const r of [without, wrong]) {
      // api-spec §6.3 and §6.6: a missing or wrong CSRF token is `403 csrf_failed`, before the body.
      expect(r.status).toBe(403);
      expect((json(r) as { code?: string }).code).toBe("csrf_failed");
      expect(r.text).not.toMatch(/"public_id"\s*:\s*"/);
    }
    // and nothing was written: the action is still not public. Withdrawing with a good session
    // answers `public: false, public_id: null` and a public read of any id is still the 404.
    const state = await publish(a.actionId, a.session, { public: false });
    expect(state.status).toBe(200);
    expect(json(state)).toMatchObject({ public: false, public_id: null });
  });

  it("the body is closed: an unknown field, a missing field, a wrong type and an oversized body → 400", async () => {
    const a = need(tenants.A, "tenant A");
    const bodies: unknown[] = [
      { public: true, public_id: NO_SUCH_PUBLIC },
      { public: true, org_id: need(tenants.B, "tenant B").session.org },
      {},
      { public: "true" },
      { public: 1 },
      { public: null },
      [],
      "public",
      { public: true, pad: "x".repeat(2_000) },
    ];
    for (const body of bodies) {
      const r = await publish(a.actionId, a.session, body);
      expect(r.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(r.text).not.toMatch(/"public_id"\s*:\s*"/);
    }
  });

  it("GET /public/receipts/{id}: every id nobody has is the same 404, whatever its shape", async () => {
    const answers = new Map<string, string>();
    const ids = [
      NO_SUCH_PUBLIC,
      "A".repeat(21),
      "A".repeat(23),
      `${"A".repeat(21)}B`,
      "a".repeat(22),
      `${"A".repeat(20)}%2e%2e`,
      "%2e%2e%2fv1%2fsession",
      "0".repeat(22),
      NO_SUCH_ACTION,
      encodeURIComponent("A".repeat(21) + "A\n"),
    ];
    for (const id of ids) {
      const r = await stack().request(`/public/receipts/${id}`);
      expect(r.status, id).toBe(404);
      expect(r.headers.get("cache-control"), id).toBe("no-store");
      answers.set(id, r.text.replace(/"instance":"[^"]*"/, '"instance":"-"'));
    }
    expect(new Set(answers.values()).size, JSON.stringify([...answers])).toBe(1);
  });

  it("the public read ignores a session, a key and a tenant hint: the same 404, never another body", async () => {
    const a = need(tenants.A, "tenant A");
    const plain = await stack().request(`/public/receipts/${NO_SUCH_PUBLIC}`);
    const withSession = await stack().request(`/public/receipts/${NO_SUCH_PUBLIC}`, {
      session: { cookie: a.session.cookie },
    });
    const withKey = await stack().request(`/public/receipts/${NO_SUCH_PUBLIC}`, {
      bearer: a.key,
    });
    for (const r of [withSession, withKey]) {
      expect(r.status).toBe(404);
      expect(r.text).toBe(plain.text);
    }
  });

  it("an unverified action is in no public path: its id as a public id is a 404, and nothing leaks it", async () => {
    const a = need(tenants.A, "tenant A");
    const r = await stack().request(`/public/receipts/${a.actionId}`);
    expect(r.status).toBe(404);
    const state = await stack().request(`/v1/actions/${a.actionId}`, { bearer: a.key });
    expect(state.text).not.toMatch(/public_id/);
    const receipt = await stack().request(`/v1/actions/${a.actionId}/receipt`, { bearer: a.key });
    expect(receipt.status).toBe(200);
    expect(receipt.text).not.toMatch(/"public_id"\s*:\s*"/);
  });
});
