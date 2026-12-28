// ADR-005a §2.5, ADR-015 §2.5 and issue #286 (the limit of the migration job): the job checks the
// configured login roles; this lists EVERY member of `levyrail_app`, `levyrail_auth` and (once a
// migration has created them) `levyrail_worker` and `levyrail_owner_read`, and refuses
//   - a member that is neither the owner role nor that group's configured login,
//   - the admin option held by anybody but the owner (it lets its holder add members),
//   - a configured login that is not a member of its group,
//   - a group that is itself a member of another role.
// Run it as a Job on the API (the runtime URL is in its environment), or as the last step of the
// release job, which holds the owner's URL (the owner is then the role it connects as):
//
//   LEVYRAIL_OWNER_ROLE=<owner> tsx infra/checks/roles-report.ts     (with DATABASE_URL)
//   tsx infra/checks/roles-report.ts                                 (with MIGRATION_DATABASE_URL)
//
// LEVYRAIL_RUNTIME_ROLE defaults to the name in render.yaml; LEVYRAIL_AUTH_RUNTIME_ROLE defaults like the
// migration step does: unset, it is `levyrail_auth_runtime` when LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD is set and
// "not configured" otherwise (only the owner may then be in levyrail_auth). LEVYRAIL_WORKER_RUNTIME_ROLE
// likewise (ADR-015, default `levyrail_worker_runtime` with its _PASSWORD): the worker's login, member of
// `levyrail_worker` only; LEVYRAIL_OWNER_READ_RUNTIME_ROLE likewise (ADR-005 §18, default
// `levyrail_owner_read_runtime` with its _PASSWORD): the owner page's login. The group `levyrail_worker` is itself a member of `levyrail_app` (it
// inherits the tenant privileges there) and is the only group that may be; the worker's login
// then reaches `levyrail_app` through it, and nobody else may. A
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
  /** The auth pool's login: member of `levyrail_auth` only. Absent: the sign-in pool does not exist yet. */
  readonly auth?: string | undefined;
  /** The worker's login: member of `levyrail_worker` only. Absent: not configured (or no group yet). */
  readonly worker?: string | undefined;
  /** The owner page's login: member of `levyrail_owner_read` only. Absent: the page is off. */
  readonly ownerRead?: string | undefined;
}

const GROUPS = ["levyrail_app", "levyrail_auth", "levyrail_worker", "levyrail_owner_read"] as const;
type Group = (typeof GROUPS)[number];
const NAMES: Record<Group, string> = {
  levyrail_app: "runtime",
  levyrail_auth: "auth",
  levyrail_worker: "worker",
  levyrail_owner_read: "owner page",
};
const WORKER_GROUP = "levyrail_worker";

