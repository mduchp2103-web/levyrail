// Demo seed (docs/lev-005/deploy-spec.md §5): the internal demo client EuroVN and a sample workspace,
// created idempotently from infra/seed/demo.json. Runs as the OWNER role (it creates organisations,
// which no runtime role may), in one transaction, and only ever INSERTs: a re-run changes nothing,
// and a draft that a workflow already holds is never freed. Row ids are derived from the manifest
// keys (UUID v5), so the same manifest gives the same ids in every environment and a conflict means
// "already there". The manifest holds structure only; a site's address and draft ids come from the
// environment variables it names, a site without them is skipped. No credential is ever stored:
// `credential_ref` is the name of a server-side secret (the worker's LEVYRAIL_CRED_<REF>).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
const CREDENTIAL_REF = /^[A-Z0-9_]{1,64}$/; // the worker's own rule (apps/worker credentials.ts)
const ENV_NAME = /^LEVYRAIL_[A-Z0-9_]{1,60}$/;
const POST_ID = /^[1-9][0-9]{0,18}$/;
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
const text = (v: unknown, path: string, max = 120): string => {
  if (typeof v !== "string" || v.trim() === "" || v.length > max) fail(path, "a non-empty string");
  return v;
};

export function parseManifest(source: string): Manifest {
  let doc: unknown;
  try {
    doc = JSON.parse(source);
  } catch {
    throw new SeedError("manifest is not JSON");
  }
  const root = doc as { version?: unknown; tenants?: unknown };
  if (root.version !== 1 || !Array.isArray(root.tenants)) fail("", "version 1 and tenants[]");
  const keys = new Set<string>();
  const tenants = (root.tenants as Record<string, unknown>[]).map((t, i): TenantSpec => {
    const at = `tenants[${String(i)}]`;
    const key = text(t.key, `${at}.key`, 32);
    if (!KEY.test(key) || keys.has(key)) fail(`${at}.key`, "a unique lower-case key");
    keys.add(key);
    const budget = t.budget as { currency?: unknown; limitMicros?: unknown } | undefined;
    const currency = text(budget?.currency, `${at}.budget.currency`, 3);
    const micros = text(budget?.limitMicros, `${at}.budget.limitMicros`, 30);
    if (!/^[A-Z]{3}$/.test(currency)) fail(`${at}.budget.currency`, "a three-letter code");
    if (!/^(0|[1-9][0-9]{0,29})$/.test(micros))
      fail(`${at}.budget.limitMicros`, "whole micro-units");
    const list = (v: unknown, p: string): unknown[] => {
      if (!Array.isArray(v)) fail(p, "an array");
      return v as unknown[];
    };
    return {
      key,
      account: {
        name: text((t.account as { name?: unknown } | undefined)?.name, `${at}.account.name`),
      },
      client: {
        name: text((t.client as { name?: unknown } | undefined)?.name, `${at}.client.name`),
      },
      users: list(t.users, `${at}.users`).map((u, j) => {
        const user = u as { key?: unknown; displayName?: unknown };
        const k = text(user.key, `${at}.users[${String(j)}].key`, 32);
        if (!KEY.test(k)) fail(`${at}.users[${String(j)}].key`, "a lower-case key");
        return {
          key: k,
          displayName: text(user.displayName, `${at}.users[${String(j)}].displayName`),
        };
      }),
      agents: list(t.agents, `${at}.agents`).map((a, j) =>
        text(a, `${at}.agents[${String(j)}]`, 64),
      ),
      budget: { currency, limitMicros: micros },
      sites: list(t.sites, `${at}.sites`).map((s, j): SiteSpec => {
        const site = s as Record<string, unknown>;
        const sat = `${at}.sites[${String(j)}]`;
        const k = text(site.key, `${sat}.key`, 32);
        const urlEnv = text(site.urlEnv, `${sat}.urlEnv`, 64);
        const draftsEnv = text(site.draftsEnv, `${sat}.draftsEnv`, 64);
        const credentialRef = text(site.credentialRef, `${sat}.credentialRef`, 64);
        if (!KEY.test(k)) fail(`${sat}.key`, "a lower-case key");
        if (!ENV_NAME.test(urlEnv) || !ENV_NAME.test(draftsEnv))
          fail(sat, "LEVYRAIL_* variable names");
        if (!CREDENTIAL_REF.test(credentialRef)) fail(`${sat}.credentialRef`, "[A-Z0-9_]{1,64}");
        return { key: k, urlEnv, draftsEnv, credentialRef };
      }),
    };
  });
  return { version: 1, tenants };
}

