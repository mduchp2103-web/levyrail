// REAL POSTGRES, LEV-003d end to end (LEV-003 milestone on the fake): the real API
// (`app.request`), the worker loop with the WordPress adapter (#77) and the credential resolver
// (#106), the verifier (#110), and wordpress-fake behind an HTTPS front. Two tenants, each with
// its own site, credential and approver.
import { startWordPressFake } from "@levyrail/wordpress-fake";
import { type Db, actionAgents, cmsDrafts, cmsSites, createApiKey, users } from "@levyrail/db";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../../api/src/index.js";
import { GENERIC_NOT_FOUND } from "../../api/src/routes/actions.js";
import { envCredentialResolver, runLoop, siteCms, wordPressFactory } from "../src/index.js";
import { first } from "../../../packages/db/test/pglite.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { deps as quoteDeps } from "../../../packages/quote-service/test/harness.js";
import { startHttpsFront } from "./e2e-front.js";

const PEPPER = "e".repeat(40);
const POSTS = [100, 101, 102, 103];

interface Tenant {
  readonly name: "A" | "B";
  readonly fakeSite: "a" | "b";
  readonly agentKey: string;
  readonly humanKey: string;
  readonly user: string;
}

describePg("LEV-003 end to end (API → approval → worker → WordPress → verifier)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let fake: Awaited<ReturnType<typeof startWordPressFake>>;
  let front: Awaited<ReturnType<typeof startHttpsFront>>;
  let api: ReturnType<typeof createApp>;
  let cms: ReturnType<typeof siteCms>;
  const ten = {} as Record<"A" | "B", Tenant>;
  const sites = {} as Record<"A" | "B", string>;
  let n = 0;

  beforeAll(async () => {
    // The adapter reads its development allowance from the process environment.
    vi.stubEnv("LEVYRAIL_ENV", "development");
    vi.stubEnv("LEVYRAIL_DEV_PRIVATE_HOSTS", "localhost");
    pgx = await freshPostgres();
    app = pgx.app;
    fake = await startWordPressFake({
      sites: [
        {
          id: "a",
          username: "editor-a",
          applicationPassword: "pw a",
          posts: POSTS.map((id) => ({ id })),
        },
        {
          id: "b",
          username: "editor-b",
          applicationPassword: "pw b",
          posts: POSTS.map((id) => ({ id })),
        },
      ],
    });
    front = await startHttpsFront(fake.siteUrl("a").replace(/\/a$/, ""));
    // Credentials only through credential_ref, resolved on the server (CLAUDE.md rule 16).
    cms = siteCms(
      envCredentialResolver({
        LEVYRAIL_CRED_WP_E2E_A: "editor-a:pw a",
        LEVYRAIL_CRED_WP_E2E_B: "editor-b:pw b",
      }),
      wordPressFactory(front.ca),
    );
    for (const [name, fakeSite] of [
      ["A", "a"],
      ["B", "b"],
    ] as const) {
      const org = await createOrg(pgx.admin, `E2E ${name}`);
      const agent = first(
        await pgx.admin.insert(actionAgents).values({ orgId: org, name: "writer" }).returning(),
      ).id;
      const user = first(
        await pgx.admin
          .insert(users)
          .values({ orgId: org, displayName: `Approver ${name}` })
          .returning(),
      ).id;
      const site = first(
        await pgx.admin
          .insert(cmsSites)
          .values({
            orgId: org,
            kind: "wordpress",
            baseUrl: `${front.origin}/${fakeSite}`,
            credentialRef: `WP_E2E_${name}`,
          })
          .returning(),
      ).id;
      for (const id of POSTS)
        await pgx.admin.insert(cmsDrafts).values({ orgId: org, siteId: site, postId: String(id) });
      const agentKey = (
        await createApiKey(pgx.admin, org, ["workflows:write", "actions:write", "actions:read"], {
          pepper: PEPPER,
          agentId: agent,
        })
      ).key;
      const humanKey = (
        await createApiKey(pgx.admin, org, ["approvals:decide", "actions:read", "receipts:read"], {
          pepper: PEPPER,
          userId: user,
        })
      ).key;
      ten[name] = { name, fakeSite, agentKey, humanKey, user };
      sites[name] = site;
    }
    api = createApp({
      db: app,
      quote: await quoteDeps(app),
      apiKey: { pepper: PEPPER },
      webhookSecrets: { secretsFor: () => Promise.resolve([]) },
      logger: { error: () => undefined },
      cmsReader: cms,
    });
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await front.close();
    await fake.close();
    await pgx.close();
  });

  const call = async (method: string, path: string, key: string, body?: unknown) => {
    const r = await api.request(path, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        ...(method === "POST" ? { "Idempotency-Key": `"e2e-${String(n++)}"` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };

  /** The agent proposes through the API; returns the action id, its post id and snapshot hash. */
  async function propose(t: Tenant) {
    const w = await call("POST", "/v1/workflows", t.agentKey, { site_id: sites[t.name] });
    expect(w.status).toBe(201);
    const p = await call("POST", "/v1/actions", t.agentKey, {
      workflow_id: w.body.workflow_id,
      title: `Post ${t.name} ${String(n)}`,
      content: `Body ${t.name} ${String(n)}`,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(p.status).toBe(201);
    return {
      id: p.body.action_id as string,
      postId: Number(p.body.post_id),
      hash: p.body.snapshot_hash as string,
    };
  }
  const approve = async (t: Tenant, a: { id: string; hash: string }) => {
    const d = await call("POST", `/v1/approvals/${a.id}/decision`, t.humanKey, {
      decision: "approve",
      snapshot_hash: a.hash,
    });
    expect(d.status).toBe(201);
  };
  const receipt = async (t: Tenant, id: string) =>
    (await call("GET", `/v1/actions/${id}/receipt`, t.humanKey)).body as {
      authorization: { status: string; approval: { approver: unknown } | null };
      execution: { status: string; attempts: { outcome: string | null }[] };
      events: { axis: string; from: string; to: string; source: string }[];
      verification: {
        status: string;
        results: { check: string; result: string; evidence: Record<string, unknown> }[];
      };
    };

  /** Runs the worker loop (dispatch, reconcile, verify) until `done` holds. */
  async function work(done: () => Promise<boolean>) {
    const stop = new AbortController();
    const deadline = Date.now() + 30_000;
    await runLoop(
      {
        db: app,
        reader: cms,
        writer: cms,
        now: () => new Date(),
        publicCheck: {
          devPrivateHosts: new Set(["localhost"]),
          ca: front.ca,
          env: { LEVYRAIL_ENV: "development" },
        },
      },
      { leaseSeconds: 60, pollMs: 20, batch: 10 },
      stop.signal,
      async (ms, signal) => {
        if ((await done()) || Date.now() > deadline) stop.abort();
        if (!signal.aborted) await new Promise((r) => setTimeout(r, ms));
      },
    );
  }
  const statusOf = async (t: Tenant, id: string) => {
    const r = await receipt(t, id);
    return `${r.execution.status}/${r.verification.status}`;
  };

  it("happy path on two tenants: SUCCEEDED and VERIFIED with stored evidence and the right approver", async () => {
    const run: { t: Tenant; a: Awaited<ReturnType<typeof propose>>; writes: number }[] = [];
    for (const t of [ten.A, ten.B]) {
      const a = await propose(t);
      await approve(t, a);
      run.push({ t, a, writes: fake.writeCount(t.fakeSite) });
    }
    await work(async () =>
      (await Promise.all(run.map(({ t, a }) => statusOf(t, a.id)))).every(
        (s) => s === "SUCCEEDED/VERIFIED",
      ),
    );
    for (const { t, a, writes } of run) {
      const r = await receipt(t, a.id);
      expect(r.authorization.status).toBe("AUTHORIZED");
      expect(r.authorization.approval?.approver).toEqual({
        user_id: t.user,
        display_name: `Approver ${t.name}`,
      });
      expect([r.execution.status, r.execution.attempts.map((x) => x.outcome)]).toEqual([
        "SUCCEEDED",
        ["succeeded"],
      ]);
      expect(r.verification.status).toBe("VERIFIED");
      expect(r.verification.results.map((x) => `${x.check}:${x.result}`)).toEqual([
        "public_url:pass",
        "rest_readback:pass",
      ]);
      const pub = r.verification.results.find((x) => x.check === "public_url");
      expect(pub?.evidence.final_url).toBe(
        `${front.origin}/${t.fakeSite}/published/${String(a.postId)}/`,
      );
      expect(pub?.evidence.markers).toEqual({ postid_class: true, title: true });
      expect(fake.writeCount(t.fakeSite)).toBe(writes + 1);
      // The other tenant cannot read this action.
      const other = t === ten.A ? ten.B : ten.A;
      const denied = await call("GET", `/v1/actions/${a.id}/receipt`, other.humanKey);
      expect([denied.status, denied.body]).toEqual([404, GENERIC_NOT_FOUND]);
    }
  }, 60_000);

  it("draft edited after approval → INVALIDATED, nothing written", async () => {
    const t = ten.B;
    const a = await propose(t);
    await approve(t, a);
    fake.editPostInSameSecond(t.fakeSite, a.postId, "edited by someone else");
    const writes = fake.writeCount(t.fakeSite);
    const otherWrites = fake.writeCount("a");
    await work(async () => (await receipt(t, a.id)).authorization.status === "INVALIDATED");
    const r = await receipt(t, a.id);
    expect([r.authorization.status, r.execution.status, r.execution.attempts]).toEqual([
      "INVALIDATED",
      "NOT_STARTED",
      [],
    ]);
    expect(fake.writeCount(t.fakeSite) - writes).toBe(0);
    expect(fake.writeCount("a")).toBe(otherWrites); // the other tenant's site saw nothing
  }, 60_000);

  it("timeout after the write → UNKNOWN → reconcile → SUCCEEDED → VERIFIED; one write", async () => {
    const t = ten.A;
    const a = await propose(t);
    await approve(t, a);
    const writes = fake.writeCount(t.fakeSite);
    const otherWrites = fake.writeCount("b");
    fake.dropNextWriteResponse(t.fakeSite); // the write is applied, the response never comes
    await work(async () => (await statusOf(t, a.id)) === "SUCCEEDED/VERIFIED");
    const r = await receipt(t, a.id);
    expect([r.execution.status, r.verification.status]).toEqual(["SUCCEEDED", "VERIFIED"]);
    expect(r.execution.attempts.map((x) => x.outcome)).toEqual(["unknown"]);
    // The path went through UNKNOWN and left it only by a read-only reconcile.
    expect(
      r.events.filter((e) => e.axis === "execution").map((e) => `${e.from}>${e.to}:${e.source}`),
    ).toEqual([
      "NOT_STARTED>QUEUED:approval",
      "QUEUED>DISPATCHING:dispatch",
      "DISPATCHING>UNKNOWN:dispatch",
      "UNKNOWN>SUCCEEDED:reconcile",
    ]);
    expect(fake.writeCount(t.fakeSite) - writes).toBe(1);
    expect(fake.writeCount("b")).toBe(otherWrites);
  }, 60_000);

  it("public page without the postid marker → SUCCEEDED, verification UNKNOWN", async () => {
    const t = ten.B;
    const a = await propose(t);
    await approve(t, a);
    const writes = fake.writeCount(t.fakeSite);
    const otherWrites = fake.writeCount("a");
    fake.setPublicMode(t.fakeSite, "missing-marker");
    try {
      await work(async () => (await statusOf(t, a.id)) === "SUCCEEDED/UNKNOWN");
    } finally {
      fake.setPublicMode(t.fakeSite, "normal");
    }
    const r = await receipt(t, a.id);
    expect([r.execution.status, r.verification.status]).toEqual(["SUCCEEDED", "UNKNOWN"]);
    expect(r.verification.results.map((x) => `${x.check}:${x.result}`)).toEqual([
      "public_url:unknown",
      "rest_readback:pass",
    ]);
    expect(fake.writeCount(t.fakeSite) - writes).toBe(1); // published once; verifying wrote nothing
    expect(fake.writeCount("a")).toBe(otherWrites);
  }, 60_000);
});
