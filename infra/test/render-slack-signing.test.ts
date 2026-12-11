// POST /internal/chat/slack (Slack's Events and Interactivity URL) is answered only when the API has
// LEVYRAIL_SLACK_SIGNING_SECRET; without it the route does not exist and Slack's URL verification
// fails. So render.yaml declares it as a typed secret on the API, and on no other service.
// Two-tenant data: N/A (configuration only). No network: nothing here connects.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface EnvVar {
  key: string;
  value?: string;
  sync?: boolean;
}
const root = resolve(import.meta.dirname, "../..");
const blueprint = parse(readFileSync(resolve(root, "render.yaml"), "utf8")) as {
  services: { name: string; envVars?: EnvVar[] }[];
};
const KEY = "LEVYRAIL_SLACK_SIGNING_SECRET";

describe("render.yaml and the Slack signing secret", () => {
  it("is a typed secret on the API (never a value in the file)", () => {
    const api = blueprint.services.find((s) => s.name === "levyrail-api")?.envVars ?? [];
    expect(api.find((v) => v.key === KEY)).toEqual({ key: KEY, sync: false });
  });

  it("is on no other service", () => {
    for (const s of blueprint.services)
      if (s.name !== "levyrail-api")
        expect([s.name, (s.envVars ?? []).map((v) => v.key)]).toEqual([
          s.name,
          expect.not.arrayContaining([KEY]),
        ]);
  });

  it("the API's Slack app credentials are declared next to it (one app, three values)", () => {
    const api = (blueprint.services.find((s) => s.name === "levyrail-api")?.envVars ?? []).map(
      (v) => v.key,
    );
    for (const k of ["LEVYRAIL_SLACK_CLIENT_ID", "LEVYRAIL_SLACK_CLIENT_SECRET", KEY])
      expect(api).toContain(k);
  });
});
