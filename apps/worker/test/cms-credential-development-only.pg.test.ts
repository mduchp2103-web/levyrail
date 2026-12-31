// REAL POSTGRES, F10-2 (ADR-006 §2.2): `LEVYRAIL_CRED_<ref>` answers for a site without a sealed row
// in development only. On staging and in production such a site has no credential, whatever the
// variable holds: no client is built, no attempt is recorded and nothing is sent. Two orgs, A's site
// sealed and B's not, both with the same reference.
import { randomBytes } from "node:crypto";
import type { CmsSiteRef, RuntimeEnv } from "@levyrail/contracts";
import {
  type ClaimedJob,
  claimJobs,
  cmsSiteSealBinding,
  decideApproval,
  openWorkflow,
  proposeAction,
  sealCmsSiteSecret,
  setCmsSiteSecret,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { T0, type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  CredentialError,
  type SiteCredential,
  type WorkerDeps,
  cmsForJob,
  runDispatch,
  sealedFirstSource,
  siteCms,
  unsealedSiteResolver,
} from "../src/index.js";
import { workerWiring } from "../src/propose-managed.js";
import { MemoryCms } from "./cms.js";

const key = { id: "k1", key: randomBytes(32) };
const ENV = { LEVYRAIL_CRED_WP_DEMO: "env-user:env-password" };
const DEPLOYED = ["production", "staging"] as const;

describePg("a site without a sealed credential, by environment (real Postgres)", () => {
  let pgx: FreshPostgres;
  let a: Tenant;
  let b: Tenant;
  const memory = new MemoryCms();
  const given: SiteCredential[] = [];
  const factory = (_site: CmsSiteRef, credential: SiteCredential) => {
    given.push(credential);
    return memory;
  };
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    const made = async (k: "A" | "B") => {
      const org = await createOrg(pgx.admin, k);
      return withOrg(pgx.app, org, (tx) => tenant(tx, k, 20, org));
    };
    [a, b] = [await made("A"), await made("B")];
    const baseUrl = "https://a.example";
    await setCmsSiteSecret(
      pgx.admin,
      a.site,
      sealCmsSiteSecret(
        key,
        cmsSiteSealBinding({ orgId: a.org, siteId: a.site, baseUrl }),
        "a-editor:a-password",
      ),
    );
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    given.length = 0;
  });

  const deps = (mode: RuntimeEnv): WorkerDeps => {
    const unsealed = unsealedSiteResolver(mode, ENV);
    const plain = siteCms(unsealed, factory);
    return {
      db: pgx.worker,
      reader: plain,
      writer: plain,
      cmsFor: cmsForJob(sealedFirstSource(pgx.worker, key, unsealed), factory),
      now: () => new Date(T0.getTime() + 60_000),
    };
  };
  /** An approved post of the tenant, dispatched in `mode`. */
  const dispatched = async (t: Tenant, mode: RuntimeEnv) => {
    const k = `dev${String(n++)}`;
    const id = await withOrg(pgx.app, t.org, async (tx) => {
      const who = { orgId: t.org, agentId: t.agent };
      const w = await openWorkflow(tx, who, { idempotencyKey: k, siteId: t.site }, T0);
      const p = await proposeAction(
        tx,
        memory,
        who,
        {
          idempotencyKey: k,
          workflowId: w.workflowId,
          title: `T ${k}`,
          content: `B ${k}`,
          expiresAt: new Date(T0.getTime() + 3_600_000),
        },
        T0,
      );
      await decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        p.actionId,
        { decision: "approve", snapshotHash: p.snapshotHash },
        T0,
      );
      return p.actionId;
    });
    const jobs = await claimJobs(pgx.app, new Date(T0.getTime() + 60_000), 60, 50, ["dispatch"]);
    const outcome = await runDispatch(
      deps(mode),
      jobs.find((j) => j.actionId === id) as ClaimedJob,
    );
    const [row] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from publish_attempts where action_id = ${id}::uuid`,
    );
    return { outcome, attempts: row?.n };
  };

  it.each(DEPLOYED)(
    "%s: the variable is not read; the sealed site still publishes",
    async (mode) => {
      const writes = memory.writes;
      expect(await dispatched(b, mode)).toEqual({ outcome: "read_failed", attempts: 0 });
      expect([given, memory.writes]).toEqual([[], writes]);
      expect((await dispatched(a, mode)).outcome).toBe("published");
      expect(given).toEqual([{ username: "a-editor", applicationPassword: "a-password" }]);
    },
  );

  it("development: a site without a sealed row takes the variable, as before", async () => {
    expect((await dispatched(b, "development")).outcome).toBe("published");
    expect(given).toEqual([{ username: "env-user", applicationPassword: "env-password" }]);
  });

  it.each(DEPLOYED)("%s: the refusal names the reference and never the value", (mode) => {
    const r = unsealedSiteResolver(mode, ENV);
    const refused = (ref: string) => {
      try {
        r.resolveCredential(ref);
      } catch (e) {
        return e;
      }
      return null;
    };
    const missing = refused("WP_DEMO");
    expect(missing).toBeInstanceOf(CredentialError);
    expect(String(missing)).toBe("CredentialError: credential_not_found: WP_DEMO");
    expect(String(refused("wp demo"))).toBe("CredentialError: invalid_credential_ref: ?");
  });

  it("the propose command's own wiring reads no variable in production", async () => {
    const url = pgx.adminPool.options.connectionString ?? "";
    const c = workerWiring.connect(url, "production", { ...ENV, LEVYRAIL_ENV: "production" });
    try {
      const site = { id: b.site, baseUrl: "https://b.example", credentialRef: "WP_DEMO" };
      await expect(c.reader(b.org).readPost(site, "1")).rejects.toMatchObject({
        code: "credential_not_found",
      });
    } finally {
      await c.end();
    }
  });
});
