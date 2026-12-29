// Independent tester (C10): what `tsaSetup` (apps/worker/src/anchor-tsa.ts, ADR-035 §3.2) does with trust values
// that the model test (anchor-tsa-setup-model-attack.test.ts) does not draw, and what it returns when it is on.
// Follow-up to the independent review of that test: a good block beside a cut, empty or private-key block turns
// the timestamp off (an anchor the check cannot read would refuse every paid answer); several anchors, CRLF line
// ends and one block on one line are fine; a password alone in the URL is refused; the setup holds exactly its
// fields; the port reaches the one host with the credential as given and no header when there is none.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tsaSetup } from "../src/anchor-tsa.js";
import { type FakeTsa, startFakeTsa } from "./tsa-fake.js";

const vec = join(import.meta.dirname, "../../../packages/rfc3161/test/vectors");
const CA = readFileSync(join(vec, "ca.crt"), "utf8");
const OTHER_CA = readFileSync(join(vec, "other-ca.crt"), "utf8");
const SECRET = "s3cr3t-token-9f2c";
const URL_OK = "https://tsa.example/tsr";
const run = (env: Record<string, string | undefined>) => tsaSetup({ LEVYRAIL_TSA_URL: URL_OK, LEVYRAIL_TSA_TRUST: CA, ...env }); // prettier-ignore

describe("a trust value with a block the check cannot read turns the timestamp off", () => {
  it.each([
    ["a cut block beside a good one", `${CA}\n${CA.slice(0, -40)}`],
    [
      "an empty block beside a good one",
      `${CA}\n-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n`,
    ],
    [
      "a private key beside a good block",
      `${CA}\n-----BEGIN PRIVATE KEY-----\nMIIBAAAA\n-----END PRIVATE KEY-----\n`,
    ],
    [
      "a block that is not base64 certificate bytes",
      `${CA}\n-----BEGIN CERTIFICATE-----\nMIIBAAAAAAAA\n-----END CERTIFICATE-----\n`,
    ],
  ])("%s", (_name, trust) => {
    const r = run({ LEVYRAIL_TSA_TRUST: trust });
    expect(r.tsa).toBeNull();
    expect(r.notes).toEqual(["anchor_tsa_off reason=trust_unparsable"]);
  });
});

describe("a trust value that is readable is kept as given", () => {
  it.each([
    ["two different anchors", `${CA}\n${OTHER_CA}`],
    ["CRLF line ends", CA.replace(/\n/g, "\r\n")],
    ["text around the blocks", `# the root\n${CA}\n# end\n`],
    ["newlines removed (one block on one line)", CA.replace(/\n/g, "")],
    ["newlines as spaces", CA.replace(/\n/g, " ")],
  ])("%s", (_name, trust) => {
    const r = run({ LEVYRAIL_TSA_TRUST: trust });
    expect(r.notes).toEqual(["anchor_tsa_on"]);
    expect(r.tsa?.trustAnchorsPem).toBe(trust);
  });
});

it("a password alone in the URL is refused, and so is a username alone", () => {
  for (const url of ["https://:p@tsa.example/x", "https://u@tsa.example/x"]) {
    const r = run({ LEVYRAIL_TSA_URL: url });
    expect([r.tsa, r.notes]).toEqual([null, ["anchor_tsa_off reason=url_malformed"]]);
  }
});

it("a setup that is on holds exactly its fields, frozen, and no credential or URL", () => {
  const plain = run({ LEVYRAIL_TSA_AUTH: SECRET });
  expect(Object.keys(plain).sort()).toEqual(["notes", "tsa"]);
  expect(Reflect.ownKeys(plain.tsa ?? {}).sort()).toEqual(["port", "trustAnchorsPem"]);
  expect(Reflect.ownKeys(plain.tsa?.port ?? {}).sort()).toEqual(["length", "name"]); // no field is hung on the port
  expect(Object.isFrozen(plain.tsa)).toBe(true);
  expect(JSON.stringify(plain.notes)).not.toMatch(/s3cr3t|tsa\.example/);
  const withPolicy = run({ LEVYRAIL_TSA_POLICY_OID: "1.3.6.1.4.1.99999.1" });
  expect(Object.keys(withPolicy.tsa ?? {}).sort()).toEqual([
    "policyOid",
    "port",
    "trustAnchorsPem",
  ]);
  expect(withPolicy.tsa?.policyOid).toBe("1.3.6.1.4.1.99999.1");
  expect(Object.keys(run({ LEVYRAIL_TSA_POLICY_OID: "" }).tsa ?? {}).sort()).toEqual([
    "port",
    "trustAnchorsPem",
  ]);
});

describe("the port of a setup that is on", () => {
  let started: FakeTsa | undefined;
  const fake = (): FakeTsa => {
    if (started === undefined) throw new Error("fixture: the authority did not start");
    return started;
  };
  beforeAll(async () => {
    started = await startFakeTsa("/CN=Result test unit");
    started.recorded = new Uint8Array([1, 2, 3]);
  }, 60_000);
  afterAll(async () => {
    await started?.close();
  });

  const portOf = (auth: string | undefined) => {
    const r = tsaSetup(
      {
        LEVYRAIL_TSA_URL: `${fake().url("/recorded")}?q=1`,
        LEVYRAIL_TSA_TRUST: fake().trustPem,
        ...(auth === undefined ? {} : { LEVYRAIL_TSA_AUTH: auth }),
      },
      fake().options,
    );
    if (r.tsa === null) throw new Error("fixture: off");
    return r.tsa.port;
  };

  it.each([[`Bearer ${SECRET}`], [SECRET], ["Basic dXNlcjpwYXNz"]])(
    "posts to the one URL, query included, with the credential %j exactly as given",
    async (auth) => {
      fake().seen.length = 0;
      const answer = await portOf(auth)(new Uint8Array([9, 9]));
      expect(answer).toMatchObject({ kind: "answer", status: 200 });
      expect(answer.kind === "answer" ? [...answer.body] : []).toEqual([1, 2, 3]);
      expect(fake().seen).toHaveLength(1);
      expect(fake().seen[0]?.path).toBe("/recorded");
      expect(fake().seen[0]?.url).toBe("/recorded?q=1");
      expect(fake().seen[0]?.headers.authorization).toBe(auth);
      expect(fake().seen[0]?.headers["content-type"]).toBe("application/timestamp-query");
      expect([...(fake().seen[0]?.body ?? [])]).toEqual([9, 9]);
    },
  );

  it.each([[undefined], [""]])(
    "sends no authorization header when the credential is %j",
    async (auth) => {
      fake().seen.length = 0;
      await portOf(auth)(new Uint8Array([1]));
      expect(fake().seen).toHaveLength(1);
      expect(fake().seen[0]?.headers).not.toHaveProperty("authorization");
    },
  );
});
