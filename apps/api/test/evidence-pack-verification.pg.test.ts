// REAL POSTGRES, ADR-034 §4.1 (docs/api-spec-v1.md §6.6i): `GET /v1/verifications/{id}/evidence-pack`.
// Two tenants (A, B), each with its own verification. The audience of the list follows the caller (a
// session of approver or above reads `private`; a viewer session and every API key read
// `private_withheld`); the other tenant's id, an unknown id and a sandbox key's read of a real
// verification and another agent's are the same 404; a list that is not signed yet is served unsigned and asks the worker
// for a signature, only in the caller's own org; with no issuer the lookup still comes first.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { SESSION_COOKIE, newSessionSecret, sealSession } from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { clearPackJobs, decidedVerification } from "./verification-decided.js";

const SECRET = "s".repeat(40);
const ISS = "https://api.pack-verification.example";
const KID = "lr-202612-02d449a3";

const unzip = (bytes: Buffer): { names: string[]; manifest: { audience: string } } => {
  const dir = mkdtempSync(join(tmpdir(), "pack-verification-"));
  const at = join(dir, "p.zip");
  writeFileSync(at, bytes);
  const names = execFileSync("unzip", ["-Z1", at]).toString().split("\n").filter(Boolean);
  const manifest = JSON.parse(
    execFileSync("unzip", ["-p", at, "manifest.json"]).toString("utf8"),
  ) as { audience: string };
  rmSync(dir, { recursive: true, force: true });
  return { names, manifest };
};

