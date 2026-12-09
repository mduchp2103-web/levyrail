// The seal of a Slack installation's bot token (F2 §6, api-spec §4.15; issue #1123): two orgs,
// two installations, two workspaces.
import { createDecipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ConnectorKeyError,
  openConnectorSecret,
  openSlackInstallationSecret,
  sealConnectorSecret,
  sealSlackInstallationSecret,
} from "../src/index.js";

const key = { id: "k1", key: randomBytes(32) };
const A = {
  orgId: "00000000-0000-4000-8000-00000000000a",
  installationId: "00000000-0000-4000-8000-0000000000a1",
  teamId: "T0AAAAAAA",
};
const B = {
  orgId: "00000000-0000-4000-8000-00000000000b",
  installationId: "00000000-0000-4000-8000-0000000000b1",
  teamId: "T0BBBBBBB",
};
const TOKEN = "xoxb-not-a-real-token";

describe("Slack installation token seal", () => {
  it("opens for exactly the org, installation and workspace it was sealed for", () => {
    const sealed = sealSlackInstallationSecret(key, A, TOKEN);
    expect(openSlackInstallationSecret(key, A, sealed)).toBe(TOKEN);
    expect(Buffer.from(sealed.ciphertext).includes(Buffer.from(TOKEN))).toBe(false);
    expect(sealed.keyId).toBe("k1");
    expect(sealed.nonce).toHaveLength(12);
    expect(sealed.ciphertext).toHaveLength(TOKEN.length + 16);
    expect(openSlackInstallationSecret(key, B, sealed)).toBeNull();
    for (const part of ["orgId", "installationId", "teamId"] as const)
      expect(openSlackInstallationSecret(key, { ...A, [part]: B[part] }, sealed)).toBeNull();
    // B's own token is B's.
    const other = sealSlackInstallationSecret(key, B, "xoxb-b");
    expect(openSlackInstallationSecret(key, B, other)).toBe("xoxb-b");
    expect(openSlackInstallationSecret(key, A, other)).toBeNull();
    // Another key, another key id, changed bytes.
    expect(openSlackInstallationSecret({ id: "k1", key: randomBytes(32) }, A, sealed)).toBeNull();
    expect(openSlackInstallationSecret({ ...key, id: "k2" }, A, sealed)).toBeNull();
    const bent = Buffer.from(sealed.ciphertext);
    bent[0] = (bent[0] ?? 0) ^ 1;
    expect(openSlackInstallationSecret(key, A, { ...sealed, ciphertext: bent })).toBeNull();
    expect(
      openSlackInstallationSecret(key, A, { ...sealed, nonce: new Uint8Array(11) }),
    ).toBeNull();
  });

  it("binds exactly `slack-installation:<org>:<installation>:<team>` (the worker opens with the same)", () => {
    const sealed = sealSlackInstallationSecret(key, A, TOKEN);
    const body = Buffer.from(sealed.ciphertext);
    const d = createDecipheriv("aes-256-gcm", key.key, Buffer.from(sealed.nonce));
    d.setAAD(Buffer.from(`slack-installation:${A.orgId}:${A.installationId}:${A.teamId}`, "utf8"));
    d.setAuthTag(body.subarray(body.length - 16));
    expect(Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]).toString("utf8")).toBe(TOKEN); // prettier-ignore
  });

  it("a connector secret never opens as a Slack token, nor the reverse", () => {
    const account = { orgId: A.orgId, accountId: A.installationId, provider: "slack" as const, host: null }; // prettier-ignore
    const connector = sealConnectorSecret(key, account, TOKEN);
    expect(openConnectorSecret(key, account, connector)).toBe(TOKEN);
    expect(openSlackInstallationSecret(key, A, connector)).toBeNull();
    const slack = sealSlackInstallationSecret(key, A, TOKEN);
    expect(openConnectorSecret(key, account, slack)).toBeNull();
  });

  it("takes 1 to 4096 bytes", () => {
    expect(() => sealSlackInstallationSecret(key, A, "")).toThrow(ConnectorKeyError);
    expect(() => sealSlackInstallationSecret(key, A, "x".repeat(4097))).toThrow(ConnectorKeyError);
    const long = "x".repeat(4096);
    expect(openSlackInstallationSecret(key, A, sealSlackInstallationSecret(key, A, long))).toBe(
      long,
    );
  });
});
