// The seal of a connector secret (F1 spec §5a.2): two orgs, two accounts, two hosts.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ConnectorKeyError,
  connectorKeyFromEnv,
  openConnectorSecret,
  sealConnectorSecret,
} from "../src/index.js";

const key = { id: "k1", key: randomBytes(32) };
const A = {
  orgId: "00000000-0000-4000-8000-00000000000a",
  accountId: "00000000-0000-4000-8000-0000000000a1",
  provider: "shopify" as const,
  host: "a-shop.myshopify.com",
};
const B = { ...A, orgId: "00000000-0000-4000-8000-00000000000b" };

describe("connector secret seal", () => {
  it("opens for exactly the account it was sealed for, and for nothing else", () => {
    const sealed = sealConnectorSecret(key, A, "shpat_secret");
    expect(openConnectorSecret(key, A, sealed)).toBe("shpat_secret");
    expect(Buffer.from(sealed.ciphertext).includes(Buffer.from("shpat_secret"))).toBe(false);
    expect(sealed.nonce).toHaveLength(12);
    expect(sealed.ciphertext).toHaveLength("shpat_secret".length + 16);
    // Another org, account, provider or host: the same bytes do not open.
    expect(openConnectorSecret(key, B, sealed)).toBeNull();
    expect(openConnectorSecret(key, { ...A, accountId: B.orgId }, sealed)).toBeNull();
    expect(openConnectorSecret(key, { ...A, host: "evil.myshopify.com" }, sealed)).toBeNull();
    expect(openConnectorSecret(key, { ...A, host: null }, sealed)).toBeNull();
    expect(openConnectorSecret(key, { ...A, provider: "stripe" }, sealed)).toBeNull();
    // Another key, another key id, changed bytes.
    expect(openConnectorSecret({ id: "k1", key: randomBytes(32) }, A, sealed)).toBeNull();
    expect(openConnectorSecret({ ...key, id: "k2" }, A, sealed)).toBeNull();
    const bent = Buffer.from(sealed.ciphertext);
    bent[0] = (bent[0] ?? 0) ^ 1;
    expect(openConnectorSecret(key, A, { ...sealed, ciphertext: bent })).toBeNull();
    expect(openConnectorSecret(key, A, { ...sealed, nonce: new Uint8Array(11) })).toBeNull();
  });

  it("two seals of one secret differ; a secret is 1 to 4096 bytes", () => {
    const one = sealConnectorSecret(key, A, "s");
    const two = sealConnectorSecret(key, A, "s");
    expect(Buffer.from(one.nonce).equals(Buffer.from(two.nonce))).toBe(false);
    expect(() => sealConnectorSecret(key, A, "")).toThrow(ConnectorKeyError);
    expect(() => sealConnectorSecret(key, A, "x".repeat(4097))).toThrow(ConnectorKeyError);
    expect(openConnectorSecret(key, A, sealConnectorSecret(key, A, "x".repeat(4096)))).toHaveLength(
      4096,
    );
  });

  it("the key comes from the environment: 32 bytes of base64, an id, or nothing", () => {
    const raw = randomBytes(32).toString("base64");
    expect(connectorKeyFromEnv({})).toBeNull();
    expect(connectorKeyFromEnv({ LEVYRAIL_CONNECTOR_SECRET_KEY: "" })).toBeNull();
    expect(connectorKeyFromEnv({ LEVYRAIL_CONNECTOR_SECRET_KEY: raw })?.id).toBe("k1");
    const named = connectorKeyFromEnv({
      LEVYRAIL_CONNECTOR_SECRET_KEY: raw,
      LEVYRAIL_CONNECTOR_SECRET_KEY_ID: "2027-01",
    });
    expect(named?.id).toBe("2027-01");
    expect(named?.key.toString("base64")).toBe(raw);
    for (const bad of ["short", randomBytes(31).toString("base64"), `${raw}!`])
      expect(() => connectorKeyFromEnv({ LEVYRAIL_CONNECTOR_SECRET_KEY: bad })).toThrow(
        ConnectorKeyError,
      );
    expect(() =>
      connectorKeyFromEnv({
        LEVYRAIL_CONNECTOR_SECRET_KEY: raw,
        LEVYRAIL_CONNECTOR_SECRET_KEY_ID: "Bad Id",
      }),
    ).toThrow(ConnectorKeyError);
    // The message never repeats what was given.
    try {
      connectorKeyFromEnv({ LEVYRAIL_CONNECTOR_SECRET_KEY: "not-a-key-material" });
    } catch (e) {
      expect(String(e)).not.toContain("not-a-key-material");
    }
  });
});
