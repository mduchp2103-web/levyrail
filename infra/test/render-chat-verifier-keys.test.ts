// render.yaml and the chat verifiers' read keys (ADR-029 §2, ADR-030 §2; docs/runbook/teams.md).
// Configuration only. Two-tenant data: N/A.
// The Discord bot token and user id and the Teams verifier app's client id and secret are read by the worker (the
// bot token and the client secret are SECRETS). Each is declared once on the worker, typed by hand (`sync: false`,
// never a value in git). The Teams pair is on no other service (docs/runbook/teams.md §3). The Discord pair may
// also be on the API once its connect check ships (ADR-029 §2.3), so it is pinned on no service but those two.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface EnvVar {
  key?: string;
  value?: string;
  sync?: boolean;
  generateValue?: boolean;
}
interface Service {
  name: string;
  envVars?: EnvVar[];
}
const KEYS = [
  "LEVYRAIL_DISCORD_BOT_TOKEN",
  "LEVYRAIL_DISCORD_BOT_USER_ID",
  "LEVYRAIL_TEAMS_CLIENT_ID",
  "LEVYRAIL_TEAMS_CLIENT_SECRET",
];
/** The services that may carry a key besides the worker. */
const ALSO = (key: string): string[] =>
  key.startsWith("LEVYRAIL_DISCORD") ? ["levyrail-api"] : [];
const blueprint = parse(
  readFileSync(resolve(import.meta.dirname, "../../render.yaml"), "utf8"),
) as { services: Service[] };
const entries = (service: string, key: string) =>
  (blueprint.services.find((s) => s.name === service)?.envVars ?? []).filter((v) => v.key === key);

describe("the Discord and Teams verifier keys", () => {
  it.each(KEYS)("%s is on the worker once and on no service it does not belong on", (key) => {
    expect(entries("levyrail-worker", key)).toHaveLength(1);
    for (const s of blueprint.services)
      if (s.name !== "levyrail-worker" && !ALSO(key).includes(s.name))
        expect(entries(s.name, key), s.name).toEqual([]);
  });

  it.each(KEYS)("%s is typed by hand: no value in git, not generated, not synced", (key) => {
    const e = entries("levyrail-worker", key)[0];
    expect(e?.sync).toBe(false);
    expect(e?.value).toBeUndefined();
    expect(e?.generateValue).toBeUndefined();
  });
});
