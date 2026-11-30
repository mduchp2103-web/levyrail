// Demo seed (docs/lev-005/deploy-spec.md §5): the internal demo client EuroVN and a sample workspace,
// created idempotently from infra/seed/demo.json. Runs as the OWNER role (it creates organisations,
// which no runtime role may), in one transaction, and only ever INSERTs: a re-run changes nothing,
// and a draft that a workflow already holds is never freed. Row ids are derived from the manifest
// keys (UUID v5), so the same manifest gives the same ids in every environment and a conflict on the
// id means "already there". The manifest holds structure only; a site's address and draft ids come
// from the environment variables it names, a site without them is skipped. No credential is ever
// stored: `credential_ref` is the name of a server-side secret (the worker's LEVYRAIL_CRED_<REF>).
//
// What the seed will not do, on purpose: change a row (a name, a budget, an address) or move a site.
// The manifest's keys are therefore immutable, and its values apply on first creation only; changing
// a site's address after it was seeded is refused with a message, because `cms_sites` is append-only
// and a second row for one WordPress site would hand the same post to two workflows.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RuntimeEnvError, checkRuntimeEnv } from "@levyrail/contracts";
import pg from "pg";

export class SeedError extends Error {
  override readonly name = "SeedError";
}

export interface SiteSpec {
  readonly key: string;
  readonly urlEnv: string;
  readonly draftsEnv: string;
  readonly credentialRef: string;
}
export interface TenantSpec {
  readonly key: string;
  readonly account: { readonly name: string };
  readonly client: { readonly name: string };
  readonly users: readonly { readonly key: string; readonly displayName: string }[];
  readonly agents: readonly string[];
  /** Money as a decimal string of micro-units (rule 1: never a JS number). */
  readonly budget: { readonly currency: string; readonly limitMicros: string };
  readonly sites: readonly SiteSpec[];
}
export interface Manifest {
  readonly version: 1;
  readonly tenants: readonly TenantSpec[];
}
type Env = Readonly<Record<string, string | undefined>>;

