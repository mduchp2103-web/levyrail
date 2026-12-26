// REAL POSTGRES, ADR-034 §4.1 (docs/api-spec-v1.md §6.6i): the evidence pack routes of an action.
//   GET /v1/actions/{id}/evidence-pack      (the verification's route follows its reader)
//   GET /public/receipts/{public_id}/evidence-pack
// Two tenants (A, B), each with its own action or verification. What is pinned: the audience of the
// list by caller (a session of approver or above reads `private`; a viewer session and every API key
// read `private_withheld`; the public route reads `public`), that the other tenant's id and an
// unknown id are the same 404, that a list that is not signed yet is served unsigned and asks the
// worker for a signature (and only for the caller's own receipt), and that the public route has the
// public receipt's one refusal, with no `instance`.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createApiKey, setReceiptPublication, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { delegatedTenant } from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { SESSION_COOKIE, newSessionSecret, sealSession } from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { verifiedAction } from "./verified-action.js";

const SECRET = "s".repeat(40);
const ISS = "https://api.pack-routes.example";
const KID = "lr-202612-02d449a3";

interface Zip {
  names: string[];
  read: (name: string) => Buffer;
}
const unzip = (bytes: Buffer): Zip => {
  const dir = mkdtempSync(join(tmpdir(), "pack-route-"));
  const at = join(dir, "p.zip");
  writeFileSync(at, bytes);
  const names = execFileSync("unzip", ["-Z1", at]).toString().split("\n").filter(Boolean);
  const files = new Map(names.map((n) => [n, execFileSync("unzip", ["-p", at, n])]));
  rmSync(dir, { recursive: true, force: true });
  return { names, read: (n) => files.get(n) ?? Buffer.alloc(0) };
};
const manifestOf = (z: Zip) =>
  JSON.parse(z.read("manifest.json").toString("utf8")) as { audience: string };

