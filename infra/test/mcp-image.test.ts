// Install spec §3.0 and §6 step 2 (docs/debut/install-spec.md): the remote MCP service, deployed.
// The image carries the HTTP entry of packages/mcp-server and nothing else of the product: no
// database driver is needed to run it, no app code, no secret. It holds no key and verifies none: it
// forwards the bearer key to the API (packages/mcp-server/src/http.ts), so the Blueprint gives it the
// API address and nothing else. Static checks only (no daemon). Two-tenant data: N/A (configuration
// files); the cross-tenant behaviour of the process itself is tested in packages/mcp-server.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "../..");
const read = (p: string): string => readFileSync(resolve(root, p), "utf8");

const text = read("infra/mcp/Dockerfile");
const instructions = text
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l !== "" && !l.startsWith("#"));
const stages: { name: string; lines: string[] }[] = [];
for (const line of instructions) {
  const from = /^FROM\s+\S+(?:\s+AS\s+(\S+))?$/i.exec(line);
  if (from !== null) stages.push({ name: from[1] ?? "(last)", lines: [] });
  else stages.at(-1)?.lines.push(line);
}
const [install, run] = stages;

describe("infra/mcp/Dockerfile", () => {
  it("has an install stage and a run stage, which is the last one", () => {
    expect(stages.map((s) => s.name)).toEqual(["install", "(last)"]);
  });

  it("installs the production dependencies of the MCP package and tsx, from the lockfile", () => {
    const at = (install?.lines ?? []).findIndex((l) => l.startsWith("RUN pnpm install"));
    expect(install?.lines[at]).toBe(
      'RUN pnpm install --frozen-lockfile --prod --filter "@levyrail/mcp-server..." --filter "@levyrail/infra"',
    );
    expect((JSON.parse(read("packages/mcp-server/package.json")) as { name: string }).name).toBe(
      "@levyrail/mcp-server",
    );
    // tsx comes from the infra package at the version the lockfile resolves, as in the other images
    const infra = JSON.parse(read("infra/package.json")) as {
      dependencies: Record<string, string>;
    };
    const lock = parse(read("pnpm-lock.yaml")) as {
      importers: Record<string, { devDependencies?: Record<string, { version: string }> }>;
    };
    expect(infra.dependencies.tsx).toBe(
      lock.importers["."]?.devDependencies?.tsx?.version.split("(")[0],
    );
    expect(text).not.toMatch(/npm install[^\n]*tsx/);
  });

  it("runs the HTTP entry as the unprivileged user, root owning the code", () => {
    const lines = run?.lines ?? [];
    expect(lines.filter((l) => l.startsWith("USER "))).toEqual(["USER node"]);
    expect(lines.filter((l) => l.startsWith("CMD "))).toEqual([
      'CMD ["node", "--import", "/app/infra/node_modules/tsx/dist/loader.mjs", "packages/mcp-server/src/http-main.ts"]',
    ]);
    expect(lines.findIndex((l) => l.startsWith("CMD "))).toBeGreaterThan(
      lines.findIndex((l) => l.startsWith("USER ")),
    );
    expect(lines).toContain("ENV PATH=/app/infra/node_modules/.bin:$PATH");
    expect(existsSync(resolve(root, "packages/mcp-server/src/http-main.ts"))).toBe(true);
    expect(text).not.toMatch(/--chown/);
  });

  it("copies only from the install stage, and carries no application code", () => {
    const copies = (run?.lines ?? []).filter((l) => l.startsWith("COPY "));
    for (const l of copies) expect(l).toMatch(/^COPY --from=install /);
    const sources = copies.flatMap((l) =>
      l.replace("COPY --from=install ", "").split(/\s+/).slice(0, -1),
    );
    expect(sources.sort()).toEqual(
      [
        "/app/package.json",
        "/app/pnpm-workspace.yaml",
        "/app/tsconfig.base.json",
        "/app/node_modules",
        "/app/packages",
        "/app/infra/package.json",
        "/app/infra/node_modules",
      ].sort(),
    );
    // no app: neither the API, the worker nor the migration job is in this image
    expect(text).not.toMatch(/\/app\/apps\//);
  });

  it("pins the versions the repository pins", () => {
    expect(/^ARG NODE_IMAGE=node:(\d+)-/m.exec(text)?.[1]).toBe(read(".nvmrc").trim());
    const pnpm = /^ARG PNPM_VERSION=(\S+)$/m.exec(text)?.[1];
    const manager = (JSON.parse(read("package.json")) as { packageManager: string }).packageManager;
    expect(`pnpm@${String(pnpm)}`).toBe(manager);
  });

  it("holds no secret, no remote download and no .env", () => {
    const code = stages.flatMap((s) => s.lines).join("\n");
    expect(code).not.toMatch(/^\s*(ARG|ENV)\s+\S*(SECRET|PASSWORD|TOKEN|KEY|URL)\S*/im);
    expect(code).not.toMatch(/^\s*ADD\s/m);
    expect(code).not.toMatch(/--mount=type=secret/);
    expect(code).not.toMatch(/\.env\b(?!\.example)/);
    expect(code).not.toMatch(/NODE_EXTRA_CA_CERTS|LEVYRAIL_DEV_/);
  });
});
