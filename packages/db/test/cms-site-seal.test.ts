// The seal of a managed site's WordPress credential (issue #130 item 1, ADR-006 §2.2): two orgs,
// two sites, two hosts, and the two other uses of the same key.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  cmsSiteSealBinding,
  openCmsSiteSecret,
  openConnectorSecret,
  openSlackInstallationSecret,
  sealCmsSiteSecret,
  sealConnectorSecret,
  sealSlackInstallationSecret,
} from "../src/index.js";

const key = { id: "k1", key: randomBytes(32) };
const A = {
  orgId: "00000000-0000-4000-8000-00000000000a",
  siteId: "00000000-0000-4000-8000-0000000000a1",
  host: "alpha.example",
};
const B = {
  orgId: "00000000-0000-4000-8000-00000000000b",
  siteId: "00000000-0000-4000-8000-0000000000b1",
  host: "beta.example",
};
const CRED = "editor:abcd efgh ijkl mnop";

describe("managed site credential seal", () => {
  it("opens for exactly the org, site and host it was sealed for", () => {
    const sealed = sealCmsSiteSecret(key, A, CRED);
    expect(openCmsSiteSecret(key, A, sealed)).toBe(CRED);
    expect(Buffer.from(sealed.ciphertext).includes(Buffer.from("abcd efgh"))).toBe(false);
    expect(sealed.ciphertext).toHaveLength(CRED.length + 16);
    expect(openCmsSiteSecret(key, B, sealed)).toBeNull();
    for (const part of ["orgId", "siteId", "host"] as const)
      expect(openCmsSiteSecret(key, { ...A, [part]: B[part] }, sealed)).toBeNull();
    // B's own credential is B's.
    const other = sealCmsSiteSecret(key, B, "b:secret");
    expect(openCmsSiteSecret(key, B, other)).toBe("b:secret");
    expect(openCmsSiteSecret(key, A, other)).toBeNull();
    // Another key, another key id, changed bytes.
    expect(openCmsSiteSecret({ id: "k1", key: randomBytes(32) }, A, sealed)).toBeNull();
    expect(openCmsSiteSecret({ ...key, id: "k2" }, A, sealed)).toBeNull();
    const bent = Buffer.from(sealed.ciphertext);
    bent[0] = (bent[0] ?? 0) ^ 1;
    expect(openCmsSiteSecret(key, A, { ...sealed, ciphertext: bent })).toBeNull();
  });

  it("a connector secret or a Slack token of the same ids never opens as a site credential, nor the reverse", () => {
    // The same org, the same uuid as account / installation / site, the same host or team text.
    const connector = { orgId: A.orgId, accountId: A.siteId, provider: "shopify", host: A.host };
    const slack = { orgId: A.orgId, installationId: A.siteId, teamId: A.host };
    const asConnector = sealConnectorSecret(key, connector as never, CRED);
    const asSlack = sealSlackInstallationSecret(key, slack, CRED);
    const asSite = sealCmsSiteSecret(key, A, CRED);
    expect(openCmsSiteSecret(key, A, asConnector)).toBeNull();
    expect(openCmsSiteSecret(key, A, asSlack)).toBeNull();
    expect(openConnectorSecret(key, connector as never, asSite)).toBeNull();
    expect(openSlackInstallationSecret(key, slack, asSite)).toBeNull();
    expect(openCmsSiteSecret(key, A, asSite)).toBe(CRED);
  });

  it("the binding of a stored site is its org, its id and the host of its base_url", () => {
    const site = { orgId: A.orgId, siteId: A.siteId, baseUrl: "https://Alpha.Example/blog" };
    expect(cmsSiteSealBinding(site)).toEqual(A);
    expect(cmsSiteSealBinding({ ...site, baseUrl: "https://alpha.example:8443" }).host).toBe(
      "alpha.example:8443",
    );
    const sealed = sealCmsSiteSecret(key, cmsSiteSealBinding(site), CRED);
    // The site's base_url moved to another host: the stored credential no longer opens.
    expect(
      openCmsSiteSecret(
        key,
        cmsSiteSealBinding({ ...site, baseUrl: "https://evil.example/blog" }),
        sealed,
      ),
    ).toBeNull();
    // A path change on the same host keeps it.
    expect(
      openCmsSiteSecret(
        key,
        cmsSiteSealBinding({ ...site, baseUrl: "https://alpha.example/" }),
        sealed,
      ),
    ).toBe(CRED);
  });
});
