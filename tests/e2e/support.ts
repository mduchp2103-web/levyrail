// Shared steps of the tester's end-to-end files (C10): sign up through the outbox, make an agent
// key, take one delegated sample action to its result. Nothing here asserts a product rule; the
// test files do. The journey (journey.test.ts) keeps its own copy of these steps.
import { expect } from "vitest";
import { type Stack, json, stackFromEnv } from "./client.js";

export const target = stackFromEnv();
export const outboxSecret = process.env.E2E_OUTBOX_SECRET ?? "";
export const humanToken = process.env.E2E_HUMAN_TOKEN ?? "fake-human-token";
export const stack = (): Stack => {
  if (target === null) throw new Error("E2E_BASE_URL not set");
  return target;
};

export interface Session {
  readonly cookie: string;
  readonly csrf: string;
  readonly org: string;
}

const LINK = /\/auth\/callback#token=([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/;

/** Signs an address up (or in) through the outbox and returns its dashboard session. */
export async function signUp(email: string): Promise<Session> {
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

/** An agent key of the session's org (shown once). */
export async function agentKey(session: Session, name = "tester-agent"): Promise<string> {
  const created = await stack().request("/v1/api-keys", {
    session,
    body: { kind: "agent", agent_name: name },
  });
  expect(created.status).toBe(201);
  return (json(created) as { key: string }).key;
}

export interface FlowResult {
  readonly id: string;
  readonly hash: string;
  readonly token: string;
}

/**
 * One delegated `http.request` action, proposed, approved by the session, given its token and
 * reported as succeeded. `verifyUrl` is the page the independent read will fetch.
 */
export async function runAction(
  session: Session,
  key: string,
  tag: string,
  verifyUrl: string,
  bodyContains?: string,
): Promise<FlowResult> {
  const created = await stack().request("/v1/actions", {
    bearer: key,
    idempotencyKey: `e2e-t-${tag}`,
    body: {
      type: "http.request",
      payload: {
        method: "POST",
        url: "https://api.example.com/v1/notes",
        summary: `tester flow ${tag}`,
        verification: {
          check: "http_check",
          url: verifyUrl,
          expect: {
            status: 200,
            ...(bodyContains === undefined ? {} : { body_contains: bodyContains }),
          },
        },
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
  const issued = await stack().request(`/v1/actions/${id}/execution-token`, {
    bearer: key,
    idempotencyKey: `e2e-t-${tag}-token`,
    body: {},
  });
  expect(issued.status).toBe(201);
  const token = (json(issued) as { execution_token: string }).execution_token;
  const reported = await stack().request(`/v1/actions/${id}/result`, {
    bearer: key,
    idempotencyKey: `e2e-t-${tag}-result`,
    body: { execution_token: token, outcome: "succeeded", cost: { state: "reported", items: [] } },
  });
  expect(reported.status).toBe(201);
  return { id, hash, token };
}

/** Polls until `read` answers a value, or fails after `ms` with `what`. */
export async function waitFor<T>(
  what: string,
  read: () => Promise<T | undefined>,
  ms = 30_000,
): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error(`${what}: not there after ${String(ms / 1000)} s`);
    await new Promise((r) => setTimeout(r, 500));
  }
}
