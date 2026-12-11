import { randomBytes } from "node:crypto";
import { cmsSiteSealBinding, sealCmsSiteSecret, setCmsSiteSecret } from "@levyrail/db";
import { expect, it, vi } from "vitest";
import { sealedFirstSource } from "../../apps/worker/src/credentials.js";
import { describePg, useFixture } from "./fixture.js";

describePg("sealed CMS credential integrity (#1234, #1272, #1283, #1284)", () => {
  const get = useFixture();

  it("fails closed after a one-byte storage change while the other tenant can still open its credential", async () => {
    const { pg, tenants } = get();
    const key = { id: "fixture", key: randomBytes(32) };
    const fallback = vi.fn(() => ({
      username: "fixture-env",
      applicationPassword: "unused-env-canary",
    }));
    const source = sealedFirstSource(pg.worker, key, { resolveCredential: fallback });
    const sites = (["A", "B"] as const).map((side) => ({
      id: tenants[side].site,
      orgId: tenants[side].org,
      siteId: tenants[side].site,
      baseUrl: `https://${side.toLowerCase()}.example`,
      credentialRef: "WP_DEMO",
      password: `seal-fixture-${side}`,
    }));
    for (const site of sites) {
      await setCmsSiteSecret(
        pg.admin,
        site.id,
        sealCmsSiteSecret(key, cmsSiteSealBinding(site), `fixture-editor:${site.password}`),
      );
      expect(await source.credentialFor(site.orgId, site)).toEqual({
        username: "fixture-editor",
        applicationPassword: site.password,
      });
    }
    const [a, b] = sites;
    if (!a || !b) throw new Error("Missing tenant fixtures");
    const tampered = await pg.adminPool.query(
      `update cms_site_secrets
          set ciphertext = set_byte(ciphertext, 0, get_byte(ciphertext, 0) # 1)
        where site_id = $1`,
      [a.id],
    );
    expect(tampered.rowCount).toBe(1);
    await expect(source.credentialFor(a.orgId, a)).rejects.toMatchObject({
      code: "credential_unopenable",
      message: `credential_unopenable: ${a.id}`,
    });
    expect(await source.credentialFor(b.orgId, b)).toEqual({
      username: "fixture-editor",
      applicationPassword: b.password,
    });
    expect(fallback).not.toHaveBeenCalled();
  });
});
