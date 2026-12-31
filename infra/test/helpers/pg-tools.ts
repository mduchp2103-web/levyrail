// The backup scripts need a pg_dump and a pg_restore of the server's major version. A machine whose
// own tools are another version (the CI runner) can still have the server's image: two small
// scripts then run the tools from it, so the real scripts run as they are. Nothing is pulled.
import { spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const majorOf = (text: string | undefined, pattern: RegExp) => pattern.exec(text ?? "")?.[1];

export interface PgTools {
  /** In front of PATH for the scripts; empty when the machine's own tools fit. */
  readonly path: string;
  /** Why the scripts cannot run here, or undefined when they can. */
  readonly missing: string | undefined;
}

/** `connection`: the libpq variables of the server. `dir`: a directory of the caller's own. */
export function pgTools(connection: Record<string, string>, dir: string): PgTools {
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? dir };
  const run = (cmd: string, args: string[], extra: Record<string, string> = {}) =>
    spawnSync(cmd, args, { encoding: "utf8", env: { ...env, ...extra } });
  const server = majorOf(
    run("psql", ["-XAt", "-c", "show server_version"], connection).stdout,
    /^(\d+)/,
  );
  if (server === undefined) return { path: "", missing: "psql did not reach the server" };
  const own = ["pg_dump", "pg_restore"].map((t) =>
    majorOf(run(t, ["--version"]).stdout, /(\d+)\./),
  );
  if (own.every((v) => v === server)) return { path: "", missing: undefined };
  const image = `postgres:${server}`;
  if (run("docker", ["image", "inspect", image]).status !== 0)
    return {
      path: "",
      missing: `pg_dump and pg_restore are ${own.map((v) => v ?? "absent").join(" and ")}, the server is ${server}, and there is no local image ${image}`,
    };
  for (const tool of ["pg_dump", "pg_restore"]) {
    const file = join(dir, tool);
    // Archives go through stdin and stdout, as the scripts do; the values of PG* are inherited and
    // never stand on the command line.
    writeFileSync(
      file,
      `#!/bin/sh\nexec docker run --rm -i --network host -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGDATABASE ${image} ${tool} "$@"\n`,
    );
    chmodSync(file, 0o755);
  }
  return { path: `${dir}:`, missing: undefined };
}