describePg("the evidence pack routes (ADR-034 §4.1, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  const logged: unknown[] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      KID,
      Buffer.alloc(32, 0x11),
      ISS,
    ]);
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      receiptIssuer: ISS,
      verifyHashKey: new Uint8Array(32).fill(7),
      logger: { error: (...a: unknown[]) => void logged.push(a) },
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
  const get = (path: string, headers: Record<string, string> = {}) =>
    app.request(path, { headers });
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
  const agentKey = async (t: { org: string; agent: string }) =>
    (
      await createApiKey(pgx.admin, t.org, ["receipts:read", "actions:read"], {
        pepper: PEPPER,
        agentId: t.agent,
      })
    ).key;

  const tenants = async () => {
    const a = await delegatedTenant(pgx, "EpA", 1_000_000n, { personOwner: true });
    const b = await delegatedTenant(pgx, "EpB", 1_000_000n, { personOwner: true });
    return { a, b, ida: await verifiedAction(pgx, app, a, KID), idb: await verifiedAction(pgx, app, b, KID) }; // prettier-ignore
  };

  it("an action's pack: the audience follows the caller, and an unsigned list is served unsigned and queued", async () => {
    const { a, b, ida, idb } = await tenants();
    const approver = await session(a.org, "approver");
    const viewer = await session(a.org, "viewer");
    const path = `/v1/actions/${ida}/evidence-pack`;

    const asApprover = await zipOf(await get(path, approver));
    expect(manifestOf(asApprover).audience).toBe("private");
    expect(asApprover.names).toContain("README.txt");
    expect(asApprover.names).toContain("receipt.json");
    // Nothing was signed yet: the list is served unsigned, and the worker is asked.
    expect(asApprover.names).not.toContain("manifest.jws");
    expect(await jobsOf(a.org)).toBeGreaterThan(0);
    expect(await jobsOf(b.org)).toBe(0);

    const asViewer = await zipOf(await get(path, viewer));
    expect(manifestOf(asViewer).audience).toBe("private_withheld");
    const asKey = await zipOf(await get(path, { Authorization: `Bearer ${await agentKey(a)}` }));
    expect(manifestOf(asKey).audience).toBe("private_withheld");
    // A withheld list never names more files than the full one.
    for (const n of asViewer.names.filter((x) => x.startsWith("snapshot/")))
      expect(asApprover.names).toContain(n);

    // The other tenant: its action under A's credentials is the generic 404, like an unknown id.
    const crossed = await get(`/v1/actions/${idb}/evidence-pack`, approver);
    const unknown = await get(`/v1/actions/${randomUUID()}/evidence-pack`, approver);
    const bad = await get("/v1/actions/not-a-uuid/evidence-pack", approver);
    for (const r of [crossed, unknown, bad]) expect(r.status).toBe(404);
    expect(await crossed.text()).toBe(await unknown.text());
    expect(await jobsOf(b.org)).toBe(0);
  });

  it("a person's key, even of an owner who has a person, is a key and not a session: the snapshot is withheld", async () => {
    // `personOwner`: the user has a person, so a session of it would read as an owner (0109).
    const p = await delegatedTenant(pgx, "EpP", 1_000_000n, { personOwner: true });
    const q = await delegatedTenant(pgx, "EpQ", 1_000_000n, { personOwner: true });
    const idp = await verifiedAction(pgx, app, p, KID);
    await verifiedAction(pgx, app, q, KID);
    const path = `/v1/actions/${idp}/evidence-pack`;
    const personKey = (
      await createApiKey(pgx.admin, p.org, ["receipts:read"], { pepper: PEPPER, userId: p.user })
    ).key;
    const asPersonKey = await zipOf(await get(path, { Authorization: `Bearer ${personKey}` }));
    expect(manifestOf(asPersonKey).audience).toBe("private_withheld");
    // The other org's person, with the same scope, reads nothing of this org's action.
    const otherKey = (
      await createApiKey(pgx.admin, q.org, ["receipts:read"], { pepper: PEPPER, userId: q.user })
    ).key;
    expect((await get(path, { Authorization: `Bearer ${otherKey}` })).status).toBe(404);
  });

  it("an agent's key reads only its own agent's actions, though another agent of the same org has one", async () => {
    const a = await delegatedTenant(pgx, "EpG", 1_000_000n, { personOwner: true });
    const ida = await verifiedAction(pgx, app, a, KID);
    // A second agent of the same org, with its own key.
    const [other] = (
      await queryRows<{ id: string }>(
        pgx.admin,
        sql`insert into action_agents (id, org_id, name) values (${randomUUID()}::uuid, ${a.org}::uuid, 'second') returning id`,
      )
    ).map((r) => r);
    const second = (
      await createApiKey(pgx.admin, a.org, ["receipts:read"], {
        pepper: PEPPER,
        agentId: other?.id ?? "",
      })
    ).key;
    const path = `/v1/actions/${ida}/evidence-pack`;
    const own = await get(path, { Authorization: `Bearer ${await agentKey(a)}` });
    expect(own.status).toBe(200);
    const foreign = await get(path, { Authorization: `Bearer ${second}` });
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).toBe(
      await (await get(`/v1/actions/${randomUUID()}/evidence-pack`, { Authorization: `Bearer ${second}` })).text(), // prettier-ignore
    );
  });

  it("no credential, or a key without the scope, is refused; B reads only its own", async () => {
    const { a, b, ida, idb } = await tenants();
    const path = `/v1/actions/${ida}/evidence-pack`;
    expect((await get(path)).status).toBe(401);
    const weak = (await createApiKey(pgx.admin, a.org, ["actions:read"], { pepper: PEPPER, agentId: a.agent })).key; // prettier-ignore
    expect((await get(path, { Authorization: `Bearer ${weak}` })).status).toBe(403);
    const kb = await agentKey(b);
    expect((await get(path, { Authorization: `Bearer ${kb}` })).status).toBe(404);
    expect((await get(`/v1/actions/${idb}/evidence-pack`, { Authorization: `Bearer ${kb}` })).status).toBe(200); // prettier-ignore
  });

  it("a sandbox action's list is never signed: its pack is served unsigned and no job is queued, in A's org or in B's", async () => {
    // Receipts that were never signed, as a sandbox action's is (ADR-018a §2.5).
    const a = await delegatedTenant(pgx, "EpNA", 1_000_000n, { personOwner: true });
    const b = await delegatedTenant(pgx, "EpNB", 1_000_000n, { personOwner: true });
    const ida = await verifiedAction(pgx, app, a, null);
    await verifiedAction(pgx, app, b, null);
    const approver = await session(a.org, "approver");
    // Setup only, with the triggers off: the flag 0177 reads to say "no signed list at all".
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`update actions set sandbox = true where id = ${ida}::uuid`);
    });
    const before = [await jobsOf(a.org), await jobsOf(b.org)];
    const unsigned = await zipOf(await get(`/v1/actions/${ida}/evidence-pack`, approver));
    expect(unsigned.names.includes("manifest.jws")).toBe(false);
    expect([await jobsOf(a.org), await jobsOf(b.org)]).toEqual(before);
  });

  it("the public route: a published action gives the public list; every refusal is one 404 with no instance", async () => {
    const { a, b, ida, idb } = await tenants();
    const notPublished = await get(`/public/receipts/${"b".repeat(22)}/evidence-pack`);
    expect(notPublished.status).toBe(404);
    const body = await notPublished.text();
    expect(body).not.toContain("instance");
    expect(notPublished.headers.get("Cache-Control")).toBe("no-store");

    const made = await withOrg(pgx.app, a.org, (tx) =>
      setReceiptPublication(tx, { actionId: ida, userId: a.user, public: true }),
    );
    expect(made.publicId).not.toBeNull();
    const zip = await zipOf(await get(`/public/receipts/${made.publicId ?? ""}/evidence-pack`));
    expect(manifestOf(zip).audience).toBe("public");
    expect(zip.names.some((n) => n.startsWith("snapshot/") || n.startsWith("evidence/"))).toBe(
      false,
    );
    // No credential is read: a session of A and a key of B change nothing, byte for byte (B's own
    // receipt is published too, so a lookup by the key's org would give a different answer).
    const publicPath = `/public/receipts/${made.publicId ?? ""}/evidence-pack`;
    const idbPublic = await withOrg(pgx.app, b.org, (tx) =>
      setReceiptPublication(tx, { actionId: idb, userId: b.user, public: true }),
    );
    expect(idbPublic.publicId).not.toBeNull();
    const plain = await get(publicPath);
    const withCreds = await get(publicPath, {
      Cookie: (await session(a.org, "owner")).Cookie,
      Authorization: `Bearer ${await agentKey(b)}`,
    });
    expect([withCreds.status, withCreds.headers.get("Content-Type")]).toEqual([
      plain.status,
      plain.headers.get("Content-Type"),
    ]);
    expect(manifestOf(await zipOf(withCreds)).audience).toBe("public");
    // The same refusal for a malformed id, a wrong length and an unknown one, byte for byte.
    const refusals = await Promise.all(
      [encodeURIComponent("x y"), "short", "c".repeat(22), "\0".repeat(22)].map(async (id) => {
        const r = await get(`/public/receipts/${id}/evidence-pack`);
        return [r.status, await r.text()];
      }),
    );
    for (const r of refusals) expect(r).toEqual([404, body]);

    // Withdrawn: the link no longer gives a pack.
    await withOrg(pgx.app, a.org, (tx) =>
      setReceiptPublication(tx, { actionId: ida, userId: a.user, public: false }),
    );
    expect((await get(`/public/receipts/${made.publicId ?? ""}/evidence-pack`)).status).toBe(404);
  });

  it("without an issuer the private route is 503, never an unsigned guess, and no tenant is read", async () => {
    const { a, ida, idb } = await tenants();
    const noIssuer = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
    const approver = await session(a.org, "approver");
    const r = await noIssuer.request(`/v1/actions/${ida}/evidence-pack`, { headers: approver });
    expect(r.status).toBe(503);
    expect(await jobsOf(a.org)).toBe(0);
    // The lookup comes first: B's action and an unknown id are the generic 404, not the 503 (they would
    // tell a stranger that the issuer is missing, and a sandbox key would learn the same).
    const other = await noIssuer.request(`/v1/actions/${idb}/evidence-pack`, { headers: approver });
    const none = await noIssuer.request(`/v1/actions/${randomUUID()}/evidence-pack`, { headers: approver }); // prettier-ignore
    expect([other.status, none.status]).toEqual([404, 404]);
    expect(await other.text()).toBe(await none.text());
  });
});