describePg("the evidence pack route of a verification (ADR-034 §4.1, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let w: ReturnType<typeof verificationWorld>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      KID,
      Buffer.alloc(32, 0x11),
      ISS,
    ]);
    w = verificationWorld(pgx, "Ev");
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      receiptIssuer: ISS,
      verifyHashKey: new Uint8Array(32).fill(7),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A person of `org` with `role`, holding a live session. */
  const session = async (org: string, role: string): Promise<{ Cookie: string }> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${org}::uuid, ${role}, ${personId}::uuid, ${role})`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return { Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}` };
  };
  const get = (path: string, headers: Record<string, string> = {}, a = app) =>
    a.request(path, { headers });
  const zipOf = async (res: Response) => {
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="levyrail-evidence-[\w-]+\.zip"$/,
    );
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    return unzip(Buffer.from(await res.arrayBuffer()));
  };
  const jobsOf = async (org: string) =>
    Number(
      (
        await queryRows<{ n: string }>(
          pgx.admin,
          sql`select count(*)::text as n from evidence_pack_sign_jobs where org_id = ${org}::uuid`,
        )
      )[0]?.n,
    );
  const agentKey = async (t: Org, sandbox = false) =>
    (
      await createApiKey(pgx.admin, t.org, ["receipts:read"], {
        pepper: PEPPER,
        agentId: t.agent,
        ...(sandbox ? { sandbox: true } : {}),
      })
    ).key;

  it("the audience follows the caller: a session of approver reads `private`, a viewer session and an agent key `private_withheld`", async () => {
    const [a] = await w.pair();
    const id = await decidedVerification(pgx, w, a);
    const path = `/v1/verifications/${id}/evidence-pack`;
    const full = await zipOf(await get(path, await session(a.org, "approver")));
    expect(full.manifest.audience).toBe("private");
    expect(full.names).not.toContain("manifest.jws");
    const viewer = await zipOf(await get(path, await session(a.org, "viewer")));
    expect(viewer.manifest.audience).toBe("private_withheld");
    const agent = await zipOf(await get(path, { Authorization: `Bearer ${await agentKey(a)}` }));
    expect(agent.manifest.audience).toBe("private_withheld");
  });

  it("an unsigned list asks the worker for a signature, in the verification's own org only", async () => {
    const [a, b]: [Org, Org] = await w.pair();
    const [ida, idb] = [await decidedVerification(pgx, w, a), await decidedVerification(pgx, w, b)];
    await clearPackJobs(pgx, a.org);
    await clearPackJobs(pgx, b.org);
    const approver = await session(a.org, "approver");
    await zipOf(await get(`/v1/verifications/${ida}/evidence-pack`, approver));
    expect(await jobsOf(a.org)).toBeGreaterThan(0);
    expect(await jobsOf(b.org)).toBe(0);
    // B's own download queues in B's org, never in A's.
    await clearPackJobs(pgx, a.org);
    await zipOf(
      await get(`/v1/verifications/${idb}/evidence-pack`, await session(b.org, "approver")),
    );
    expect(await jobsOf(b.org)).toBeGreaterThan(0);
    expect(await jobsOf(a.org)).toBe(0);
  });

  it("the other tenant's id, an unknown id, a sandbox key and another agent of the same org are the same 404; nothing is queued", async () => {
    const [a, b]: [Org, Org] = await w.pair();
    const id = await decidedVerification(pgx, w, a);
    await clearPackJobs(pgx, a.org);
    await clearPackJobs(pgx, b.org);
    const path = `/v1/verifications/${id}/evidence-pack`;
    // A second agent of org A, with its own key: it reads its own verifications only (ADR-032 §3.2).
    const second = randomUUID();
    await pgx.admin.execute(
      sql`insert into action_agents (id, org_id, name) values (${second}::uuid, ${a.org}::uuid, 'second')`,
    );
    const secondKey = (
      await createApiKey(pgx.admin, a.org, ["receipts:read"], { pepper: PEPPER, agentId: second })
    ).key;
    const calls = {
      crossed: await get(path, await session(b.org, "owner")),
      unknown: await get(`/v1/verifications/${randomUUID()}/evidence-pack`, await session(b.org, "owner")), // prettier-ignore
      otherKey: await get(path, { Authorization: `Bearer ${await agentKey(b)}` }),
      sandbox: await get(path, { Authorization: `Bearer ${await agentKey(a, true)}` }),
      otherAgent: await get(path, { Authorization: `Bearer ${secondKey}` }),
    };
    // The same answer but for the path it names as its `instance`.
    const bodies: Record<string, unknown>[] = [];
    for (const r of Object.values(calls)) {
      expect(r.status).toBe(404);
      bodies.push({ ...((await r.json()) as Record<string, unknown>), instance: undefined });
    }
    for (const body of bodies) expect(body).toEqual(bodies[1]);
    expect(await jobsOf(a.org)).toBe(0);
    expect(await jobsOf(b.org)).toBe(0);
    // The agent that owns it still reads it.
    expect((await get(path, { Authorization: `Bearer ${await agentKey(a)}` })).status).toBe(200);
  });

  it("a malformed id, no credential and a key without the scope are refused", async () => {
    const [a] = await w.pair();
    const id = await decidedVerification(pgx, w, a);
    const path = `/v1/verifications/${id}/evidence-pack`;
    expect(
      (await get("/v1/verifications/not-a-uuid/evidence-pack", await session(a.org, "approver")))
        .status,
    ).toBe(404);
    expect((await get(path)).status).toBe(401);
    const weak = (
      await createApiKey(pgx.admin, a.org, ["actions:read"], { pepper: PEPPER, agentId: a.agent })
    ).key;
    expect((await get(path, { Authorization: `Bearer ${weak}` })).status).toBe(403);
  });

  it("without an issuer the route is 503 for the caller's own verification and the generic 404 for any other id, and queues nothing", async () => {
    const [a, b]: [Org, Org] = await w.pair();
    const [id, idb] = [await decidedVerification(pgx, w, a), await decidedVerification(pgx, w, b)];
    await clearPackJobs(pgx, a.org);
    await clearPackJobs(pgx, b.org);
    const noIssuer = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      verifyHashKey: new Uint8Array(32).fill(7),
    });
    const approver = await session(a.org, "approver");
    const own = await get(`/v1/verifications/${id}/evidence-pack`, approver, noIssuer);
    expect(own.status).toBe(503);
    expect(own.headers.get("Retry-After")).toBe("60");
    expect(own.headers.get("Cache-Control")).toBe("no-store");
    const crossed = await get(`/v1/verifications/${idb}/evidence-pack`, approver, noIssuer);
    const unknown = await get(
      `/v1/verifications/${randomUUID()}/evidence-pack`,
      approver,
      noIssuer,
    );
    expect([crossed.status, unknown.status]).toEqual([404, 404]);
    expect(await jobsOf(a.org)).toBe(0);
    expect(await jobsOf(b.org)).toBe(0);
  });
});