export interface SeedReport {
  /** Rows this run inserted, by table; a second run reports zero everywhere. */
  readonly created: Readonly<Record<string, number>>;
  /** Sites skipped for want of their environment variables. */
  readonly skippedSites: readonly string[];
}

/**
 * The database check only asks for `https://host/path`; it would store `https://user:pw@host`, a
 * credential in a column that is not one (rule 10). The seed refuses it.
 */
function isSiteUrl(value: string): boolean {
  if (!HTTPS_URL.test(value) || value.includes("@")) return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.username === "" && u.password === "";
  } catch {
    return false;
  }
}

/** One site's draft list: comma separated post ids, each a positive integer. */
function drafts(env: Env, spec: SiteSpec): string[] {
  const raw = env[spec.draftsEnv];
  if (raw === undefined || raw.trim() === "") return [];
  const ids = raw.split(",").map((s) => s.trim());
  if (!ids.every((id) => POST_ID.test(id)) || new Set(ids).size !== ids.length)
    throw new SeedError(`${spec.draftsEnv} must be distinct positive post ids, comma separated`);
  return ids;
}

export async function seed(
  client: pg.ClientBase,
  manifest: Manifest,
  env: Env,
): Promise<SeedReport> {
  const created: Record<string, number> = {};
  const skippedSites: string[] = [];
  const insert = async (table: string, sql: string, params: unknown[]) => {
    const r = await client.query(`${sql} on conflict do nothing`, params);
    created[table] = (created[table] ?? 0) + (r.rowCount ?? 0);
  };
  await client.query("begin");
  try {
    // One seed at a time (two releases racing), released at COMMIT.
    await client.query("select pg_advisory_xact_lock(hashtext('levyrail.seed'))");
    for (const t of manifest.tenants) {
      const account = uuidV5(`${t.key}/account`);
      const org = uuidV5(`${t.key}/client`);
      await insert(
        "organizations",
        "insert into organizations (id, kind, parent_org_id, name) values ($1, 'platform', null, $2)",
        [account, t.account.name],
      );
      await insert(
        "organizations",
        "insert into organizations (id, kind, parent_org_id, name) values ($1, 'seller', $2, $3)",
        [org, account, t.client.name],
      );
      for (const u of t.users)
        await insert("users", "insert into users (id, org_id, display_name) values ($1, $2, $3)", [
          uuidV5(`${t.key}/user/${u.key}`),
          org,
          u.displayName,
        ]);
      for (const name of t.agents)
        await insert(
          "action_agents",
          "insert into action_agents (id, org_id, name) values ($1, $2, $3)",
          [uuidV5(`${t.key}/agent/${name}`), org, name],
        );
      await insert(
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
        const url = env[s.urlEnv];
        if (url === undefined || url === "") {
          skippedSites.push(`${t.key}/${s.key}`);
          continue;
        }
        if (!isSiteUrl(url))
          throw new SeedError(
            `${s.urlEnv} must be an https URL without credentials, query or fragment`,
          );
        const site = uuidV5(`${t.key}/site/${s.key}/${url}`);
        await insert(
          "cms_sites",
          "insert into cms_sites (id, org_id, kind, base_url, credential_ref) values ($1, $2, 'wordpress', $3, $4)",
          [site, org, url, s.credentialRef],
        );
        // Only INSERT: a draft a workflow already holds keeps its assignment.
        for (const post of drafts(env, s))
          await insert(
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

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  main()
    .then((line) => {
      console.log(line);
    })
    .catch((e: unknown) => {
      console.error(seedDiagnostic(e));
      process.exit(1);
    });
}