const KEY = /^[a-z][a-z0-9-]{0,31}$/;
const AGENT_NAME = /^[a-z][a-z0-9-]{0,62}$/;
const CREDENTIAL_REF = /^[A-Z0-9_]{1,64}$/; // the worker's own rule (apps/worker credentials.ts)
const ENV_NAME = /^LEVYRAIL_[A-Z0-9_]{1,60}$/;
const POST_ID = /^[1-9][0-9]{0,15}$/;
const MAX_POST_ID = BigInt(Number.MAX_SAFE_INTEGER); // the worker refuses a larger id (invalid_post_id)
const MAX_DRAFTS = 1000;
const HTTPS_URL = /^https:\/\/[^/?#\s]+(\/[^?#\s]*)?$/; // the cms_sites_base_url_https check
const NAMESPACE = "5b0c8f1e-3a6d-4c8e-9a52-7d1f0e2b4a6c"; // fixed: ids must not change between runs

/** RFC 4122 UUID version 5. */
export function uuidV5(name: string, namespace = NAMESPACE): string {
  const hash = createHash("sha1")
    .update(Buffer.from(namespace.replaceAll("-", ""), "hex"))
    .update(name, "utf8")
    .digest();
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function fail(path: string, what: string): never {
  throw new SeedError(`manifest ${path}: ${what}`);
}
const obj = (v: unknown, path: string): Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(path, "an object");
  return v as Record<string, unknown>;
};
const list = (v: unknown, path: string): unknown[] => {
  if (!Array.isArray(v)) fail(path, "an array");
  return v as unknown[];
};
const hasControl = (v: string): boolean => {
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
};
/** A short, printable, single-line text: names end up in logs and on screens. */
const text = (v: unknown, path: string, max = 120): string => {
  if (typeof v !== "string" || v.trim() !== v || v === "" || v.length > max || hasControl(v))
    fail(path, "a non-empty single-line string without surrounding spaces");
  return v;
};

export function parseManifest(source: string): Manifest {
  let doc: unknown;
  try {
    doc = JSON.parse(source);
  } catch {
    throw new SeedError("manifest is not JSON");
  }
  const root = obj(doc, "");
  if (root.version !== 1) fail("version", "1");
  const tenantKeys = new Set<string>();
  // External resources are never shared: not between tenants, not twice in one.
  const unique = new Map<string, string>();
  const claim = (kind: string, value: string, path: string) => {
    const owner = `${kind}:${value}`;
    if (unique.has(owner))
      fail(path, `${kind} ${value} is already used at ${unique.get(owner) ?? "?"}`);
    unique.set(owner, path);
  };
  const tenants = list(root.tenants, "tenants").map((raw, i): TenantSpec => {
    const t = obj(raw, `tenants[${String(i)}]`);
    const at = `tenants[${String(i)}]`;
    const key = text(t.key, `${at}.key`, 32);
    if (!KEY.test(key) || tenantKeys.has(key)) fail(`${at}.key`, "a unique lower-case key");
    tenantKeys.add(key);
    const budget = obj(t.budget, `${at}.budget`);
    const currency = text(budget.currency, `${at}.budget.currency`, 3);
    const micros = text(budget.limitMicros, `${at}.budget.limitMicros`, 30);
    if (!/^[A-Z]{3}$/.test(currency)) fail(`${at}.budget.currency`, "a three-letter code");
    if (!/^(0|[1-9][0-9]{0,29})$/.test(micros))
      fail(`${at}.budget.limitMicros`, "whole micro-units");
    const siteKeys = new Set<string>();
    const agents = new Set<string>();
    return {
      key,
      account: { name: text(obj(t.account, `${at}.account`).name, `${at}.account.name`) },
      client: { name: text(obj(t.client, `${at}.client`).name, `${at}.client.name`) },
      users: list(t.users, `${at}.users`).map((u, j) => {
        const user = obj(u, `${at}.users[${String(j)}]`);
        const k = text(user.key, `${at}.users[${String(j)}].key`, 32);
        if (!KEY.test(k)) fail(`${at}.users[${String(j)}].key`, "a lower-case key");
        return {
          key: k,
          displayName: text(user.displayName, `${at}.users[${String(j)}].displayName`),
        };
      }),
      agents: list(t.agents, `${at}.agents`).map((a, j) => {
        const name = text(a, `${at}.agents[${String(j)}]`, 63);
        if (!AGENT_NAME.test(name) || agents.has(name))
          fail(`${at}.agents[${String(j)}]`, "a unique lower-case name");
        agents.add(name);
        return name;
      }),
      budget: { currency, limitMicros: micros },
      sites: list(t.sites, `${at}.sites`).map((s, j): SiteSpec => {
        const sat = `${at}.sites[${String(j)}]`;
        const site = obj(s, sat);
        const k = text(site.key, `${sat}.key`, 32);
        const urlEnv = text(site.urlEnv, `${sat}.urlEnv`, 64);
        const draftsEnv = text(site.draftsEnv, `${sat}.draftsEnv`, 64);
        const credentialRef = text(site.credentialRef, `${sat}.credentialRef`, 64);
        if (!KEY.test(k) || siteKeys.has(k)) fail(`${sat}.key`, "a unique lower-case key");
        siteKeys.add(k);
        if (!ENV_NAME.test(urlEnv) || !ENV_NAME.test(draftsEnv) || urlEnv === draftsEnv)
          fail(sat, "two different LEVYRAIL_* variable names");
        if (!CREDENTIAL_REF.test(credentialRef)) fail(`${sat}.credentialRef`, "[A-Z0-9_]{1,64}");
        claim("credentialRef", credentialRef, `${sat}.credentialRef`);
        claim("variable", urlEnv, `${sat}.urlEnv`);
        claim("variable", draftsEnv, `${sat}.draftsEnv`);
        return { key: k, urlEnv, draftsEnv, credentialRef };
      }),
    };
  });
  return { version: 1, tenants };
}

/**
 * One address for one site. The database only asks for `https://host/path`, so it would store
 * `https://user:pw@host` (a credential in a column that is not one, rule 10) and every spelling of
 * the same site (`HOST`, `host:443`, a trailing slash) as another row, each with its own pool of the
 * same posts. The seed refuses what it cannot make canonical and stores the canonical form:
 * lower-case host, no default port, no trailing slash.
 */
export function normalizeSiteUrl(raw: string, variable: string): string {
  const bad = (): never => {
    throw new SeedError(
      `${variable} must be an https URL without credentials, query, fragment, percent-encoded host or dot segments`,
    );
  };
  if (!HTTPS_URL.test(raw) || raw.includes("@") || raw.includes("\\")) return bad();
  const afterScheme = raw.slice("https://".length);
  const slash = afterScheme.indexOf("/");
  const authority = slash === -1 ? afterScheme : afterScheme.slice(0, slash);
  const rawPath = slash === -1 ? "" : afterScheme.slice(slash);
  if (authority.includes("%") || /%2e/i.test(rawPath)) return bad();
  if (rawPath.split("/").some((segment) => segment === "." || segment === "..")) return bad();
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return bad();
  }
  if (
    u.protocol !== "https:" ||
    u.username !== "" ||
    u.password !== "" ||
    u.search !== "" ||
    u.hash !== ""
  )
    return bad();
  const normalized = `https://${u.host}${u.pathname.replace(/\/+$/, "")}`;
  return HTTPS_URL.test(normalized) ? normalized : bad();
}

