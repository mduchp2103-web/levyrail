// The customer journey of the beta, end to end over HTTP against a running stack (LEV-018,
// docs/BETA_SCOPE.md §1 and §3): sign-up → API key → sample workflow → propose → approve →
// execution token → result report → verifier → receipt. Delegated mode only (customers).
//
// Runs only when E2E_BASE_URL names a stack (README.md); otherwise the whole journey is skipped
// and `client.test.ts` alone runs. A step whose endpoint does not exist yet is an `it.todo`
// naming the ADR section that defines it; it becomes a real step when that endpoint merges.
// Steps share state and run in order (one file, `fileParallelism: false`).
import { describe, expect, it } from "vitest";
import { type Stack, json, stackFromEnv } from "./client.js";

const target = stackFromEnv();
const describeStack = describe.skipIf(target === null);
const stack = () => {
  if (target === null) throw new Error("E2E_BASE_URL not set");
  return target;
};

/** A well-formed id that no tenant owns. */
const NO_SUCH_ACTION = "0190f5d2-0000-7000-8000-00000000e2e0";

describeStack("0. the stack is up", () => {
  it("GET /health → 200 ok", async () => {
    const r = await stack().request("/health");
    expect(r.status).toBe(200);
    expect(json(r)).toEqual({ status: "ok" });
  });

  it("GET /ready → 200 ready: database migrated and a worker heartbeat (LEV-005 §1.6)", async () => {
    const r = await stack().request("/ready");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(json(r)).toMatchObject({ status: "ready" });
  });

  it("no key, or a key that does not exist → 401 with the same body (rule 2: default deny)", async () => {
    const none = await stack().request(`/v1/actions/${NO_SUCH_ACTION}`);
    const bogus = await stack().request(`/v1/actions/${NO_SUCH_ACTION}`, {
      bearer: "lr_e2e_not_a_key",
    });
    expect(none.status).toBe(401);
    expect(bogus.status).toBe(401);
    expect(bogus.text).toBe(none.text);
  });
});

// Step 1 reads the sign-in link through `GET /internal/e2e/outbox` (ADR-005 §8 item 1): the stack
// runs with LEVYRAIL_EMAIL_PROVIDER=outbox and the fake human check (development or staging), and
// the journey gets the route's secret as E2E_OUTBOX_SECRET. Without it the sign-in steps are
// skipped with a warning (a stack with a real e-mail provider has no outbox to read).
const outboxSecret = process.env.E2E_OUTBOX_SECRET ?? "";
const humanToken = process.env.E2E_HUMAN_TOKEN ?? "fake-human-token";
if (target !== null && outboxSecret === "")
  console.warn("e2e: E2E_OUTBOX_SECRET is not set; the sign-in steps of the journey are SKIPPED");
const itOutbox = it.skipIf(target === null || outboxSecret === "");

/** One run, its own addresses: a second run never reads the first run's link. */
const run = Math.random().toString(36).slice(2, 10);
const tenants = ["A", "B"] as const;
type Tenant = (typeof tenants)[number];
const address: Record<Tenant, string> = {
  A: `e2e-a-${run}@example.com`,
  B: `e2e-b-${run}@example.com`,
};
/** The sign-in token each tenant's link carries (step 1), for the verify step. */
const signInToken: Partial<Record<Tenant, string>> = {};
/** Each tenant's dashboard session after the verify step (step 1). */
const signedIn: Partial<Record<Tenant, { cookie: string; csrf: string; org: string }>> = {};
/** Each tenant's agent key (step 2), shown once, and its id. */
const agentKey: Partial<Record<Tenant, { id: string; key: string }>> = {};
/** A value an earlier step must have set; a missing one fails this step by name. */
function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`an earlier step did not set ${what}`);
  return value;
}
const LINK = /\/auth\/callback#token=([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/;