export async function rolesReport(c: pg.ClientBase, e: ExpectedRoles): Promise<Finding[]> {
  const out: Finding[] = [];
  const add = (ok: boolean, check: string, detail: string) => out.push({ ok, check, detail });
  const present = new Set(
    (
      await c.query<{ rolname: string }>(
        "select rolname::text from pg_roles where rolname = any($1::text[])",
        [GROUPS],
      )
    ).rows.map((r) => r.rolname),
  );
  const rows = await c.query<{ grp: string; member: string; admin: boolean }>(
    `select g.rolname::text as grp, m.rolname::text as member, bool_or(am.admin_option) as admin
       from pg_auth_members am
       join pg_roles g on g.oid = am.roleid
       join pg_roles m on m.oid = am.member
      where g.rolname = any($1::text[]) or m.rolname = any($1::text[])
      group by 1, 2 order by 1, 2`,
    [GROUPS],
  );
  const loginOf: Record<Group, string | undefined> = {
    levyrail_app: e.runtime,
    levyrail_auth: e.auth,
    levyrail_worker: e.worker,
    levyrail_owner_read: e.ownerRead,
  };
  // Besides the owner and the group's own login: the one group that is a member of `levyrail_app`
  // (ADR-015 §2.2), and, reaching it through that group, the worker's login.
  const mayBeMember = (group: Group, member: string): boolean =>
    member === e.owner ||
    member === loginOf[group] ||
    (group === "levyrail_app" && member === WORKER_GROUP);
  const mayReach = (group: Group, member: string): boolean =>
    mayBeMember(group, member) ||
    (group === "levyrail_app" && e.worker !== undefined && member === e.worker);
  for (const r of rows.rows) {
    if ((GROUPS as readonly string[]).includes(r.grp)) {
      const group = r.grp as Group;
      // A group role as a member of a group is neither the owner nor the login: refused here too
      // (`levyrail_worker` in `levyrail_app` is the one exception, ADR-015 §2.2).
      if (!mayBeMember(group, r.member))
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
  // Whoever is a member of a member reaches the group by SET ROLE or inheritance: follow the
  // memberships to the end. Only the owner and the group's own login may be on the way in.
  const reach = await c.query<{ grp: string; member: string; via: string }>(
    `with recursive reach(grp, member, via) as (
       select am.roleid, am.member, am.member from pg_auth_members am
        where am.roleid in (select oid from pg_roles where rolname = any($1::text[]))
       union
       select r.grp, am.member, r.via from reach r join pg_auth_members am on am.roleid = r.member
     )
     select g.rolname::text as grp, m.rolname::text as member, min(v.rolname::text) as via
       from reach r
       join pg_roles g on g.oid = r.grp
       join pg_roles m on m.oid = r.member
       join pg_roles v on v.oid = r.via
      where m.oid <> r.via
      group by 1, 2 order by 1, 2`,
    [GROUPS],
  );
  for (const r of reach.rows) {
    const group = r.grp as Group;
    if (!mayReach(group, r.member))
      add(
        false,
        `${group} members`,
        `${r.member} can reach ${group} through ${r.via} (a member of a member can SET ROLE to it)`,
      );
  }

  // The logins are members of their own group and of nothing else (ADR-005a §2.4, §2.5): not of the
  // owner, not of a predefined role, not of the other login.
  const logins = await c.query<{ member: string; role: string }>(
    `select m.rolname::text as member, g.rolname::text as role
       from pg_auth_members am
       join pg_roles m on m.oid = am.member
       join pg_roles g on g.oid = am.roleid
      where m.rolname = any($1::text[]) order by 1, 2`,
    [
      [
        e.runtime,
        ...(e.auth === undefined ? [] : [e.auth]),
        ...(e.worker === undefined ? [] : [e.worker]),
        ...(e.ownerRead === undefined ? [] : [e.ownerRead]),
      ],
    ],
  );
  for (const r of logins.rows) {
    const own = GROUPS.find((g) => loginOf[g] === r.member);
    if (r.role !== own && !(GROUPS as readonly string[]).includes(r.role))
      add(
        false,
        `${r.member} membership`,
        `${r.member} is a member of ${r.role} (a login is a member of its own group and of nothing else)`,
      );
  }

  for (const group of GROUPS) {
    // A group is made by a migration (ADR-015, ADR-005 §18): before it, there is nothing to list.
    if (!present.has(group)) {
      add(true, `${group} members`, "the group does not exist yet");
      continue;
    }
    const members = rows.rows.filter((r) => r.grp === group);
    const login = loginOf[group];
    if (login === undefined)
      add(
        true,
        `${group} members`,
        `${NAMES[group]} login not configured: only the owner may be a member`,
      );
    else if (!members.some((r) => r.member === login))
      add(false, `${group} members`, `${login} is not a member of ${group}`);
    add(
      true,
      `${group} members`,
      members.map((r) => `${r.member}${r.admin ? " (admin option)" : ""}`).join(", ") || "none",
    );
  }
  return out;
}

/**
 * The names of the auth and worker logins the report expects. The same default as the migration
 * step (`apps/migrate/src/config.ts`): a name given in the environment wins; unset, the login is
 * the default name when its password is a non-empty string (the job then creates it, and it refuses
 * an empty password and creates nothing), and not configured otherwise. Without this a service
 * that has the password but not the name is reported as having no login while the migration
 * created one (staging, cb47acb8). One difference stays, on purpose: a name set to "" is refused
 * by the job and read here as "not configured", which accepts only the owner (the stricter
 * outcome).
 */
export function loginRoleNames(env: Readonly<Record<string, string | undefined>>): {
  readonly auth: string | undefined;
  readonly worker: string | undefined;
  readonly ownerRead: string | undefined;
} {
  const pick = (name: string | undefined, password: string | undefined, fallback: string) =>
    name === ""
      ? undefined
      : (name ?? (password === undefined || password === "" ? undefined : fallback));
  return {
    auth: pick(
      env.LEVYRAIL_AUTH_RUNTIME_ROLE,
      env.LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD,
      "levyrail_auth_runtime",
    ),
    worker: pick(
      env.LEVYRAIL_WORKER_RUNTIME_ROLE,
      env.LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD,
      "levyrail_worker_runtime",
    ),
    ownerRead: pick(
      env.LEVYRAIL_OWNER_READ_RUNTIME_ROLE,
      env.LEVYRAIL_OWNER_READ_RUNTIME_ROLE_PASSWORD,
      "levyrail_owner_read_runtime",
    ),
  };
}

export async function main(
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ code: number; lines: string[] }> {
  // Two ways to run it, never both: as a Job on the API with the runtime URL and the owner's name
  // given, or as the last step of the release job (MIGRATION_DATABASE_URL), where the owner is the
  // role the connection logs in as. The catalog is all it reads.
  const runtimeUrl = env.DATABASE_URL ?? "";
  const jobUrl = env.MIGRATION_DATABASE_URL ?? "";
  const ownerName = env.LEVYRAIL_OWNER_ROLE ?? "";
  if ((runtimeUrl !== "") === (jobUrl !== ""))
    return {
      code: 2,
      lines: [
        "roles-report: set DATABASE_URL (with LEVYRAIL_OWNER_ROLE) or MIGRATION_DATABASE_URL, not both",
      ],
    };
  if (runtimeUrl !== "" && ownerName === "")
    return { code: 2, lines: ["roles-report: LEVYRAIL_OWNER_ROLE is required with DATABASE_URL"] };
  const client = new pg.Client({ connectionString: runtimeUrl !== "" ? runtimeUrl : jobUrl });
  client.on("error", () => undefined); // a dropped connection fails the pending query, which is reported
  await client.connect();
  try {
    const owner =
      runtimeUrl !== ""
        ? ownerName
        : ((await client.query<{ u: string }>("select current_user::text as u")).rows[0]?.u ?? "");
    const findings = await rolesReport(client, {
      owner,
      runtime: env.LEVYRAIL_RUNTIME_ROLE ?? "levyrail_runtime",
      ...loginRoleNames(env),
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
