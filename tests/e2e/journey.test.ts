// The customer journey of the beta, end to end over HTTP against a running stack (LEV-018,
// docs/BETA_SCOPE.md §1 and §3): sign-up → API key → sample workflow → propose → approve →
// execution token → result report → verifier → receipt. Delegated mode only (customers).
//
// Runs only when E2E_BASE_URL names a stack (README.md); otherwise the whole journey is skipped
// and `client.test.ts` alone runs. A step whose endpoint does not exist yet is an `it.todo`
// naming the ADR section that defines it; it becomes a real step when that endpoint merges.
// Steps share state and run in order (one file, `fileParallelism: false`).
import { describe, expect, it } from "vitest";
import { json, stackFromEnv } from "./client.js";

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

describeStack("3. sample workflow: propose a delegated action (ADR-007 §2.2 step 1)", () => {
  it.todo(
    "A's agent proposes the sample http.request action (ADR-006) → 201, execution_mode " +
      "delegated, authorization PENDING under the default REQUIRE_APPROVAL policy (ADR-008 " +
      "§2.1), budget hold RESERVED (ADR-004a §2)",
  );
  it.todo("a customer key proposing execution_mode managed → refused (ADR-007 §2.1, test 13)");
  it.todo(
    "B's agent key on A's action (status, receipt) → the generic 404, byte for byte equal to " +
      "an unknown id (rule 2)",
  );
});

describeStack("4. approval bound to the snapshot (ADR-007 §2.2 step 2, rule 4)", () => {
  it.todo("a token request before approval → refused; no token row (ADR-007 §2.3 item 2)");
  it.todo("A's user approves with a wrong snapshot_hash → 409 snapshot_mismatch");
  it.todo("A's user approves with the displayed snapshot_hash → AUTHORIZED");
  it.todo("B's user deciding A's action → the generic 404 (rule 2)");
});

describeStack("5. execution token (ADR-007 §2.3)", () => {
  it.todo(
    "POST /v1/actions/{id}/execution-token with Idempotency-Key → token lrx1.…; execution " +
      "DISPATCHING, cost PENDING",
  );
  it.todo("the same request replayed → the same token string; another key → 409");
  it.todo("B's agent asking A's action for a token → the generic 404 (rule 2)");
});

describeStack("6. result report (ADR-007 §2.5, §2.6)", () => {
  it.todo(
    "POST /v1/actions/{id}/result outcome succeeded with the token and a reported cost → " +
      "SUCCEEDED, evidence_level self_reported",
  );
  it.todo(
    "the same report replayed → the stored answer; another key → 409 result_already_reported",
  );
  it.todo("A's token presented on B's action, or by B's key → the generic 404 (ADR-007 §2.3)");
});

describeStack("7. independent verification (LEV-013, ADR-006 §2.6, rule 6)", () => {
  it.todo(
    "the generic HTTP check reads the target independently → VERIFIED with stored evidence, " +
      "evidence_level verified",
  );
  it.todo(
    "a target the verifier cannot read → verification UNKNOWN, evidence_level stays " +
      "self_reported (never shown as verified)",
  );
});

describeStack("8. receipt (ADR-007 §2.1, §2.2 step 7, ADR-004b)", () => {
  it.todo(
    "GET /v1/actions/{id}/receipt → execution_mode delegated, evidence_level, policy version, " +
      "approver, cost metered from the report in micro-unit strings; never a pending cost as 0",
  );
  it.todo("B's key on A's receipt → the generic 404, byte for byte (rule 2)");
});
