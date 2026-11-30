// ADR-005a §2.5 and issue #286 (the limit of the migration job): the job checks the two configured
// login roles; this lists EVERY member of `levyrail_app` and `levyrail_auth` and refuses
//   - a member that is neither the owner role nor that group's configured login,
//   - the admin option held by anybody but the owner (it lets its holder add members),
//   - a configured login that is not a member of its group,
//   - a group that is itself a member of another role.
// Run it with the runtime URL (catalog reads only):
//
//   DATABASE_URL=<runtime url> LEVYRAIL_OWNER_ROLE=<owner> tsx infra/checks/roles-report.ts
//
// LEVYRAIL_RUNTIME_ROLE and LEVYRAIL_AUTH_RUNTIME_ROLE default to the names of render.yaml. A
// finding names roles, never a password or a setting.
import pg from "pg";
import { isMain } from "../seed/seed.js";

export interface Finding {
  readonly ok: boolean;
  readonly check: string;
  readonly detail: string;
}
export interface ExpectedRoles {
  /** The role the migration job connects as (it holds the admin option on both groups). */
  readonly owner: string;
  /** The runtime pool's login: member of `levyrail_app` only. */
  readonly runtime: string;
  /** The auth pool's login: member of `levyrail_auth` only. */
  readonly auth: string;
}

const GROUPS = ["levyrail_app", "levyrail_auth"] as const;

export async function rolesReport(c: pg.ClientBase, e: ExpectedRoles): Promise<Finding[]> {
  const out: Finding[] = [];
  const add = (ok: boolean, check: string, detail: string) => out.push({ ok, check, detail });
  const rows = await c.query<{ grp: string; member: string; admin: boolean }>(
    `select g.rolname::text as grp, m.rolname::text as member, bool_or(am.admin_option) as admin
       from pg_auth_members am
       join pg_roles g on g.oid = am.roleid
       join pg_roles m on m.oid = am.member
      where g.rolname = any($1::text[]) or m.rolname = any($1::text[])
      group by 1, 2 order by 1, 2`,
    [GROUPS],
  );
  const loginOf = { levyrail_app: e.runtime, levyrail_auth: e.auth } as const;
  for (const r of rows.rows) {
    if ((GROUPS as readonly string[]).includes(r.grp)) {
      const group = r.grp as (typeof GROUPS)[number];
      // A group role as a member of a group is neither the owner nor the login: refused here too.
      if (r.member !== e.owner && r.member !== loginOf[group])
        add(
          false,
          `${group} members`,
          `${r.member} is a member of ${group} but is neither the owner role nor its configured login`,
        );
      else if (r.admin && r.member !== e.owner)
        add(
          false,
          `${group} members`,
          `${r.member} holds the admin option on ${group} (only the owner may)`,
        );
    } else {
      add(
        false,
        `${r.member} membership`,
        `${r.member} is a member of ${r.grp} (a group role must be a member of nothing)`,
      );
    }
  }
  for (const group of GROUPS) {
    const members = rows.rows.filter((r) => r.grp === group);
    if (!members.some((r) => r.member === loginOf[group]))
      add(false, `${group} members`, `${loginOf[group]} is not a member of ${group}`);
    add(
      true,
      `${group} members`,
      members.map((r) => `${r.member}${r.admin ? " (admin option)" : ""}`).join(", ") || "none",
    );
  }
  return out;
}

export async function main(
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ code: number; lines: string[] }> {
  const url = env.DATABASE_URL;
  const owner = env.LEVYRAIL_OWNER_ROLE;
  if (url === undefined || url === "" || owner === undefined || owner === "")
    return {
      code: 2,
      lines: ["roles-report: DATABASE_URL (runtime) and LEVYRAIL_OWNER_ROLE are required"],
    };
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const findings = await rolesReport(client, {
      owner,
      runtime: env.LEVYRAIL_RUNTIME_ROLE ?? "levyrail_runtime",
      auth: env.LEVYRAIL_AUTH_RUNTIME_ROLE ?? "levyrail_auth_runtime",
    });
    const lines = findings.map((f) => `${f.ok ? "ok  " : "FAIL"} ${f.check}: ${f.detail}`);
    const bad = findings.filter((f) => !f.ok).length;
    lines.push(`roles-report: ${bad === 0 ? "ok" : `${String(bad)} finding(s)`}`);
    return { code: bad === 0 ? 0 : 1, lines };
  } finally {
    await client.end();
  }
}

if (isMain(process.argv[1], import.meta.url)) {
  main(process.env)
    .then(({ code, lines }) => {
      for (const l of lines) console.log(l);
      process.exit(code);
    })
    .catch(() => {
      console.error("roles-report: stopped (details withheld)");
      process.exit(1);
    });
}
