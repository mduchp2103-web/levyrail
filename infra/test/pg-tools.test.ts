// The restore drill's tools (helpers/pg-tools.ts): the machine's own when they fit the server, those
// of the server's image otherwise, and a reason when there is neither. psql, pg_dump, pg_restore and
// docker are stand-ins here. Two-tenant data: N/A (no database).
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pgTools } from "./helpers/pg-tools.js";

let work = "";
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "levyrail-pgtools-"));
  mkdirSync(join(work, "machine"));
  mkdirSync(join(work, "bin"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(work, { recursive: true, force: true });
});
/** A machine: its psql says `server`, its own tools are `own`, and docker has `image` or none. */
function machine(server: string, own: string, image?: string) {
  const put = (name: string, body: string) => {
    writeFileSync(join(work, "machine", name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(work, "machine", name), 0o755);
  };
  put("psql", `echo "${server}"`);
  put("pg_dump", `echo "pg_dump (PostgreSQL) ${own}"`);
  put("pg_restore", `echo "pg_restore (PostgreSQL) ${own}"`);
  put("docker", `[ "$1" = image ] && { [ "$3" = "${image ?? ""}" ]; exit; }\necho "$@"; cat`);
  vi.stubEnv("PATH", `${join(work, "machine")}:/usr/bin:/bin`);
}
const tools = () => pgTools({ PGPASSWORD: "canary" }, join(work, "bin"));

it("uses the machine's own tools when they are the server's major version", () => {
  machine("17.10 (Debian 17.10-1)", "17.2");
  expect(tools()).toEqual({ path: "", missing: undefined });
  expect(readdirSync(join(work, "bin"))).toEqual([]);
});

it("runs the tools of the server's image otherwise, with stdin and no value on the command line", () => {
  machine("17.10", "16.14", "postgres:17");
  expect(tools()).toEqual({ path: `${join(work, "bin")}:`, missing: undefined });
  const out = spawnSync(join(work, "bin", "pg_restore"), ["--dbname=x y", "--no-owner"], {
    encoding: "utf8",
    input: "archive bytes",
    env: { PATH: process.env.PATH ?? "", PGPASSWORD: "canary" },
  });
  expect(out.stdout).toMatch(/^run --rm -i --network host .*postgres:17 pg_restore --dbname=x y/);
  expect(out.stdout).toContain("archive bytes");
  expect(out.stdout).not.toContain("canary");
});

it("says why when there is neither, or no server", () => {
  machine("17.10", "16.14");
  expect(tools().missing).toBe(
    "pg_dump and pg_restore are 16 and 16, the server is 17, and there is no local image postgres:17",
  );
  machine("", "17.2");
  expect(tools().missing).toBe("psql did not reach the server");
});