export interface SeedReport {
  /** Rows this run inserted, by table; a second run reports zero everywhere. */
  readonly created: Readonly<Record<string, number>>;
  /** Sites skipped for want of their environment variables. */
  readonly skippedSites: readonly string[];
}

/**
 * "Not configured yet": absent, empty or the word `unset`. Render asks for every `sync: false`
 * variable when the Blueprint is created; the operator who has no blog yet types `unset`, and the
 * release (migrations first) must not fail because of it.
 */
const isUnset = (v: string): boolean => v.trim() === "" || v.trim().toLowerCase() === "unset";

/** One site's draft list: comma separated post ids, each a positive integer the worker can use. */
function drafts(env: Env, spec: SiteSpec): string[] {
  const raw = env[spec.draftsEnv];
  if (raw === undefined || isUnset(raw)) return [];
  const ids = raw.split(",").map((s) => s.trim());
  const ok =
    ids.length <= MAX_DRAFTS &&
    ids.every((id) => POST_ID.test(id) && BigInt(id) <= MAX_POST_ID) &&
    new Set(ids).size === ids.length;
  if (!ok)
    throw new SeedError(
      `${spec.draftsEnv} must be at most ${String(MAX_DRAFTS)} distinct post ids, each a positive integer up to 2^53-1, comma separated`,
    );
  return ids;
}

/** What a database error may say: its code and the constraint, never a value (rule 10). */
function sqlState(e: unknown): { code: string; constraint: string } | undefined {
  const x = e as { code?: unknown; constraint?: unknown } | null;
  return typeof x?.code === "string" && /^[0-9A-Z]{5}$/.test(x.code)
    ? { code: x.code, constraint: typeof x.constraint === "string" ? x.constraint : "-" }
    : undefined;
}

