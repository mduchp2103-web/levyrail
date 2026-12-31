// ADR-038 §2.7: the worker process runs the lane of the public checks, on for the exact value of its
// switch only. Off, it asks the database to end what waits and claims nothing to read.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { publicCheckLane } from "../src/main.js";

const claims = async (env: Record<string, string>) => {
  const asked: string[] = [];
  const execute = (q: unknown) => {
    asked.push(JSON.stringify(q));
    return Promise.resolve({ rows: [] });
  };
  await publicCheckLane(env).run({ execute } as never, () => false);
  return asked.filter((q) => q.includes("claim_public_check"));
};

it("is off with no configuration and with any other value", async () => {
  for (const env of [{}, { LEVYRAIL_PUBLIC_CHECK: "true" }, { LEVYRAIL_PUBLIC_CHECK: "off" }]) {
    const asked = await claims(env);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("false");
  }
});

it("is on for the exact value: both lanes ask for work", async () => {
  const asked = await claims({ LEVYRAIL_PUBLIC_CHECK: "on" });
  expect(asked).toHaveLength(2);
  for (const q of asked) expect(q).toContain("true");
});

it("the process hands that setting to the loop", () => {
  const src = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  expect(src).toMatch(/^\s*publicChecks: publicCheckLane\(env\),/m);
});
