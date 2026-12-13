// REAL POSTGRES: migration 0104 (ADR-006 §2.2), audit scope §4 question 10. Two orgs manage the
// same WordPress host. A credential sealed for one org's site never opens on the other org's site
// on that host: the AAD binds org and site, not only the host. This is the test that goes red if
// the AAD drops the org alone or the site alone (cms-site-secrets.pg.test.ts always changes the
// org or the host together with the site, so it does not); keep it separate from that file.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  cmsSiteSealBinding,
  cmsSiteSecretFor,
  cmsSites,
  openCmsSiteSecret,
  sealCmsSiteSecret,
  setCmsSiteSecret,
  withOrg,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

type K = "A" | "B";
const KS = ["A", "B"] as const;
const key = { id: "k1", key: randomBytes(32) };
const SHARED = "https://shared-host.example";

describePg("a sealed site credential on a host two orgs share (0104, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let admin: Db;
  // Each org has two sites on the shared host (another path) and one on a host of its own.
  const ten = {} as Record<K, { org: string; shared: string; sharedPath: string; own: string }>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ({ app, admin } = pgx);
    for (const k of KS) {
      const org = await createOrg(admin, k);
      const site = async (baseUrl: string) =>
        (
          await admin
            .insert(cmsSites)
            .values({ orgId: org, kind: "wordpress", baseUrl, credentialRef: "WP_DEMO" })
            .returning()
        )[0]?.id ?? "";
      ten[k] = {
        org,
        shared: await site(SHARED),
        sharedPath: await site(`${SHARED}/blog`),
        own: await site(`https://own-${k.toLowerCase()}.example`),
      };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const read = (k: K, siteId: string) =>
    withOrg(app, ten[k].org, (tx) => cmsSiteSecretFor(tx, siteId));
  // Opens with the binding built from the row's own org and site. The worker opens with the job's
  // org and site id (apps/worker/src/credentials.ts), which equal the row's only because it checks
  // `row.siteId === site.id` and `row.orgId === orgId` first; this test relies on that check.
  const opened = async (k: K, siteId: string) => {
    const row = await read(k, siteId);
    if (row === null) throw new Error("no row");
    return openCmsSiteSecret(key, cmsSiteSealBinding(row), row.sealed);
  };
  const sealFor = (k: K, siteId: string, baseUrl: string, credential: string) =>
    sealCmsSiteSecret(key, cmsSiteSealBinding({ orgId: ten[k].org, siteId, baseUrl }), credential);

  it("A's sealed credential copied to B's site on the same host does not open; each org opens only its own", async () => {
    await setCmsSiteSecret(admin, ten.A.shared, sealFor("A", ten.A.shared, SHARED, "a:pw"));
    await setCmsSiteSecret(admin, ten.B.shared, sealFor("B", ten.B.shared, SHARED, "b:pw"));
    expect(await opened("A", ten.A.shared)).toBe("a:pw");
    expect(await opened("B", ten.B.shared)).toBe("b:pw");

    // B cannot read A's row at all, even on the shared host.
    expect(await read("B", ten.A.shared)).toBeNull();

    // A's ciphertext written (by the owner) on B's site on the same host: B reads the row, but it
    // does not open, because the AAD names A's org and site.
    const a = await read("A", ten.A.shared);
    if (a === null) throw new Error("no row");
    await setCmsSiteSecret(admin, ten.B.shared, a.sealed);
    expect(await opened("B", ten.B.shared)).toBeNull();

    // Sealed for A's org but B's site on that host (a mixed binding): it does not open either.
    await setCmsSiteSecret(
      admin,
      ten.B.shared,
      sealCmsSiteSecret(
        key,
        cmsSiteSealBinding({ orgId: ten.A.org, siteId: ten.B.shared, baseUrl: SHARED }),
        "a:pw",
      ),
    );
    expect(await opened("B", ten.B.shared)).toBeNull();

    // Within one org, a credential of one site opens on no other site of that org: not on another
    // site on the same host, and not on a site on another host.
    await setCmsSiteSecret(admin, ten.A.sharedPath, a.sealed);
    expect(await opened("A", ten.A.sharedPath)).toBeNull();
    await setCmsSiteSecret(admin, ten.A.own, a.sealed);
    expect(await opened("A", ten.A.own)).toBeNull();
    // A's own row is unchanged by all of the above.
    expect(await opened("A", ten.A.shared)).toBe("a:pw");
  });
});
