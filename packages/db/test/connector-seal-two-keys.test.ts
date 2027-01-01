// ADR-040 §2.1 to §2.4: two sealing keys, the current one that seals and a secondary one that only
// opens. Two tenants; every kind of sealed secret.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type ConnectorKey,
  ConnectorKeyError,
  connectorKeyFromEnv,
  openCmsSiteSecret,
  openConnectorSecret,
  openSlackInstallationSecret,
  sealCmsSiteSecret,
  sealConnectorSecret,
  sealSlackInstallationSecret,
} from "../src/index.js";

const OLD = { id: "k1", key: randomBytes(32) };
const NEW = { id: "2027-01", key: randomBytes(32) };
/** The loaders of the rollout's steps (§2.5). */
const step1: ConnectorKey = { ...OLD, secondary: NEW };
const step2: ConnectorKey = { ...NEW, secondary: OLD };

const ORG = {
  A: "11111111-1111-4111-8111-111111111111",
  B: "22222222-2222-4222-8222-222222222222",
};
const ROW = "33333333-3333-4333-8333-333333333333";
const kinds = [
  {
    kind: "connector",
    bind: (orgId: string) => ({ orgId, accountId: ROW, provider: "stripe" as const, host: null }),
    seal: sealConnectorSecret,
    open: openConnectorSecret,
  },
  {
    kind: "slack",
    bind: (orgId: string) => ({ orgId, installationId: ROW, teamId: "T0123" }),
    seal: sealSlackInstallationSecret,
    open: openSlackInstallationSecret,
  },
  {
    kind: "site",
    bind: (orgId: string) => ({ orgId, siteId: ROW, host: "shop.example" }),
    seal: sealCmsSiteSecret,
    open: openCmsSiteSecret,
  },
] as const;

describe.each(kinds)("two keys, $kind", ({ bind, seal, open }) => {
  const sealed = (k: ConnectorKey, org: string) => seal(k, bind(org) as never, "user:secret");
  const opened = (k: ConnectorKey, org: string, s: ReturnType<typeof sealed>) =>
    open(k, bind(org) as never, s);

  it("seals with the current key only, and opens by the row's id", () => {
    for (const org of Object.values(ORG)) {
      const [one, two] = [sealed(step1, org), sealed(step2, org)];
      expect([one.keyId, two.keyId]).toEqual([OLD.id, NEW.id]);
      // services at neighbouring steps read what the other wrote
      for (const loader of [step1, step2])
        for (const s of [one, two]) expect(opened(loader, org, s)).toBe("user:secret");
      // after the old key is gone, and before the new one came
      expect([opened(NEW, org, one), opened(NEW, org, two)]).toEqual([null, "user:secret"]);
      expect([opened(OLD, org, one), opened(OLD, org, two)]).toEqual(["user:secret", null]);
    }
  });

  it("a second key widens nothing: another org's row, a third id and a changed id do not open", () => {
    const s = sealed(step1, ORG.A);
    for (const loader of [step1, step2]) {
      expect(opened(loader, ORG.B, s)).toBeNull();
      expect(opened(loader, ORG.A, { ...s, keyId: "k3" })).toBeNull();
      // the other key's id on this row: only that key is tried
      expect(opened(loader, ORG.A, { ...s, keyId: NEW.id })).toBeNull();
    }
  });
});

describe("the two keys from the environment", () => {
  const K = "LEVYRAIL_CONNECTOR_SECRET_KEY";
  const S = `${K}_SECONDARY`;
  const [a, b] = [OLD.key.toString("base64"), NEW.key.toString("base64")];

  it("reads both; an empty value is an absent one", () => {
    expect(connectorKeyFromEnv({ [K]: a, [S]: b, [`${S}_ID`]: NEW.id })).toEqual(step1);
    expect(
      connectorKeyFromEnv({ [K]: b, [`${K}_ID`]: NEW.id, [S]: a, [`${S}_ID`]: OLD.id }),
    ).toEqual(step2);
    expect(connectorKeyFromEnv({ [K]: a, [S]: "", [`${S}_ID`]: "" })).toEqual(OLD);
    expect(connectorKeyFromEnv({ [K]: "", [`${K}_ID`]: "", [S]: "", [`${S}_ID`]: "" })).toBeNull();
  });

  it.each([
    ["the same id", { [K]: a, [S]: b, [`${S}_ID`]: "k1" }, `${S}_ID must differ`],
    ["the same bytes", { [K]: a, [S]: a, [`${S}_ID`]: "k2" }, `${S} must differ`],
    ["a second key without an id", { [K]: a, [S]: b }, `${S} needs ${S}_ID`],
    ["a second id without a key", { [K]: a, [`${S}_ID`]: "k2" }, `${S}_ID is set without`],
    ["a second key alone", { [S]: b, [`${S}_ID`]: "k2" }, `${S} is set without ${K}`],
    ["an id alone", { [`${K}_ID`]: "k2" }, `${K}_ID is set without ${K}`],
    ["a short second key", { [K]: a, [S]: "canary", [`${S}_ID`]: "k2" }, `${S} must be 32 bytes`],
    ["a bad second id", { [K]: a, [S]: b, [`${S}_ID`]: "Canary Id" }, `${S}_ID is 1 to 32`],
  ])("refuses %s, in one line without a value", (_, env, line) => {
    let thrown: unknown;
    try {
      connectorKeyFromEnv(env);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ConnectorKeyError);
    const { message } = thrown as Error;
    expect(message.startsWith(line), message).toBe(true);
    for (const value of [a, b, "canary", "Canary"]) expect(message).not.toContain(value);
    expect(message).not.toContain("\n");
  });
});
