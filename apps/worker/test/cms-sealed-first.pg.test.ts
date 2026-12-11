// REAL POSTGRES: #1234 step 1 (ADR-006 §2.2, migration 0104). The worker takes a site's WordPress
// credential from its sealed row first, read under the job's org; `LEVYRAIL_CRED_<ref>` is used
// only when the site has no row. A row that does not open is a refusal: nothing is read or sent,
// and the environment is never tried. Tenants A and B, two sites each.
import { randomBytes } from "node:crypto";
import type { CmsSiteRef } from "@levyrail/contracts";
import {
  type ClaimedJob,
  type Db,
  claimJobs,
  cmsSiteSealBinding,
  cmsSites,
  decideApproval,
  openWorkflow,
  proposeAction,
  sealCmsSiteSecret,
  setCmsSiteSecret,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type CmsFactory,
  type SiteCredential,
  type WorkerDeps,
  CredentialError,
  cmsForJob,
  envCredentialResolver,
  runDispatch,
  runReconcile,
  sealedFirstSource,
  siteCms,
} from "../src/index.js";
import { T0, type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { runVerify } from "../src/verify/index.js";
import { MemoryCms } from "./cms.js";

type K = "A" | "B";
const KS = ["A", "B"] as const;
const key = { id: "k1", key: randomBytes(32) };
const otherKey = { id: "k1", key: randomBytes(32) };
const ENV = { LEVYRAIL_CRED_WP_DEMO: "env-user:env-password" };
const SECRETS = /a-editor|a-password|b-editor|b-password|env-user|env-password|nocolon/;

describePg("the worker reads the sealed site credential first (#1234, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let admin: Db;
  /** The worker's own connection (`levyrail_worker`, ADR-015 §2.2): what the worker reads with. */
  let worker: Db;
  const ten = {} as Record<K, Tenant & { second: CmsSiteRef; first: CmsSiteRef }>;
  const memory = new MemoryCms();
  const given: { site: string; credential: SiteCredential }[] = [];
  const factory: CmsFactory = (site, credential) => {
    given.push({ site: site.id, credential });
    return memory;
  };
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ({ app, admin, worker } = pgx);
    for (const k of KS) {
      const org = await createOrg(admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 20, org));
      const [s] = await admin
        .insert(cmsSites)
        .values({
          orgId: org,
          kind: "wordpress",
          baseUrl: `https://second-${k.toLowerCase()}.example`,
          credentialRef: "WP_DEMO",
        })
        .returning();
      if (s === undefined) throw new Error("no second site");
      ten[k] = {
        ...t,
        first: {
          id: t.site,
          baseUrl: `https://${k.toLowerCase()}.example`,
          credentialRef: "WP_DEMO",
        },
        second: { id: s.id, baseUrl: s.baseUrl, credentialRef: "WP_DEMO" },
      };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    given.length = 0;
    await admin.execute(sql`delete from cms_site_secrets`);
  });

  /** Seals `credential` for (org of k, site, host) with `k_` and stores it as the owner. */
  const store = (
    k: K,
    site: CmsSiteRef,
    credential: string,
    o: { host?: string; k_?: typeof key; org?: string } = {},
  ) =>
    setCmsSiteSecret(
      admin,
      site.id,
      sealCmsSiteSecret(
        o.k_ ?? key,
        cmsSiteSealBinding({
          orgId: o.org ?? ten[k].org,
          siteId: site.id,
          baseUrl: o.host === undefined ? site.baseUrl : `https://${o.host}`,
        }),
        credential,
      ),
    );
  const source = (k_: typeof key | null = key) =>
    sealedFirstSource(worker, k_, envCredentialResolver(ENV));
  const refusal = async (p: Promise<unknown>) => {
    const e = await p.then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(CredentialError);
    const err = e as CredentialError;
    expect(err.code).toBe("credential_unopenable");
    expect(`${err.message} ${err.ref} ${String(err.stack)}`).not.toMatch(SECRETS);
    return err;
  };

  it("a site with a row gets its own sealed credential, not the environment; a site without a row gets the environment", async () => {
    await store("A", ten.A.first, "a-editor:a-password");
    await store("B", ten.B.second, "b-editor:b-password");
    const s = source();
    expect(await s.credentialFor(ten.A.org, ten.A.first)).toEqual({
      username: "a-editor",
      applicationPassword: "a-password",
    });
    expect(await s.credentialFor(ten.B.org, ten.B.second)).toEqual({
      username: "b-editor",
      applicationPassword: "b-password",
    });
    // The other site of each org has no row: only then the environment.
    for (const k of KS)
      expect(await s.credentialFor(ten[k].org, k === "A" ? ten.A.second : ten.B.first)).toEqual({
        username: "env-user",
        applicationPassword: "env-password",
      });
  });

  it("another org never gets a site's sealed credential, even when it names that site", async () => {
    await store("A", ten.A.first, "a-editor:a-password");
    // Under B's org the row of A's site is not visible (RLS): it is not A's credential.
    const got = await source().credentialFor(ten.B.org, ten.A.first);
    // RLS hides the row, which reads as "no row": B gets the environment of the ref, never A's.
    // (A job's site always comes from its own org's action, so this is a second guard.)
    expect(got).toEqual({ username: "env-user", applicationPassword: "env-password" });
  });

  it("a row that does not open is refused and the environment is not used: no key, another key, another org, another host, not user:password", async () => {
    await store("A", ten.A.first, "a-editor:a-password");
    await refusal(source(null).credentialFor(ten.A.org, ten.A.first));
    await refusal(source(otherKey).credentialFor(ten.A.org, ten.A.first));

    await store("A", ten.A.first, "a-editor:a-password", { org: ten.B.org });
    await refusal(source().credentialFor(ten.A.org, ten.A.first));

    await store("A", ten.A.first, "a-editor:a-password", { host: "elsewhere.example" });
    await refusal(source().credentialFor(ten.A.org, ten.A.first));

    await store("A", ten.A.first, "nocolon");
    await refusal(source().credentialFor(ten.A.org, ten.A.first));
    await store("A", ten.A.first, "a-editor:");
    await refusal(source().credentialFor(ten.A.org, ten.A.first));
  });

  it("a row whose site URL is not the URL the job will call is refused", async () => {
    await store("A", ten.A.first, "a-editor:a-password");
    await refusal(
      source().credentialFor(ten.A.org, { ...ten.A.first, baseUrl: "https://elsewhere.example" }),
    );
  });

  const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
  const deps = (k_: typeof key | null = key): WorkerDeps => {
    const fallback = siteCms(envCredentialResolver(ENV), factory);
    return {
      db: worker,
      reader: fallback,
      writer: fallback,
      cmsFor: cmsForJob(sealedFirstSource(worker, k_, envCredentialResolver(ENV)), factory),
      now: () => at(60),
    };
  };
  async function approved(t: Tenant) {
    const k = `sf${String(n++)}`;
    return withOrg(app, t.org, async (tx) => {
      const w = await openWorkflow(
        tx,
        { orgId: t.org, agentId: t.agent },
        { idempotencyKey: k, siteId: t.site },
        T0,
      );
      const p = await proposeAction(
        tx,
        memory,
        { orgId: t.org, agentId: t.agent },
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
  }
  const claim = async (ids: string[], kind: ClaimedJob["kind"] = "dispatch", when = at(60)) => {
    const jobs = await claimJobs(app, when, 60, 50, [kind]);
    return ids.map((id) => {
      const j = jobs.find((x) => x.actionId === id);
      if (j === undefined) throw new Error(`no ${kind} job for ${id}`);
      return j;
    });
  };
  const attempts = async (id: string) =>
    (
      await queryRows<{ n: number }>(
        admin,
        sql`select count(*)::int as n from publish_attempts where action_id = ${id}::uuid`,
      )
    )[0]?.n;

  it("dispatch: A publishes with its sealed credential, resolved once for the read and the write; B, with no row, with the environment", async () => {
    await store("A", ten.A.first, "a-editor:a-password");
    const [a, b] = [await approved(ten.A), await approved(ten.B)];
    const [ja, jb] = await claim([a, b]);
    const writes = memory.writes;
    expect(await runDispatch(deps(), ja as ClaimedJob)).toBe("published");
    expect(given).toEqual([
      { site: ten.A.site, credential: { username: "a-editor", applicationPassword: "a-password" } },
    ]);
    expect(await runDispatch(deps(), jb as ClaimedJob)).toBe("published");
    expect(given[1]).toEqual({
      site: ten.B.site,
      credential: { username: "env-user", applicationPassword: "env-password" },
    });
    expect(memory.writes).toBe(writes + 2);
  });

  it("dispatch: a row that does not open stops at the draft read: no client, no attempt, no write; the environment is not tried", async () => {
    await store("A", ten.A.first, "a-editor:a-password");
    const [a] = [await approved(ten.A)];
    const [ja] = await claim([a]);
    const writes = memory.writes;
    expect(await runDispatch(deps(otherKey), ja as ClaimedJob)).toBe("read_failed");
    expect(given).toEqual([]);
    expect(memory.writes).toBe(writes);
    expect(await attempts(a)).toBe(0);
  });

  const status = async (id: string) =>
    (
      await queryRows<{ e: string; v: string }>(
        admin,
        sql`select execution_status as e, verification_status as v from actions where id = ${id}::uuid`,
      )
    )[0];

  it("reconcile and verify: a row that does not open builds no client and concludes nothing from it", async () => {
    await store("A", ten.A.first, "a-editor:a-password");
    const [u, p] = [await approved(ten.A), await approved(ten.A)];
    const [ju, jp] = await claim([u, p]);
    memory.mode = "timeout_after_write";
    expect(await runDispatch(deps(), ju as ClaimedJob)).toBe("unknown");
    memory.mode = "normal";
    expect(await runDispatch(deps(), jp as ClaimedJob)).toBe("published");
    given.length = 0;

    const later = at(60 + 3600);
    const [ru] = await claim([u], "reconcile", later);
    await runReconcile({ ...deps(otherKey), now: () => later }, ru as ClaimedJob);
    expect(given).toEqual([]);
    expect(await status(u)).toMatchObject({ e: "UNKNOWN" });

    const [vp] = await claim([p], "verify", at(120));
    await runVerify(
      { ...deps(otherKey), now: () => at(120), publicCheck: {} as never },
      vp as ClaimedJob,
    );
    expect(given).toEqual([]);
    expect(await status(p)).not.toMatchObject({ v: "VERIFIED" });
    const evidence = await queryRows<{ check: string; result: string; error: string | null }>(
      admin,
      sql`select "check", result, evidence->>'error' as error
          from verification_results where action_id = ${p}::uuid`,
    );
    expect(evidence).toContainEqual({
      check: "rest_readback",
      result: "unknown",
      error: "read_failed",
    });
  });
});