/** The newest message for an address; the API sends after it answers, so wait for it briefly. */
async function newestMessage(to: string): Promise<{ to: string; text: string }> {
  const path = `/internal/e2e/outbox?to=${encodeURIComponent(to)}`;
  const until = Date.now() + 5_000;
  for (;;) {
    const reply = await stack().request(path, { bearer: outboxSecret });
    if (reply.status === 200) return json(reply) as { to: string; text: string };
    if (reply.status !== 404 || Date.now() > until)
      throw new Error(`outbox for ${to}: status ${String(reply.status)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describeStack("1. sign-up and sample workspace (ADR-005 §2.1, §2.2), tenants A and B", () => {
  itOutbox(
    "POST /v1/auth/magic-link for A and for B → 202 {status: sent}; each link is read from the " +
      "outbox (ADR-005 §8 item 1) and carries its own one-time token",
    async () => {
      for (const t of tenants) {
        const reply = await stack().request("/v1/auth/magic-link", {
          body: { email: address[t], turnstile_token: humanToken },
        });
        expect(reply.status).toBe(202);
        expect(json(reply)).toEqual({ status: "sent" });
      }
      for (const t of tenants) {
        const message = await newestMessage(address[t]);
        expect(message.to).toBe(address[t]);
        const token = LINK.exec(message.text)?.[1];
        expect(token).toBeDefined();
        if (token !== undefined) signInToken[t] = token;
      }
      expect(signInToken.A).not.toBe(signInToken.B);
    },
  );

  itOutbox(
    "the outbox route answers like an unknown path without its secret, with a wrong one, and " +
      "for an address that was never sent to (ADR-005 §8 item 1)",
    async () => {
      const unknown = await stack().request("/internal/e2e/no-such-route");
      const path = `/internal/e2e/outbox?to=${encodeURIComponent(address.A)}`;
      const probes = [
        await stack().request(path),
        await stack().request(path, { bearer: `${outboxSecret}x` }),
        await stack().request(
          `/internal/e2e/outbox?to=${encodeURIComponent(`e2e-none-${run}@example.com`)}`,
          { bearer: outboxSecret },
        ),
      ];
      // A problem names its own path in `instance`; everything else is the unknown path's answer.
      const expected = unknown.text.replace(
        '"instance":"/internal/e2e/no-such-route"',
        '"instance":"/internal/e2e/outbox"',
      );
      expect(expected).not.toBe(unknown.text);
      for (const probe of probes) {
        expect(probe.status).toBe(404);
        expect(probe.text).toBe(expected);
      }
    },
  );

  itOutbox(
    "POST /v1/auth/magic-link/verify → 200 with session and csrf_token; verifying the same " +
      "token again → 400 invalid_token (ADR-005 §2.1)",
    async () => {
      for (const t of tenants) {
        const token = need(signInToken[t], `the sign-in token of ${t}`);
        const reply = await stack().request("/v1/auth/magic-link/verify", { body: { token } });
        expect(reply.status).toBe(200);
        const body = json(reply) as {
          user: { id: string; email: string };
          org: { id: string };
          csrf_token: string;
        };
        expect(body.user.email).toBe(address[t]);
        const cookie = reply.headers
          .getSetCookie()
          .map((c) => c.split(";")[0] ?? "")
          .join("; ");
        expect(cookie.includes("__Host-levyrail_session=")).toBe(true);
        signedIn[t] = { cookie, csrf: body.csrf_token, org: body.org.id };
      }
      expect(signedIn.A?.org).not.toBe(signedIn.B?.org);
      for (const t of tenants) {
        const again = await stack().request("/v1/auth/magic-link/verify", {
          body: { token: signInToken[t] },
        });
        expect(again.status).toBe(400);
        expect((json(again) as { code: string }).code).toBe("invalid_token");
        expect(again.headers.getSetCookie().length).toBe(0);
      }
    },
  );
  itOutbox(
    "GET /v1/session → the user's own Sample workspace only; A never sees B's org (ADR-005 §2.3)",
    async () => {
      for (const [t, other] of [
        ["A", "B"],
        ["B", "A"],
      ] as const) {
        const me = need(signedIn[t], `the session of ${t}`);
        const them = need(signedIn[other], `the session of ${other}`);
        const reply = await stack().request("/v1/session", { session: me });
        expect(reply.status).toBe(200);
        const body = json(reply) as { org: { id: string }; user: { email: string } };
        expect(body.org.id).toBe(me.org);
        expect(body.user.email).toBe(address[t]);
        expect(reply.text.includes(them.org)).toBe(false);
        expect(reply.text.includes(address[other])).toBe(false);
      }
    },
  );
});

describeStack("2. self-service API keys (ADR-005 §2.9)", () => {
  itOutbox(
    "POST /v1/api-keys {kind: agent, agent_name: sample-agent} with the session → 201, key " +
      "shown once; GET /v1/api-keys never returns a secret or hash",
    async () => {
      for (const t of tenants) {
        const me = need(signedIn[t], `the session of ${t}`);
        const created = await stack().request("/v1/api-keys", {
          session: me,
          body: { kind: "agent", agent_name: "sample-agent" },
        });
        expect(created.status).toBe(201);
        const key = json(created) as { id: string; key: string; prefix: string };
        expect(key.key.startsWith(key.prefix)).toBe(true);
        agentKey[t] = { id: key.id, key: key.key };
        // Booleans, so a failure never prints the key.
        const listed = await stack().request("/v1/api-keys", { session: me });
        expect(listed.status).toBe(200);
        expect(listed.text.includes(key.key.slice(key.prefix.length))).toBe(false);
        expect(/"(key|secret_hash|hash)"\s*:/.test(listed.text)).toBe(false);
      }
      // Each tenant lists its own key and never the other's.
      for (const [t, other] of [
        ["A", "B"],
        ["B", "A"],
      ] as const) {
        const listed = await stack().request("/v1/api-keys", {
          session: need(signedIn[t], `the session of ${t}`),
        });
        const ids = (json(listed) as { data: { id: string }[] }).data.map((k) => k.id);
        expect(ids).toContain(need(agentKey[t], `the key of ${t}`).id);
        expect(ids).not.toContain(need(agentKey[other], `the key of ${other}`).id);
      }
    },
  );
  itOutbox("the agent key on /v1/api-keys → 403 session_required (ADR-005 §2.12)", async () => {
    const reply = await stack().request("/v1/api-keys", {
      bearer: need(agentKey.A, "the key of A").key,
    });
    expect(reply.status).toBe(403);
    expect((json(reply) as { code: string }).code).toBe("session_required");
  });
});

// Steps 3 to 8 follow one delegated `http.request` action of A through the whole flow, with B's
// key, session and own action probing it at each step. They need the agent keys and sessions of
// steps 1 and 2, so they run (and are skipped) with them.
const itFlow = itOutbox;
/** A's action of the journey, and B's own action (the target of a token presented across). */
const flow: {
  id?: string;
  hash?: string;
  token?: string;
  reply?: string;
  b?: string;
  policyVersion?: number | undefined;
} = {};
/** An `.example` host never resolves (RFC 2606): the verifier cannot read it. */
const UNREADABLE = `https://e2e-${run}.unreadable.example/receipt`;
const ESTIMATE = "250000";
const REPORTED = "120000";

/** The sample action: what an agent would send for one HTTP call it makes itself. */
const sample = (summary: string, verifyUrl = UNREADABLE) => ({
  type: "http.request",
  payload: {
    method: "POST",
    url: "https://api.example.com/v1/notes",
    summary,
    verification: { check: "http_check", url: verifyUrl, expect: { status: 200 } },
  },
  estimate: { amount_micros: ESTIMATE, currency: "USD" },
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
});

/**
 * The answer to an id nobody owns, on the same route: a "not yours" must be this, byte for byte
 * once the path in `instance` is the same (rule 2).
 */
async function sameAsUnknown(
  path: (id: string) => string,
  id: string,
  options: Parameters<Stack["request"]>[1],
): Promise<void> {
  const foreign = await stack().request(path(id), options);
  const unknown = await stack().request(path(NO_SUCH_ACTION), options);
  expect(foreign.status).toBe(404);
  expect(unknown.status).toBe(404);
  expect(foreign.text).toBe(unknown.text.replaceAll(NO_SUCH_ACTION, id));
}

async function action(id: string, bearer: string): Promise<ActionState> {
  const reply = await stack().request(`/v1/actions/${id}`, { bearer });
  expect(reply.status).toBe(200);
  return json(reply) as ActionState;
}
interface ActionState {
  status: { authorization: string; execution: string; verification: string };
  evidence_level: string | null;
  execution_mode: string;
  snapshot_hash: string;
}

describeStack("3. sample workflow: propose a delegated action (ADR-007 §2.2 step 1)", () => {
  itFlow(
    "A's agent proposes the sample http.request action (ADR-006) → 201, execution_mode " +
      "delegated, authorization PENDING under the default REQUIRE_APPROVAL policy (ADR-008 " +
      "§2.1), budget hold RESERVED (ADR-004a §2)",
    async () => {
      const key = need(agentKey.A, "the key of A").key;
      const before = json(await stack().request("/v1/budget", { bearer: key })) as {
        held_micros: string;
      };
      const reply = await stack().request("/v1/actions", {
        bearer: key,
        idempotencyKey: `e2e-${run}-propose-a`,
        body: sample("Create the e2e note"),
      });
      expect(reply.status).toBe(201);
      const body = json(reply) as {
        action_id: string;
        execution_mode: string;
        snapshot_hash: string;
        policy: { version: number | null; decision: string };
      };
      expect(body.execution_mode).toBe("delegated");
      expect(body.snapshot_hash).toMatch(/^[0-9a-f]{64}$/);
      // The sample workspace's policy asks a person for an http.request (ADR-008 §2.1).
      expect(body.policy.decision).toBe("REQUIRE_APPROVAL");
      expect(Number.isInteger(body.policy.version)).toBe(true);
      flow.policyVersion = body.policy.version ?? undefined;
      flow.id = body.action_id;
      flow.hash = body.snapshot_hash;
      const state = await action(body.action_id, key);
      expect(state.status).toEqual({
        authorization: "PENDING",
        execution: "NOT_STARTED",
        verification: "NOT_CHECKED",
      });
      expect(state.evidence_level).toBeNull();
      // The hold is the estimate, reserved by the proposal itself. Exact, not `>=`: A's org was
      // signed up by this run (step 1) and only this run's key proposes in it.
      const after = json(await stack().request("/v1/budget", { bearer: key })) as {
        held_micros: string;
      };
      expect(BigInt(after.held_micros) - BigInt(before.held_micros)).toBe(BigInt(ESTIMATE));
      // B's own action: only the target of a token presented across tenants in step 6.
      const b = await stack().request("/v1/actions", {
        bearer: need(agentKey.B, "the key of B").key,
        idempotencyKey: `e2e-${run}-propose-b`,
        body: sample("B's own note"),
      });
      expect(b.status).toBe(201);
      flow.b = (json(b) as { action_id: string }).action_id;
    },
  );

  itFlow(
    "a customer key proposing execution_mode managed → refused (ADR-007 §2.1, test 13)",
    async () => {
      const reply = await stack().request("/v1/actions", {
        bearer: need(agentKey.A, "the key of A").key,
        idempotencyKey: `e2e-${run}-managed`,
        body: { ...sample("Managed is not for customers"), execution_mode: "managed" },
      });
      expect(reply.status).toBe(403);
      expect((json(reply) as { code: string }).code).toBe("execution_mode_not_allowed");
    },
  );

  itFlow(
    "B's agent key on A's action (status, receipt) → the generic 404, byte for byte equal to " +
      "an unknown id (rule 2)",
    async () => {
      const id = need(flow.id, "A's action");
      const bearer = need(agentKey.B, "the key of B").key;
      await sameAsUnknown((x) => `/v1/actions/${x}`, id, { bearer });
      await sameAsUnknown((x) => `/v1/actions/${x}/receipt`, id, { bearer });
    },
  );

  itFlow(
    "and the mirror: A's agent key on B's action → the same generic 404 (rule 2)",
    async () => {
      const id = need(flow.b, "B's action");
      const bearer = need(agentKey.A, "the key of A").key;
      await sameAsUnknown((x) => `/v1/actions/${x}`, id, { bearer });
      await sameAsUnknown((x) => `/v1/actions/${x}/receipt`, id, { bearer });
    },
  );
});

describeStack("4. approval bound to the snapshot (ADR-007 §2.2 step 2, rule 4)", () => {
  itFlow(
    "a token request before approval → refused; no token row (ADR-007 §2.3 item 2)",
    async () => {
      const id = need(flow.id, "A's action");
      const key = need(agentKey.A, "the key of A").key;
      const reply = await stack().request(`/v1/actions/${id}/execution-token`, {
        bearer: key,
        idempotencyKey: `e2e-${run}-token-early`,
        body: {},
      });
      expect(reply.status).toBe(409);
      expect((json(reply) as { code: string }).code).toBe("action_not_executable");
      // Nothing started: no token was issued and the action still waits for a person.
      expect((await action(id, key)).status).toMatchObject({
        authorization: "PENDING",
        execution: "NOT_STARTED",
      });
    },
  );

  itFlow("A's user approves with a wrong snapshot_hash → 409 snapshot_mismatch", async () => {
    const id = need(flow.id, "A's action");
    const hash = need(flow.hash, "A's snapshot hash");
    const wrong = `${hash[0] === "0" ? "1" : "0"}${hash.slice(1)}`;
    const reply = await stack().request(`/v1/approvals/${id}/decision`, {
      session: need(signedIn.A, "the session of A"),
      body: { decision: "approve", snapshot_hash: wrong },
    });
    expect(reply.status).toBe(409);
    expect((json(reply) as { code: string }).code).toBe("snapshot_mismatch");
    const key = need(agentKey.A, "the key of A").key;
    expect((await action(id, key)).status.authorization).toBe("PENDING");
  });

  itFlow("A's user approves with the displayed snapshot_hash → AUTHORIZED", async () => {
    const id = need(flow.id, "A's action");
    const hash = need(flow.hash, "A's snapshot hash");
    const reply = await stack().request(`/v1/approvals/${id}/decision`, {
      session: need(signedIn.A, "the session of A"),
      body: { decision: "approve", snapshot_hash: hash },
    });
    expect(reply.status).toBe(201);
    expect(json(reply)).toMatchObject({ action_id: id, decision: "approve", snapshot_hash: hash });
    const key = need(agentKey.A, "the key of A").key;
    expect((await action(id, key)).status).toMatchObject({
      authorization: "AUTHORIZED",
      // Approving queues nothing (api-spec §4.1): the agent asks for its token.
      execution: "NOT_STARTED",
    });
  });

  itFlow("B's user deciding A's action → the generic 404 (rule 2)", async () => {
    const id = need(flow.id, "A's action");
    const b = need(signedIn.B, "the session of B");
    const decide = async (x: string) =>
      stack().request(`/v1/approvals/${x}/decision`, {
        session: b,
        body: { decision: "reject", snapshot_hash: need(flow.hash, "A's snapshot hash") },
      });
    const foreign = await decide(id);
    const unknown = await decide(NO_SUCH_ACTION);
    expect(foreign.status).toBe(404);
    expect(foreign.text).toBe(unknown.text.replaceAll(NO_SUCH_ACTION, id));
    const key = need(agentKey.A, "the key of A").key;
    expect((await action(id, key)).status.authorization).toBe("AUTHORIZED");
    // B's attempt recorded nothing: the one decision on the receipt is still A's approval.
    const me = json(
      await stack().request("/v1/session", { session: need(signedIn.A, "the session of A") }),
    ) as { user: { id: string } };
    const reply = await stack().request(`/v1/actions/${id}/receipt`, { bearer: key });
    expect(reply.status).toBe(200);
    const receipt = json(reply) as { authorization: { approval: unknown } };
    expect(receipt.authorization.approval).toMatchObject({
      decision: "approve",
      approver: { user_id: me.user.id },
    });
  });
});

describeStack("5. execution token (ADR-007 §2.3)", () => {
  const ask = (id: string, key: string, idem: string) =>
    stack().request(`/v1/actions/${id}/execution-token`, {
      bearer: key,
      idempotencyKey: idem,
      body: {},
    });

  itFlow(
    "POST /v1/actions/{id}/execution-token with Idempotency-Key → token lrx1.…; execution " +
      "DISPATCHING, cost PENDING",
    async () => {
      const id = need(flow.id, "A's action");
      const key = need(agentKey.A, "the key of A").key;
      const reply = await ask(id, key, `e2e-${run}-token`);
      expect(reply.status).toBe(201);
      const body = json(reply) as { action_id: string; execution_token: string };
      expect(body.action_id).toBe(id);
      // A boolean, so a failure never prints the token.
      expect(body.execution_token.startsWith("lrx1.")).toBe(true);
      flow.token = body.execution_token;
      expect((await action(id, key)).status.execution).toBe("DISPATCHING");
      const receipt = json(await stack().request(`/v1/actions/${id}/receipt`, { bearer: key })) as {
        cost: { total: { state: string } };
      };
      // Pending is never shown as 0 (rule 7).
      expect(receipt.cost.total.state).toBe("pending");
    },
  );

  itFlow("the same request replayed → the same token string; another key → 409", async () => {
    const id = need(flow.id, "A's action");
    const key = need(agentKey.A, "the key of A").key;
    const replay = await ask(id, key, `e2e-${run}-token`);
    expect(replay.status).toBe(200);
    expect((json(replay) as { execution_token: string }).execution_token === flow.token).toBe(true);
    const other = await ask(id, key, `e2e-${run}-token-2`);
    expect(other.status).toBe(409);
    expect((json(other) as { code: string }).code).toBe("token_already_issued");
  });

  itFlow("B's agent asking A's action for a token → the generic 404 (rule 2)", async () => {
    const id = need(flow.id, "A's action");
    const b = need(agentKey.B, "the key of B").key;
    const foreign = await ask(id, b, `e2e-${run}-token-b`);
    const unknown = await ask(NO_SUCH_ACTION, b, `e2e-${run}-token-none`);
    expect(foreign.status).toBe(404);
    expect(foreign.text).toBe(unknown.text.replaceAll(NO_SUCH_ACTION, id));
  });
});

describeStack("6. result report (ADR-007 §2.5, §2.6)", () => {
  const report = (id: string, key: string, idem: string, token: string) =>
    stack().request(`/v1/actions/${id}/result`, {
      bearer: key,
      idempotencyKey: idem,
      body: {
        execution_token: token,
        outcome: "succeeded",
        external_action_id: `note-${run}`,
        cost: {
          state: "reported",
          items: [
            {
              provider_id: "example-api",
              provider_request_id: `req-${run}`,
              amount_micros: REPORTED,
            },
          ],
        },
      },
    });

  itFlow(
    "POST /v1/actions/{id}/result outcome succeeded with the token and a reported cost → " +
      "SUCCEEDED, evidence_level self_reported",
    async () => {
      const id = need(flow.id, "A's action");
      const key = need(agentKey.A, "the key of A").key;
      const reply = await report(id, key, `e2e-${run}-result`, need(flow.token, "A's token"));
      expect(reply.status).toBe(201);
      flow.reply = reply.text;
      expect(json(reply)).toMatchObject({
        action_id: id,
        execution_status: "SUCCEEDED",
        evidence_level: "self_reported",
        late: false,
        cost: {
          state: "reported",
          items: [
            {
              provider_id: "example-api",
              provider_request_id: `req-${run}`,
              amount_micros: REPORTED,
              status: "recorded",
            },
          ],
        },
      });
    },
  );

  itFlow(
    "the same report replayed → the stored answer; another key → 409 result_already_reported",
    async () => {
      const id = need(flow.id, "A's action");
      const key = need(agentKey.A, "the key of A").key;
      const token = need(flow.token, "A's token");
      const replay = await report(id, key, `e2e-${run}-result`, token);
      expect(replay.status).toBe(200);
      expect(replay.text).toBe(need(flow.reply, "the first report's answer"));
      const other = await report(id, key, `e2e-${run}-result-2`, token);
      expect(other.status).toBe(409);
      expect((json(other) as { code: string }).code).toBe("result_already_reported");
    },
  );

  itFlow(
    "A's token presented on B's action, or by B's key → the generic 404 (ADR-007 §2.3)",
    async () => {
      const id = need(flow.id, "A's action");
      const bId = need(flow.b, "B's action");
      const token = need(flow.token, "A's token");
      const b = need(agentKey.B, "the key of B").key;
      const unknown = await report(NO_SUCH_ACTION, b, `e2e-${run}-result-none`, token);
      expect(unknown.status).toBe(404);
      // B's key on A's action with A's token.
      const byB = await report(id, b, `e2e-${run}-result-b`, token);
      expect(byB.status).toBe(404);
      expect(byB.text).toBe(unknown.text.replaceAll(NO_SUCH_ACTION, id));
      // A's token on B's own action, by B's key: B's action has no token of its own yet.
      const onB = await report(bId, b, `e2e-${run}-result-on-b`, token);
      expect(onB.status).toBe(404);
      expect(onB.text).toBe(unknown.text.replaceAll(NO_SUCH_ACTION, bId));
      // Nothing moved: A's action keeps its one report, B's action never started.
      expect((await action(bId, b)).status.execution).toBe("NOT_STARTED");
    },
  );
});

/** Waits for the worker's verifier to leave `NOT_CHECKED` (it reads once, after the report). */
async function verified(id: string, key: string): Promise<ActionState> {
  const until = Date.now() + 30_000;
  for (;;) {
    const state = await action(id, key);
    if (state.status.verification !== "NOT_CHECKED") return state;
    if (Date.now() > until) {
      throw new Error(
        `action ${id}: verification still NOT_CHECKED after 30 s; is the worker running?`,
      );
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

// A VERIFIED step needs a public https page the worker can read and that holds the text below:
// E2E_VERIFY_URL names it (staging); without it that step is skipped with a warning.
const verifyUrl = process.env.E2E_VERIFY_URL ?? "";
const verifyText = process.env.E2E_VERIFY_TEXT ?? "";
if (target !== null && verifyUrl === "")
  console.warn("e2e: E2E_VERIFY_URL is not set; the VERIFIED step of the journey is SKIPPED");
const itVerify = it.skipIf(target === null || outboxSecret === "" || verifyUrl === "");

async function checkResults(id: string, key: string): Promise<unknown[]> {
  const reply = await stack().request(`/v1/actions/${id}/receipt`, { bearer: key });
  expect(reply.status).toBe(200);
  return (json(reply) as { verification: { results: unknown[] } }).verification.results;
}

describeStack("7. independent verification (LEV-013, ADR-006 §2.6, rule 6)", () => {
  itVerify(
    "the generic HTTP check reads the target independently → VERIFIED with stored evidence, " +
      "evidence_level verified",
    async () => {
      const key = need(agentKey.A, "the key of A").key;
      const proposal = sample("A page the verifier can read", verifyUrl);
      const body = {
        ...proposal,
        payload: {
          ...proposal.payload,
          verification: {
            check: "http_check",
            url: verifyUrl,
            expect: { status: 200, ...(verifyText === "" ? {} : { body_contains: verifyText }) },
          },
        },
      };
      const created = await stack().request("/v1/actions", {
        bearer: key,
        idempotencyKey: `e2e-${run}-verify`,
        body,
      });
      expect(created.status).toBe(201);
      const { action_id: id, snapshot_hash: hash } = json(created) as {
        action_id: string;
        snapshot_hash: string;
      };
      const decided = await stack().request(`/v1/approvals/${id}/decision`, {
        session: need(signedIn.A, "the session of A"),
        body: { decision: "approve", snapshot_hash: hash },
      });
      expect(decided.status).toBe(201);
      const token = await stack().request(`/v1/actions/${id}/execution-token`, {
        bearer: key,
        idempotencyKey: `e2e-${run}-verify-token`,
        body: {},
      });
      expect(token.status).toBe(201);
      const reported = await stack().request(`/v1/actions/${id}/result`, {
        bearer: key,
        idempotencyKey: `e2e-${run}-verify-result`,
        body: {
          execution_token: (json(token) as { execution_token: string }).execution_token,
          outcome: "succeeded",
          cost: { state: "reported", items: [] },
        },
      });
      expect(reported.status).toBe(201);
      const state = await verified(id, key);
      expect(state.status.verification).toBe("VERIFIED");
      expect(state.evidence_level).toBe("verified");
      // The evidence is of the read the approved snapshot declared, not of another page
      // (api-spec §3.2, docs/lev-013/spec.md §5).
      const results = await checkResults(id, key);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        check: "http_check",
        result: "pass",
        evidence: {
          url: verifyUrl,
          error: null,
          expected: { status: 200, body_contains: verifyText !== "" },
          checks: { status: true, body_contains: verifyText === "" ? null : true },
        },
      });
    },
  );

  itFlow(
    "a target the verifier cannot read → verification UNKNOWN, evidence_level stays " +
      "self_reported (never shown as verified)",
    async () => {
      const id = need(flow.id, "A's action");
      const key = need(agentKey.A, "the key of A").key;
      const state = await verified(id, key);
      expect(state.status).toEqual({
        authorization: "AUTHORIZED",
        execution: "SUCCEEDED",
        verification: "UNKNOWN",
      });
      expect(state.evidence_level).toBe("self_reported");
      // UNKNOWN is a stored read that could not decide, not a missing result (rule 6).
      const results = await checkResults(id, key);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        check: "http_check",
        result: "unknown",
        evidence: { url: UNREADABLE, checks: { status: null } },
      });
      expect(typeof (results[0] as { evidence: { error: unknown } }).evidence.error).toBe("string");
    },
  );
});

describeStack("8. receipt (ADR-007 §2.1, §2.2 step 7, ADR-004b)", () => {
  itFlow(
    "GET /v1/actions/{id}/receipt → execution_mode delegated, evidence_level, policy version, " +
      "approver, cost metered from the report in micro-unit strings; never a pending cost as 0",
    async () => {
      const id = need(flow.id, "A's action");
      const key = need(agentKey.A, "the key of A").key;
      const me = json(
        await stack().request("/v1/session", { session: need(signedIn.A, "the session of A") }),
      ) as { user: { id: string } };
      const reply = await stack().request(`/v1/actions/${id}/receipt`, { bearer: key });
      expect(reply.status).toBe(200);
      const receipt = json(reply) as Record<string, unknown> & {
        cost: { total: Record<string, unknown>; lines: unknown[] };
      };
      expect(receipt).toMatchObject({
        schema: "levyrail.receipt.v1",
        receipt_id: `rcpt_${id}`,
        execution_mode: "delegated",
        evidence_level: "self_reported",
        policy: {
          version: need(flow.policyVersion, "the policy version of the proposal"),
          decision: "REQUIRE_APPROVAL",
        },
        authorization: {
          approval: {
            decision: "approve",
            snapshot_hash: need(flow.hash, "A's snapshot hash"),
            approver: { user_id: me.user.id },
          },
        },
      });
      // The metered cost is the reported amount, a micro-unit string (rules 1 and 7).
      expect(receipt.cost.total).toMatchObject({ state: "known", amount_micros: REPORTED });
      // Estimated and metered stay two values on the line (rule 7): the report does not overwrite
      // the estimate, and the settled hold is not shown as a reserved 0.
      expect(receipt.cost.lines).toHaveLength(1);
      expect(receipt.cost.lines[0]).toMatchObject({
        kind: "action",
        cost_status: "METERED",
        estimated: { state: "known", amount_micros: ESTIMATE },
        metered: { state: "known", amount_micros: REPORTED },
        reserved: { state: "not_applicable" },
      });
      // Not reconciled yet: pending, or not applicable without a billing source; never a known 0.
      expect(["pending", "not_applicable"]).toContain(
        (receipt.cost.lines[0] as { reconciled: { state: string } }).reconciled.state,
      );
    },
  );

  itFlow("B's key on A's receipt → the generic 404, byte for byte (rule 2)", async () => {
    const id = need(flow.id, "A's action");
    const bearer = need(agentKey.B, "the key of B").key;
    await sameAsUnknown((x) => `/v1/actions/${x}/receipt`, id, { bearer });
  });
});