export async function seed(
  client: pg.ClientBase,
  manifest: Manifest,
  env: Env,
): Promise<SeedReport> {
  const created: Record<string, number> = {};
  const skippedSites: string[] = [];
  // Conflict on the id means "already seeded". Any OTHER unique violation (the same name or address
  // under another manifest key) is a mistake in the manifest and is reported as one.
  const insert = async (what: string, table: string, sql: string, params: unknown[]) => {
    try {
      const r = await client.query(`${sql} on conflict (id) do nothing`, params);
      created[table] = (created[table] ?? 0) + (r.rowCount ?? 0);
    } catch (e) {
      if (sqlState(e)?.code === "23505")
        throw new SeedError(
          `${what}: another row of ${table} already has the same natural key (${sqlState(e)?.constraint ?? "-"}); manifest keys are immutable and a key must not be renamed or reused`,
        );
      throw e;
    }
  };
  // Draft ids per site are validated before anything is inserted, also for a site that is skipped.
  const draftLists = new Map<string, string[]>();
  for (const t of manifest.tenants)
    for (const s of t.sites) draftLists.set(`${t.key}/${s.key}`, drafts(env, s));
  await client.query("begin");
  try {
    // One seed at a time, and not while a migration runs (both are released at COMMIT or ROLLBACK).
    await client.query("set local lock_timeout = '30s'");
    await client.query("set local statement_timeout = '120s'");
    await client.query("select pg_advisory_xact_lock(hashtext('levyrail.migrate'))");
    await client.query("select pg_advisory_xact_lock(hashtext('levyrail.seed'))");
    for (const t of manifest.tenants) {
      const account = uuidV5(`${t.key}/account`);
      const org = uuidV5(`${t.key}/client`);
      await insert(
        `${t.key}/account`,
        "organizations",
        "insert into organizations (id, kind, parent_org_id, name) values ($1, 'platform', null, $2)",
        [account, t.account.name],
      );
      await insert(
        `${t.key}/client`,
        "organizations",
        "insert into organizations (id, kind, parent_org_id, name) values ($1, 'seller', $2, $3)",
        [org, account, t.client.name],
      );
      for (const u of t.users)
        await insert(
          `${t.key}/user/${u.key}`,
          "users",
          "insert into users (id, org_id, display_name) values ($1, $2, $3)",
          [uuidV5(`${t.key}/user/${u.key}`), org, u.displayName],
        );
      for (const name of t.agents)
        await insert(
          `${t.key}/agent/${name}`,
          "action_agents",
          "insert into action_agents (id, org_id, name) values ($1, $2, $3)",
          [uuidV5(`${t.key}/agent/${name}`), org, name],
        );
      await insert(
        `${t.key}/budget`,
        "budgets",
        "insert into budgets (id, org_id, currency, limit_micros, period) values ($1, $2, $3, $4, 'month')",
        [
          uuidV5(`${t.key}/budget/${t.budget.currency}`),
          org,
          t.budget.currency,
          t.budget.limitMicros,
        ],
      );
      for (const s of t.sites) {
        const raw = env[s.urlEnv];
        if (raw === undefined || isUnset(raw)) {
          skippedSites.push(`${t.key}/${s.key}`);
          continue;
        }
        const url = normalizeSiteUrl(raw, s.urlEnv);
        // The id comes from the manifest keys, not from the address: an address that changes later
        // must not become a second site for the same WordPress (append-only table: it cannot move).
        const site = uuidV5(`${t.key}/site/${s.key}`);
        const there = await client.query<{ base_url: string }>(
          "select base_url from cms_sites where id = $1",
          [site],
        );
        const existing = there.rows[0]?.base_url;
        if (existing !== undefined && existing !== url)
          throw new SeedError(
            `${s.urlEnv} differs from the address already seeded for ${t.key}/${s.key}: the seed never moves a site (change it by hand, deliberately)`,
          );
        await insert(
          `${t.key}/site/${s.key}`,
          "cms_sites",
          "insert into cms_sites (id, org_id, kind, base_url, credential_ref) values ($1, $2, 'wordpress', $3, $4)",
          [site, org, url, s.credentialRef],
        );
        // Only INSERT: a draft a workflow already holds keeps its assignment.
        for (const post of draftLists.get(`${t.key}/${s.key}`) ?? [])
          await insert(
            `${t.key}/site/${s.key}/draft/${post}`,
            "cms_drafts",
            "insert into cms_drafts (id, org_id, site_id, post_id) values ($1, $2, $3, $4)",
            [uuidV5(`${site}/draft/${post}`), org, site, post],
          );
      }
    }
    await client.query("commit");
  } catch (e) {
    await client.query("rollback");
    throw e;
  }
  return { created, skippedSites };
}

/** What the entry point prints when it stops: only messages that are fixed and secret-free. */
export function seedDiagnostic(e: unknown): string {
  if (e instanceof SeedError || e instanceof RuntimeEnvError) return `${e.name}: ${e.message}`;
  const state = sqlState(e);
  if (state !== undefined)
    return `seed stopped: database error ${state.code} (constraint ${state.constraint}); details withheld`;
  return "seed stopped: unexpected error (details withheld)";
}

export async function main(env: Env = process.env): Promise<string> {
  checkRuntimeEnv(env);
  if (env.LEVYRAIL_SEED_DEMO !== "true") return "seed skipped: LEVYRAIL_SEED_DEMO is not 'true'";
  if (env.DATABASE_URL !== undefined)
    throw new SeedError("DATABASE_URL must not be set on the seed: it runs as the owner");
  const url = env.MIGRATION_DATABASE_URL;
  if (url === undefined || url === "") throw new SeedError("MIGRATION_DATABASE_URL is required");
  const manifest = parseManifest(readFileSync(resolve(import.meta.dirname, "demo.json"), "utf8"));
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const r = await seed(client, manifest, env);
    const made = Object.entries(r.created)
      .map(([table, n]) => `${table} ${String(n)}`)
      .join(", ");
    const skipped =
      r.skippedSites.length === 0
        ? ""
        : `; skipped sites (no address configured): ${r.skippedSites.join(", ")}`;
    return `seed ok: created ${made}${skipped}`;
  } finally {
    await client.end();
  }
}

/** True when this file is the script being run, also through a symlink or a path that needs escaping. */
export function isMain(argv1: string | undefined, moduleUrl: string): boolean {
  if (argv1 === undefined) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isMain(process.argv[1], import.meta.url)) {
  main()
    .then((line) => {
      console.log(line);
    })
    .catch((e: unknown) => {
      console.error(seedDiagnostic(e));
      process.exit(1);
    });
}
