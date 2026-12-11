// Install spec §3.0 and §6 step 2 (docs/debut/install-spec.md): what render.yaml gives the remote
// MCP service. It is a public door that receives bearer keys, so the Blueprint gives it the least:
// the API address and nothing else, no database, no key, no secret. Two-tenant data: N/A (config).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { HEALTH_PATH, loadHttpConfig } from "../../packages/mcp-server/src/http.js";

const root = resolve(import.meta.dirname, "../..");
interface EnvVar {
  key?: string;
  value?: string;
  sync?: boolean;
  generateValue?: boolean;
  fromDatabase?: unknown;
}
interface Service {
  name: string;
  type: string;
  runtime?: string;
  region?: string;
  plan?: string;
  dockerfilePath?: string;
  dockerContext?: string;
  dockerCommand?: string;
  healthCheckPath?: string;
  autoDeployTrigger?: string;
  envVars?: EnvVar[];
}
const blueprint = parse(readFileSync(resolve(root, "render.yaml"), "utf8"), { merge: true }) as {
  services: Service[];
};
const mcp = blueprint.services.find((s) => s.name === "levyrail-mcp");
const vars = mcp?.envVars ?? [];

describe("levyrail-mcp in render.yaml", () => {
  it("is a Docker web service built from its own Dockerfile, in Frankfurt, deployed on purpose", () => {
    expect(mcp).toMatchObject({
      type: "web",
      runtime: "docker",
      region: "frankfurt",
      plan: "starter",
      dockerfilePath: "./infra/mcp/Dockerfile",
      dockerContext: ".",
      autoDeployTrigger: "off",
    });
    // the image's CMD runs the entry; a command here would only add a place for quoting mistakes
    expect(mcp?.dockerCommand).toBeUndefined();
  });

  it("gives an open request time to finish when the service is replaced", () => {
    expect((mcp as { maxShutdownDelaySeconds?: number } | undefined)?.maxShutdownDelaySeconds).toBe(
      30,
    );
  });

  it("is health-checked on the path the process answers without a key", () => {
    expect(mcp?.healthCheckPath).toBe(HEALTH_PATH);
  });

  it("holds the API address and no secret, no database and no key", () => {
    expect(vars.map((v) => v.key)).toEqual(["LEVYRAIL_API_URL", "LEVYRAIL_MCP_TRUSTED_PROXY_HOPS"]);
    // entered by hand (the address exists only once the API has its domain), never a literal here
    expect(vars[0]).toEqual({ key: "LEVYRAIL_API_URL", sync: false });
    expect(vars[1]).toEqual({ key: "LEVYRAIL_MCP_TRUSTED_PROXY_HOPS", value: "2" });
  });

  it("accepts the environment it is given: only the address is needed, no browser origin is allowed", () => {
    const config = loadHttpConfig({ LEVYRAIL_API_URL: "https://api.example.com", PORT: "10000" });
    expect(config.baseUrl).toBe("https://api.example.com");
    expect(config.allowedOrigins).toEqual([]);
    expect(vars.map((v) => v.key)).not.toContain("LEVYRAIL_MCP_ALLOWED_ORIGINS");
  });
});
