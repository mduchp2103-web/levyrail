// ADR-003 check 2 (deploy spec §8): "RLS with two tenants; append-only tables refuse UPDATE and
// DELETE", as a script that runs against the DEPLOYED database as the runtime role:
//
//   DATABASE_URL=<runtime url> tsx infra/checks/rls-smoke.ts
//
// It reads the two demo tenants the seed created (ids derive from the manifest keys) and checks,
// from the runtime role's own session: it is the tenant role and not a privileged one; each tenant
// context sees exactly its own organisations and, in every row-level-security table, only rows of
// those organisations; no context sees nothing; a write into another tenant is refused; no table
// the role can touch has an `org_id` and no row-level security; and the append-only tables still
// have their row and truncate triggers enabled and give the role no UPDATE/DELETE/TRUNCATE.
// Every statement runs in a transaction that is rolled back. A finding names a check or a table,
// never a row or a value. The behaviour of every append-only table on a row is covered by
// `tests/critical` on the same migrations; this proves the deployed catalog matches.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { type Manifest, isMain, parseManifest, uuidV5 } from "../seed/seed.js";

export interface Finding {
  readonly ok: boolean;
  readonly check: string;
  readonly detail: string;
}

/**
 * Tables that had the UPDATE/DELETE row trigger of `reject_append_only_change()` on 1/12/2026
 * (migration 0039 and earlier). A listed table that has lost it is a finding; a table that has it
 * and is not listed is checked as long as it keeps it, and the test fails until a new one is added
 * here by review (it compares this list with what the catalog holds).
 */
export const APPEND_ONLY_REVIEWED = [
  "action_agents",
  "action_events",
  "action_observations",
  "action_snapshots",
  "allocations",
  "anomaly_alerts",
  "anomaly_settings_events",
  "api_key_events",
  "approvals",
  "auth_events",
  "budget_events",
  "cms_sites",
  "confirmation_events",
  "connector_account_events",
  "connector_evidence_keys",
  "cost_alerts",
  "cost_entries",
  "cost_events",
  "erasure_columns",
  "erasure_gates",
  "erasure_holds",
  "erasure_requests",
  "evidence",
  "execution_reports",
  "facts_snapshots",
  "inbox_events",
  "inbox_processing",
  "kill_switch_gates",
  "kill_switch_locks",
  "kill_switches",
  "ledger_entries",
  "legal_holds",
  "model_limits",
  "notification_settings_events",
  "observations",
  "org_content_erasures",
  "outbox_deliveries",
  "outbox_events",
  "party_tax_ids",
  "payout_items",
  "payouts",
  "pii_erasure_log",
  "pii_values",
  "policies",
  "price_tiers",
  "price_versions",
  "publish_attempts",
  "quote_bindings",
  "quote_events",
  "raw_events",
  "receipt_confirmations",
  "receipt_publications",
  "report_branding_events",
  "settlements",
  "supplies",
  "supply_events",
  "tax_determinations",
  "tax_id_checks",
  "tax_quote_options",
  "tax_quotes",
  "tax_registrations",
  "tax_settings",
  "usage_records",
  "users",
  "vat_checks",
  "vat_info_blocks",
  "verification_checks",
  "verification_events",
  "verification_mismatches",
  "verification_publications",
  "verification_results",
  "verification_signatures",
  "wallet_limit_events",
  "wallet_spend",
  "wallet_spend_events",
  "webhook_endpoint_events",
  "workflows",
  "x402_reports",
] as const;

/**
 * Tables of schema public without row-level security by design: reference data and price lists
 * that no tenant owns (reviewed 30/11/2026). Anything else the tenant role can use must have it.
 */
const GLOBAL_TABLES = new Set([
  "fx_rates",
  "jurisdictions",
  "model_limits",
  "price_tiers",
  "price_versions",
  "receipt_signing_keys",
  "rule_packs",
]);

/**
 * SECURITY DEFINER functions and procedures of schema public (not trigger functions, which cannot
 * be called from SQL), by name and argument types, that the tenant role may execute: the ones
 * migration 0040 and earlier grant to `levyrail_app` with an explicit `GRANT EXECUTE` (1/12/2026).
 * A function runs with its owner's rights and ignores row-level security, so a new one the role
 * can call (a migration that forgot `REVOKE ... FROM PUBLIC`, issue #208; a new overload counts)
 * is a finding until review adds it here. The test compares this list with the catalog both ways.
 */
export const DEFINER_CALLABLE_REVIEWED: readonly string[] = [
  "anchor_records(uuid[])",
  "app_org_visible(uuid)",
  "assert_job_claim(uuid, uuid, text, uuid, uuid, timestamp with time zone)",
  "assign_cms_draft(uuid, uuid, timestamp with time zone)",
  "auth_housekeeping()",
  "begin_chat_press(uuid, uuid)",
  "chat_alert_switch(uuid)",
  "check_client_confirmation_email(uuid, text)",
  "claim_chat_deliveries(integer)",
  "claim_chat_prompt_edits(integer)",
  "claim_due_deliveries(integer)",
  "claim_jobs(integer, timestamp with time zone, integer)",
  "claim_jobs(integer, timestamp with time zone, integer, text[])",
  "clear_budget_block(uuid, uuid, text)",
  "client_confirmation_email(uuid)",
  "cms_site_secret_for(uuid)",
  "confirm_chat_identity(uuid, uuid)",
  "confirm_email_check(text)",
  "confirm_receipt_as_agency(uuid, text, uuid, uuid)",
  "confirm_receipt_as_agency(uuid, text, uuid, uuid, integer)",
  "confirmation_confirm(text)",
  "confirmation_view(text)",
  "connect_connector_account(uuid, uuid, text, text, text, text, bytea, bytea)",
  "connect_connector_account(uuid, uuid, text, text, text, text, bytea, bytea, text[], text, text[])",
  "connect_connector_binding(text, uuid, uuid, text, text, text, text[])",
  "connector_account_public_links(uuid)",
  "connector_secret_for(text)",
  "connector_secret_for(text, text)",
  "create_public_check(uuid, text, text, text, text, text, text)",
  "create_verification(uuid, uuid, uuid, uuid, uuid, text, text, uuid, text, timestamp with time zone, text, text, jsonb, text, text, text, jsonb, integer)",
  "create_webhook_endpoint(uuid, uuid, uuid, text, text[], uuid)",
  "ensure_sandbox_budget(text, numeric)",
  "expire_action(uuid)",
  "expire_execution_token(uuid)",
  "find_api_key(text)",
  "finish_chat_delivery(uuid, integer, text, text, text, integer)",
  "evidence_pack_pending(text, uuid, text)",
  "finish_chat_press(uuid, text)",
  "finish_chat_prompt_edit(uuid, integer, text, text, integer)",
  "finish_job(uuid, text, uuid)",
  "issue_execution_token(uuid, uuid, uuid, text, text, timestamp with time zone, text)",
  "kill_switch_covers(uuid, uuid)",
  "install_slack_workspace(uuid, uuid, text, text, bytea, bytea)",
  "kill_switch_set_by(uuid)",
  "kill_switch_state(uuid)",
  "latest_worker_heartbeat()",
  "levyrail_schema_has(text)",
  "levyrail_schema_version()",
  "list_chat_deliveries(uuid)",
  "list_session_clients(uuid, text)",
  "mark_connector_needs_reconnect(uuid, text)",
  "oauth_begin_connect(uuid, uuid, text, text, text, interval)",
  "oauth_complete_connect(text, text, uuid, uuid, text, text, text, bytea, bytea, text[])",
  "oauth_find_connect(text, text)",
  "offer_chat_approval(uuid, boolean)",
  "operator_settle_unknown(uuid, uuid, text, text)",
  "public_check_result(text, text)",
  "public_receipt_action(text)",
  "public_verification(text)",
  "public_verification_host(text)",
  "purge_expired_idempotency(timestamp with time zone)",
  "rate_limit_hit(text, integer, integer)",
  "receipt_unsigned_reason(uuid, text)",
  // R10-F2 (0191): gated by app_org_visible and the erasure check; returns only the public host.
  "receipt_target_host(uuid)",
  "redeem_chat_link_code(text, text, text, text, text)",
  "record_provider_rejection(uuid, integer, text)",
  "record_report_export(uuid, text, integer)",
  "record_usage(uuid, text, integer, integer)",
  "record_verification_mismatch(uuid, text[], integer)",
  "release_hold(uuid, text)",
  "report_execution_result(uuid, uuid, text, uuid, text, text, jsonb, text, text, boolean)",
  "request_client_confirmation(uuid, text, uuid)",
  "request_evidence_pack(text, uuid)",
  "reserve_plan(text, text, integer, boolean, text)",
  "resolve_chat_press(uuid, text, text)",
  "resolve_session(uuid, text)",
  "resend_webhook_delivery(text, uuid, uuid)",
  "revoke_api_key(uuid, timestamp with time zone)",
  "revoke_api_key(uuid, timestamp with time zone, uuid)",
  "revoke_chat_identity(uuid, uuid)",
  "revoke_connector_account(uuid, uuid)",
  "revoke_slack_installation(uuid, uuid)",
  "revoke_session(uuid)",
  "session_email(uuid, text)",
  "session_locked(uuid, text)",
  "scan_anomalies()",
  "send_webhook_ping(uuid, uuid)",
  "set_anomaly_settings(uuid, boolean, integer, boolean, boolean, integer, boolean, boolean)",
  "set_client_confirmation_email(uuid, text, text)",
  "set_kill_switch(text, uuid, text, uuid, text)",
  "set_notification_settings(uuid, boolean, bigint, text, jsonb)",
  "set_receipt_publication(uuid, uuid, boolean, text)",
  "set_report_branding(uuid, text, text, text, text)",
  "set_verification_publication(uuid, uuid, boolean, text)",
  "set_wallet_limit(uuid, text, text, text, numeric, numeric, numeric, text[], integer)",
  "set_webhook_endpoint_active(uuid, uuid, boolean)",
  "shred_pii_subject(uuid, text, text, timestamp with time zone)",
  "slack_begin_install(uuid, uuid, text, interval)",
  "slack_complete_install(text, uuid, uuid, text, text, bytea, bytea)",
  "slack_find_install(text)",
  "slack_installation_secret_for()",
  "start_call(uuid)",
  "start_chat_link(uuid, text, text, interval)",
  "start_email_check(uuid, text, text, interval)",
  "take_action_quota(integer)",
  "wallet_hold(uuid)",
  "vat_as_of(uuid)",
  "vat_info_store(uuid, uuid, uuid, text, timestamp with time zone, text, jsonb, text, timestamp with time zone)",
  "verification_publication_of(uuid)",
  "wallet_recheck(uuid)",
  "webhook_delivery_states(uuid, text, integer, timestamp with time zone, text, uuid)",
  "withdraw_public_check(text, text)",
  "worker_heartbeat(text, text)",
  "withdraw_connector_account_links(uuid, uuid)",
  "woocommerce_abort_connect(text)",
  "woocommerce_begin_connect(uuid, uuid, text, text, interval)",
  "woocommerce_complete_connect(text, uuid, uuid, text, text, bytea, bytea)",
  "woocommerce_find_connect(text)",
  "woocommerce_store_pending(text, uuid, text, bytea, bytea)",
  "woocommerce_take_pending(text)",
];

/** The shapes of row-level-security policy text that were reviewed (as PostgreSQL prints them). */
const POLICY_BY_ORG = "app_org_visible(org_id)";
/** An INSERT policy (`WITH CHECK` only): the new row belongs to the org of the session (0031, policies). */
const POLICY_OWN_ORG_CHECK = "(org_id = app_current_org_id())";
const POLICY_ORGANIZATIONS_USING = "app_org_visible(id)";
const POLICY_ORGANIZATIONS_CHECK =
  "((id = app_current_org_id()) OR (parent_org_id = app_current_org_id()))";
/** `EXISTS (SELECT 1 FROM <parent> p WHERE p.id = <table>.<column>)`: the row follows its parent. */
const POLICY_VIA_PARENT =
  /^\(EXISTS \( SELECT 1 FROM (\w+) (\w+) WHERE \(\2\.id = (\w+)\.\w+\)\)\)$/;

/**
 * The read policy of `kill_switches` (migration 0037, #434): a tenant reads its own org's rows and
 * never the operator's `global` ones. Reviewed for that table only, as PostgreSQL prints it.
 */
const POLICY_KILL_SWITCHES_READ = "((scope <> 'global'::text) AND app_org_visible(org_id))";

/**
 * Restrictive policies, reviewed by their exact text (issue #639). A restrictive policy is AND-ed
 * with the permissive ones: the sweep over other tenants' rows proves nothing about it, because
 * what it hides are rows of the tenant's own org. Removing or loosening one of these is a leak
 * that only this list sees; one that is not listed was reviewed by nobody.
 * - kill_switches_read_user_rows (migration 0042): the operator's org rows (an account lock: its
 *   label and reason) are never read by a tenant.
 */
export const RESTRICTIVE_REVIEWED: readonly {
  readonly tbl: string;
  readonly name: string;
  readonly cmd: string;
  readonly roles: string;
  readonly qual: string | null;
  readonly check: string | null;
}[] = [
  {
    tbl: "kill_switches",
    name: "kill_switches_read_user_rows",
    cmd: "SELECT",
    roles: "{levyrail_app}",
    qual: "((scope = 'global'::text) OR (actor_kind = 'user'::text))",
    check: null,
  },
];

/**
 * Read policies `USING (true)` on global tables that have row-level security on and no `org_id`
 * (ADR-023 §6: the anchor batches hold only hashes and a count). Reviewed by table and policy name;
 * the policy must be `FOR SELECT TO levyrail_app USING (true)` with no check, and the table must have
 * no `org_id`. A `true` policy anywhere else, a `FOR ALL` one (its USING would cover writes too) or
 * one on a table that has an `org_id`, is a finding. "No tenant column" is judged by the column name
 * `org_id` alone, as for every other table in this file.
 */
export const GLOBAL_READ_REVIEWED: readonly { readonly tbl: string; readonly name: string }[] = [
  { tbl: "receipt_anchor_batches", name: "receipt_anchor_batches_read" },
];

const ident = (s: string) => `"${s.replaceAll('"', '""')}"`;

/** Runs `f` in a read-only transaction scoped to `orgId` (none: no context), always rolled back. */
async function inContext<T>(
  c: pg.ClientBase,
  orgId: string | null,
  f: () => Promise<T>,
): Promise<T> {
  await c.query("begin read only");
  try {
    if (orgId !== null) await c.query("select set_config('app.org_id', $1, true)", [orgId]);
    return await f();
  } finally {
    await c.query("rollback");
  }
}

interface RlsTable {
  readonly name: string;
  readonly column: string;
}

export async function rlsSmoke(c: pg.ClientBase, manifest: Manifest): Promise<Finding[]> {
  const out: Finding[] = [];
  const add = (ok: boolean, check: string, detail: string) => out.push({ ok, check, detail });

  // 1. the session is the tenant role: not a superuser, no BYPASSRLS, not the table owner.
  const who = await c.query<{
    u: string;
    s: boolean;
    b: boolean;
    owns: string;
    ls: boolean;
    lb: boolean;
    login: string;
    in_owner: boolean;
  }>(
    `select current_user::text as u, r.rolsuper as s, r.rolbypassrls as b,
            (select count(*) from pg_class where relowner = r.oid and relnamespace = 'public'::regnamespace)::text as owns,
            l.rolsuper as ls, l.rolbypassrls as lb, session_user::text as login,
            exists (select 1 from pg_class t where t.relnamespace = 'public'::regnamespace
                      and pg_has_role(session_user, t.relowner, 'MEMBER')) as in_owner
       from pg_roles r, pg_roles l where r.rolname = current_user and l.rolname = session_user`,
  );
  const w = who.rows[0];
  const sessionOk = w?.u === "levyrail_app" && !w.s && !w.b && w.owns === "0";
  // The login role is what really connected: a superuser or BYPASSRLS login that only switched to
  // levyrail_app (SET ROLE) is not the runtime URL, and could switch back.
  const loginOk = w !== undefined && !w.ls && !w.lb && !w.in_owner;
  add(
    sessionOk && loginOk,
    "session role",
    sessionOk && loginOk
      ? "levyrail_app, no SUPERUSER or BYPASSRLS (also of the login), owns no table"
      : !loginOk
        ? "the login of the session is a SUPERUSER, has BYPASSRLS, or is a member of the role that owns the tables, so it could RESET ROLE into the owner (DATABASE_URL must be the runtime login, not a privileged one that switched role)"
        : "the session is not the plain tenant role levyrail_app (DATABASE_URL must be the runtime URL)",
  );

  // 2. tenant tables: every table of schema public the role can use (a column-level grant counts; schemas
  //    other than public are not scanned). Row-level security must be on,
  //    except for the reviewed global tables, whether or not the table has an org_id column (five
  //    tenant tables follow their parent and have none); views run with their owner's rights.
  const tables = await c.query<{
    name: string;
    has_org: boolean;
    can_select: boolean;
    can_org: boolean;
    can_use: boolean;
    rls: boolean;
  }>(
    `select c.relname::text as name,
            exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'org_id'
                      and not a.attisdropped) as has_org,
            has_any_column_privilege(c.oid, 'SELECT') as can_select,
            coalesce((select has_column_privilege(c.oid, a.attnum, 'SELECT') from pg_attribute a
                       where a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped), true) as can_org,
            (has_any_column_privilege(c.oid, 'SELECT') or has_any_column_privilege(c.oid, 'INSERT')
               or has_any_column_privilege(c.oid, 'UPDATE') or has_table_privilege(c.oid, 'DELETE')) as can_use,
            c.relrowsecurity as rls
       from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
        order by 1`,
  );
  const rlsTables = new Set(tables.rows.filter((t) => t.rls).map((t) => t.name));
  const rls: RlsTable[] = tables.rows
    .filter((t) => t.can_select && t.can_org && (t.has_org || t.name === "organizations"))
    .map((t) => ({ name: t.name, column: t.name === "organizations" ? "id" : "org_id" }));
  for (const t of tables.rows)
    if (t.can_select && !t.can_org)
      add(
        false,
        `table ${t.name}`,
        `${t.name}: the tenant role can read some columns but cannot read its org_id, so isolation cannot be checked`,
      );
  for (const t of tables.rows)
    if (!t.rls && t.can_use && !GLOBAL_TABLES.has(t.name))
      add(
        false,
        `table ${t.name}`,
        `${t.name} has no row-level security and is not a reviewed global table (the tenant role can use it)`,
      );

  // The reviewed global tables are shared by every tenant: the tenant role may read them and must
  // not write, lock or attach a trigger to them (a rate or a price a tenant can insert is read by
  // all the others; a trigger or a table lock reaches every tenant). Privileges are looked up for
  // the session role AND the login role: the login's own grants stay reachable with SET ROLE NONE.
  // Each privilege is also tried WITH GRANT OPTION (the tenant could hand it to every role).
  const version = await c.query<{ n: number }>(
    "select current_setting('server_version_num')::int as n",
  );
  const maintain = (version.rows[0]?.n ?? 0) >= 170000; // MAINTAIN exists from PostgreSQL 17
  const globals = await c.query<{ name: string; privs: string[] }>(
    `with roles(r) as (select current_user::text union select session_user::text),
          priv(p, by_column) as (select p, false from unnest($2::text[]) p
                                  union all select p, true from unnest($3::text[]) p)
     select c.relname::text as name,
            coalesce((select array_agg(distinct q.label order by q.label) from (
              select pr.p || o.suffix as label
                from priv pr cross join roles ro cross join (values (''), (' WITH GRANT OPTION')) o(suffix)
               where case when pr.by_column then has_any_column_privilege(ro.r, c.oid, pr.p || o.suffix)
                          else has_table_privilege(ro.r, c.oid, pr.p || o.suffix) end
            ) q), '{}'::text[]) as privs
       from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
        and c.relname = any($1::text[]) order by 1`,
    [
      [...GLOBAL_TABLES],
      ["DELETE", "TRUNCATE", "TRIGGER", ...(maintain ? ["MAINTAIN"] : [])],
      ["INSERT", "UPDATE", "REFERENCES"],
    ],
  );
  const seenGlobal = new Set(globals.rows.map((g) => g.name));
  for (const name of [...GLOBAL_TABLES].sort())
    if (!seenGlobal.has(name))
      add(
        false,
        `global table ${name}`,
        `${name} is a reviewed global table but is not in schema public, so its privileges were not checked`,
      );
  for (const g of globals.rows) {
    if (g.privs.length > 0)
      add(
        false,
        `global table ${g.name}`,
        `${g.name}: the tenant role (or its login) has ${g.privs.join(", ")}; a global table is read-only for tenants`,
      );
    else add(true, `global table ${g.name}`, "read-only for the tenant role");
  }

  // The login role (session_user) switches to levyrail_app at login, but a session can SET ROLE NONE
  // and act as the login itself. Everything the checks above read is the privilege of
  // levyrail_app, so anything the login holds on top of it (granted straight to the login, or through
  // another role it inherits, e.g. pg_write_all_data) is looked up here, once, for every table and
  // view of schema public (issue #532).
  const extra = await c.query<{ name: string; privs: string[] }>(
    `with priv(p, by_column) as (select p, false from unnest($1::text[]) p
                                  union all select p, true from unnest($2::text[]) p)
     select c.relname::text as name,
            array(select pr.p from priv pr
                   where case when pr.by_column
                              then exists (select 1 from pg_attribute a
                                            where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
                                              and has_column_privilege(session_user, c.oid, a.attnum, pr.p)
                                              and not has_column_privilege(current_user, c.oid, a.attnum, pr.p))
                              else has_table_privilege(session_user, c.oid, pr.p)
                                   and not has_table_privilege(current_user, c.oid, pr.p) end
                   order by pr.p) as privs
       from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm')
      order by 1`,
    [
      ["DELETE", "TRUNCATE", "TRIGGER", ...(maintain ? ["MAINTAIN"] : [])],
      ["SELECT", "INSERT", "UPDATE", "REFERENCES"],
    ],
  );
  const extraTables = extra.rows.filter((r) => r.privs.length > 0);
  // The login is NOINHERIT (the release job checks it), so a role it is a member of shows up in no
  // has_*_privilege() above, yet SET ROLE <that role> is usually allowed: the memberships are listed
  // too, by name, whatever their inherit/set options (conservative). Memberships of levyrail_app
  // itself are the business of infra/checks/roles-report.ts. Grant options are not compared on
  // purpose: the login can pass on only what levyrail_app has, and row-level security still applies.
  const memberships = await c.query<{ name: string }>(
    `select r.rolname::text as name from pg_auth_members am
       join pg_roles r on r.oid = am.roleid
       join pg_roles l on l.oid = am.member and l.rolname = session_user
      where r.rolname <> 'levyrail_app' order by 1`,
  );
  const shown = extraTables
    .slice(0, 8)
    .map((r) => `${r.name} (${r.privs.join(", ")})`)
    .join("; ");
  const more = extraTables.length > 8 ? `; and ${String(extraTables.length - 8)} more` : "";
  const problems = [
    ...(extraTables.length === 0
      ? []
      : [`privileges beyond levyrail_app (reachable with SET ROLE NONE) on: ${shown}${more}`]),
    ...(memberships.rows.length === 0
      ? []
      : [
          `membership of ${memberships.rows.map((r) => r.name).join(", ")} besides levyrail_app (the runtime login may be a member of levyrail_app only)`,
        ]),
  ];
  add(
    problems.length === 0,
    "login role privileges",
    problems.length === 0
      ? "the login role has no privilege beyond levyrail_app on any table or view of schema public, and no other membership"
      : `the login role has ${problems.join(" and ")}`,
  );

  // SECURITY DEFINER functions and procedures that are not trigger functions: callable from SQL
  // (SELECT or CALL), run with their owner's rights. The tenant role may call only the reviewed
  // ones, keyed by signature (a new overload of a reviewed name is another function); each must
  // pin its search_path with pg_temp last; the login role (reachable with SET ROLE NONE) may call
  // nothing the tenant role cannot.
  const definers = await c.query<{ sig: string; app: boolean; login: boolean; pinned: boolean }>(
    `select p.proname::text || '(' || oidvectortypes(p.proargtypes) || ')' as sig,
            has_function_privilege(current_user, p.oid, 'EXECUTE') as app,
            has_function_privilege(session_user, p.oid, 'EXECUTE') as login,
            exists (select 1 from unnest(coalesce(p.proconfig, '{}'::text[])) cfg
                     where cfg ~ '^search_path=.*pg_temp\\s*$') as pinned
       from pg_proc p
      where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.prokind in ('f', 'p')
        and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype) order by 1`,
  );
  let definerCallable = 0;
  let definerBad = 0;
  for (const f of definers.rows) {
    if (f.app) {
      definerCallable += 1;
      if (!DEFINER_CALLABLE_REVIEWED.includes(f.sig)) {
        definerBad += 1;
        add(
          false,
          `definer function ${f.sig}`,
          `${f.sig}: the tenant role can execute a SECURITY DEFINER function that is not on the reviewed list (it ignores row-level security; REVOKE ... FROM PUBLIC and grant it deliberately)`,
        );
      }
      if (!f.pinned) {
        definerBad += 1;
        add(
          false,
          `definer function ${f.sig}`,
          `${f.sig}: no search_path with pg_temp last is pinned on a SECURITY DEFINER function the tenant role can execute`,
        );
      }
    } else if (f.login) {
      definerBad += 1;
      add(
        false,
        `definer function ${f.sig}`,
        `${f.sig}: the login role (not levyrail_app) can execute a SECURITY DEFINER function (reachable with SET ROLE NONE)`,
      );
    }
  }
  if (definerBad === 0)
    add(
      true,
      "definer functions",
      `${String(definerCallable)} SECURITY DEFINER functions are callable by the tenant role, all reviewed with a pinned search_path; none more for the login role`,
    );

  // The database itself: CREATE would let the role make a schema (one named after it shadows
  // public through "$user" in the search_path); TEMPORARY a pg_temp table (issue #212, revoked from
  // PUBLIC by the release job and looked up again here, on the deployed database).
  const database = await c.query<{ app: string[]; login: string[] }>(
    `select array(select p from unnest(array['CREATE','TEMPORARY']) p
                   where has_database_privilege(current_user, current_database(), p)) as app,
            array(select p from unnest(array['CREATE','TEMPORARY']) p
                   where has_database_privilege(session_user, current_database(), p)) as login`,
  );
  const dbRow = database.rows[0];
  const dbProblems = [
    ...((dbRow?.app.length ?? 0) > 0 ? [`the tenant role has ${dbRow?.app.join(", ")}`] : []),
    ...((dbRow?.login.length ?? 0) > 0 ? [`the login role has ${dbRow?.login.join(", ")}`] : []),
  ];
  add(
    dbProblems.length === 0 && dbRow !== undefined,
    "database",
    dbProblems.length === 0 && dbRow !== undefined
      ? "no CREATE or TEMPORARY on the database for the tenant role or its login"
      : dbProblems.join("; ") || "the database privileges could not be read",
  );

  // Sequences of schema public: the tenant role needs none (identity values are drawn by the
  // owner's functions); USAGE or UPDATE would let it call nextval or setval on a shared counter.
  const sequences = await c.query<{ name: string; app: string[]; login: string[] }>(
    `select c.relname::text as name,
            array(select p from unnest(array['USAGE','SELECT','UPDATE']) p
                   where has_sequence_privilege(current_user, c.oid, p)) as app,
            array(select p from unnest(array['USAGE','SELECT','UPDATE']) p
                   where has_sequence_privilege(session_user, c.oid, p)) as login
       from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'S' order by 1`,
  );
  let sequenceBad = 0;
  for (const q of sequences.rows) {
    if (q.app.length > 0 || q.login.length > 0) {
      sequenceBad += 1;
      add(
        false,
        `sequence ${q.name}`,
        `${q.name}: ${[
          ...(q.app.length > 0 ? [`the tenant role has ${q.app.join(", ")}`] : []),
          ...(q.login.length > 0 ? [`the login role has ${q.login.join(", ")}`] : []),
        ].join("; ")}`,
      );
    }
  }
  if (sequenceBad === 0)
    add(
      true,
      "sequences",
      `${String(sequences.rows.length)} sequences of schema public: no USAGE, SELECT or UPDATE for the tenant role or its login`,
    );

  // Schemas: nobody but the owner creates objects in them, and the tenant role (and its login)
  // sees no schema but public (not `drizzle`, the migration history).
  const schemas = await c.query<{ name: string; app: string[]; login: string[] }>(
    `select n.nspname::text as name,
            array(select p from unnest(array['CREATE','USAGE']) p
                   where has_schema_privilege(current_user, n.oid, p)
                     and (p = 'CREATE' or n.nspname <> 'public')) as app,
            array(select p from unnest(array['CREATE','USAGE']) p
                   where has_schema_privilege(session_user, n.oid, p)
                     and (p = 'CREATE' or n.nspname <> 'public')) as login
       from pg_namespace n
      where n.nspname !~ '^pg_' and n.nspname <> 'information_schema' order by 1`,
  );
  let schemaBad = 0;
  for (const n of schemas.rows) {
    if (n.app.length > 0 || n.login.length > 0) {
      schemaBad += 1;
      add(
        false,
        `schema ${n.name}`,
        `${n.name}: ${[
          ...(n.app.length > 0 ? [`the tenant role has ${n.app.join(", ")}`] : []),
          ...(n.login.length > 0 ? [`the login role has ${n.login.join(", ")}`] : []),
        ].join("; ")}`,
      );
    }
  }
  if (schemaBad === 0)
    add(
      true,
      "schemas",
      `${String(schemas.rows.length)} schemas: no CREATE for the tenant role or its login, no USAGE beyond public`,
    );

  const views = await c.query<{ name: string }>(
    `select c.relname::text as name from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('v', 'm')
        and (has_any_column_privilege(c.oid, 'SELECT') or has_any_column_privilege(c.oid, 'INSERT')
             or has_any_column_privilege(c.oid, 'UPDATE') or has_table_privilege(c.oid, 'DELETE'))
        and not (c.relkind = 'v' and exists (select 1 from pg_options_to_table(c.reloptions) o
                  where o.option_name = 'security_invoker' and o.option_value in ('true', 'on', '1', 'yes', 't')))
      order by 1`,
  );
  for (const v of views.rows)
    add(
      false,
      `view ${v.name}`,
      `${v.name} is a view the tenant role can read, and it runs with its owner's rights (use security_invoker, or no grant)`,
    );

  // Every policy must have a reviewed shape: a sweep over data proves nothing for a table that holds
  // no row of another tenant, so the policy text is checked as well.
  const policies = await c.query<{
    tbl: string;
    name: string;
    cmd: string;
    roles: string;
    qual: string | null;
    check: string | null;
  }>(
    `select tablename::text as tbl, policyname::text as name, cmd::text as cmd, roles::text as roles,
            qual, with_check as check
       from pg_policies where schemaname = 'public' and permissive = 'PERMISSIVE' order by 1, 2`,
  );
  const norm = (t: string | null) => (t === null ? null : t.replaceAll(/\s+/g, " ").trim());
  const reviewed = (tbl: string, qual: string | null, check: string | null): boolean => {
    if (tbl === "organizations")
      return qual === POLICY_ORGANIZATIONS_USING && check === POLICY_ORGANIZATIONS_CHECK;
    if (tbl === "kill_switches") return qual === POLICY_KILL_SWITCHES_READ && check === null;
    if (qual === null && check === POLICY_OWN_ORG_CHECK) return true;
    if ((qual === null || qual === POLICY_BY_ORG) && (check === null || check === POLICY_BY_ORG))
      return qual !== null || check !== null;
    const m = qual === null ? null : POLICY_VIA_PARENT.exec(qual);
    return (
      m !== null && m[3] === tbl && rlsTables.has(m[1] ?? "") && (check === null || check === qual)
    );
  };
  let policyCount = 0;
  for (const p of policies.rows) {
    policyCount += 1;
    const globalRead =
      GLOBAL_READ_REVIEWED.some((g) => g.tbl === p.tbl && g.name === p.name) &&
      p.cmd === "SELECT" &&
      p.roles === "{levyrail_app}" &&
      norm(p.qual) === "true" &&
      p.check === null &&
      tables.rows.some((t) => t.name === p.tbl && t.rls && !t.has_org);
    if (!globalRead && !reviewed(p.tbl, norm(p.qual), norm(p.check)))
      add(
        false,
        `policy ${p.tbl}`,
        `policy ${p.name} on ${p.tbl} has a shape that was not reviewed (reviewed: app_org_visible(org_id), an insert check of org_id = app_current_org_id(), a parent EXISTS of a table with row-level security, organizations, a reviewed global read of \`true\`)`,
      );
  }
  add(
    true,
    "policies",
    `${String(policyCount)} permissive policies, each of a reviewed shape or listed above`,
  );

  // Restrictive policies: each reviewed one is there with exactly its text, and there is no other.
  const restrictive = await c.query<{
    tbl: string;
    name: string;
    cmd: string;
    roles: string;
    qual: string | null;
    check: string | null;
  }>(
    `select tablename::text as tbl, policyname::text as name, cmd::text as cmd, roles::text as roles,
            qual, with_check as check
       from pg_policies where schemaname = 'public' and permissive = 'RESTRICTIVE' order by 1, 2`,
  );
  for (const want of RESTRICTIVE_REVIEWED) {
    const got = restrictive.rows.find((p) => p.tbl === want.tbl && p.name === want.name);
    if (got === undefined)
      add(false, `policy ${want.tbl}`, `restrictive policy ${want.name} on ${want.tbl} is missing`);
    else if (
      got.cmd !== want.cmd ||
      got.roles !== want.roles ||
      norm(got.qual) !== want.qual ||
      norm(got.check) !== want.check
    )
      add(
        false,
        `policy ${want.tbl}`,
        `restrictive policy ${want.name} on ${want.tbl} was changed (command, roles or condition are not the reviewed ones)`,
      );
  }
  for (const p of restrictive.rows)
    if (!RESTRICTIVE_REVIEWED.some((w) => w.tbl === p.tbl && w.name === p.name))
      add(false, `policy ${p.tbl}`, `restrictive policy ${p.name} on ${p.tbl} was not reviewed`);
  add(
    true,
    "restrictive policies",
    `${String(RESTRICTIVE_REVIEWED.length)} reviewed by their exact text, or listed above`,
  );

  // 3. visibility, tenant by tenant and with no context at all.
  // The check of the operator's rows reads two columns the sweep does not: without them it would
  // be a refused query, so that is a finding here and the check is skipped below.
  const operatorCols = await c.query<{ ok: boolean | null }>(
    `select has_column_privilege('public.kill_switches', 'scope', 'SELECT')
        and has_column_privilege('public.kill_switches', 'actor_kind', 'SELECT') as ok`,
  );
  const operatorRowsReadable = operatorCols.rows[0]?.ok === true;
  if (!operatorRowsReadable)
    add(
      false,
      "kill_switches",
      "kill_switches: the tenant role cannot read scope or actor_kind, so the operator's rows cannot be checked",
    );
  const visible = async (orgId: string | null, expected: string[], label: string) => {
    const bad: string[] = [];
    await inContext(c, orgId, async () => {
      const orgs = await c.query<{ id: string }>(
        "select id::text as id from organizations order by 1",
      );
      const got = orgs.rows.map((r) => r.id);
      if (JSON.stringify(got) !== JSON.stringify([...expected].sort()))
        bad.push(
          expected.length > 0 && got.length === 0
            ? "organizations not found: was the seed run on this database?"
            : `organizations visible: ${String(got.length)}, expected ${String(expected.length)}`,
        );
      for (const t of rls) {
        const r = await c.query<{ n: string }>(
          `select count(*)::text as n from ${ident(t.name)} where (${ident(t.column)} = any($1::uuid[])) is not true`,
          [expected],
        );
        if (r.rows[0]?.n !== "0") bad.push(`${t.name} shows rows of another tenant`);
      }
      // Rows of the tenant's own org that it must still never read (issue #639): what the
      // operator wrote on an org (an account lock, with its label and reason). On a database
      // with no such row this proves nothing: the pinned text of the restrictive policy, above,
      // is then the only guard.
      if (operatorRowsReadable) {
        const operator = await c.query<{ n: string }>(
          "select count(*)::text as n from kill_switches where scope <> 'global' and actor_kind = 'operator'",
        );
        if (operator.rows[0]?.n !== "0")
          bad.push("kill_switches shows an operator's row of an org");
      }
    });
    add(
      bad.length === 0,
      label,
      bad.length === 0 ? "sees its own organisations and rows only" : bad.join("; "),
    );
  };
  const orgIds = manifest.tenants.map((t) => ({
    key: t.key,
    account: uuidV5(`${t.key}/account`),
    client: uuidV5(`${t.key}/client`),
  }));
  for (const t of orgIds) {
    await visible(t.account, [t.account, t.client], `visibility ${t.key} (account context)`);
    await visible(t.client, [t.client], `visibility ${t.key} (client context)`);
  }
  await visible(null, [], "no context");

  // 4. a write into another tenant is refused (row-level security WITH CHECK), then rolled back.
  const [first, second] = orgIds;
  if (first === undefined || second === undefined) {
    add(false, "cross-tenant write", "needs two tenants in the manifest");
  } else {
    await c.query("begin");
    try {
      await c.query("select set_config('app.org_id', $1, true)", [first.client]);
      await c.query("savepoint probe");
      try {
        await c.query(
          "insert into users (id, org_id, display_name) values (gen_random_uuid(), $1, 'rls-smoke')",
          [second.client],
        );
        add(
          false,
          "cross-tenant write",
          `a row for tenant ${second.key} was accepted from tenant ${first.key}`,
        );
      } catch (e) {
        // Only a refusal (42501) counts: a constraint, a NOT NULL or a type error also stops the
        // insert and would pass silently once the table changes.
        const code = (e as { code?: unknown }).code;
        const message = (e as { message?: unknown }).message;
        if (code === "42501") {
          const rlsRefusal = typeof message === "string" && /row-level security/.test(message);
          add(
            true,
            "cross-tenant write",
            rlsRefusal
              ? "refused by row-level security"
              : "refused (by privilege: the role has no INSERT on users, so row-level security was not exercised)",
          );
        } else {
          add(
            false,
            "cross-tenant write",
            `inconclusive (SQLSTATE ${typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "unknown"}): the probe row was refused for another reason than row-level security`,
          );
        }
      }
    } finally {
      await c.query("rollback");
    }
  }

  // 5. append-only tables: row trigger (UPDATE, DELETE) and truncate trigger enabled, no privilege.
  // A table is append-only when it has a row trigger of reject_append_only_change() for every UPDATE
  // and DELETE (no WHEN, no column list). Other tables use the same function for one column, or only
  // for DELETE and TRUNCATE (rows that move through states), and are not in this set.
  // One exception, by name and by table: `auth_events` may carry `auth_events_guard()` (migration
  // 0049, ADR-005 §2.8), which refuses every UPDATE and DELETE except the DELETE of an event older
  // than 90 days. The same function on any other table is not append-only and is not accepted.
  // A second one, the same way: `erasure_holds` carries `guard_erasure_hold()` (migration 0064,
  // ADR-010 §2.2), which refuses every UPDATE and DELETE except the one change of `erased` from
  // false to true while the org's marker row exists.
  // A third: `receipt_confirmations` carries `receipt_confirmations_guard()` (its migration,
  // ADR-034 §3.3), which refuses every UPDATE and DELETE except the erasure's change of
  // `receipt_payload_sha256` to null, for an org with a marker row.
  const appendOnly = await c.query<{
    tbl: string;
    rows_ok: boolean;
    truncate_ok: boolean;
    can_change: boolean;
  }>(
    `select c.relname::text as tbl,
            coalesce(bool_or(full_row and t.tgenabled in ('O', 'A')), false) as rows_ok,
            coalesce(bool_or(is_truncate and t.tgenabled in ('O', 'A')), false) as truncate_ok,
            (has_any_column_privilege(c.oid, 'UPDATE') or has_table_privilege(c.oid, 'DELETE, TRUNCATE')) as can_change
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_proc p on p.oid = t.tgfoid
       cross join lateral (select (t.tgtype & 1) = 1 and (t.tgtype & 2) = 2 and (t.tgtype & 8) = 8
                                  and (t.tgtype & 16) = 16 and t.tgqual is null
                                  and t.tgattr::text = '' as full_row,
                                  (t.tgtype & 1) = 0 and (t.tgtype & 2) = 2
                                  and (t.tgtype & 32) = 32 as is_truncate) k(full_row, is_truncate)
      where not t.tgisinternal
        and (p.proname = 'reject_append_only_change'
             or (p.pronamespace = 'public'::regnamespace
                 and (p.proname, c.relname) in (('auth_events_guard', 'auth_events'),
                                                ('guard_erasure_hold', 'erasure_holds'),
                                                ('receipt_confirmations_guard', 'receipt_confirmations'))))
      group by c.oid, c.relname
     having bool_or(full_row) order by 1`,
  );
  const known = new Map(appendOnly.rows.map((r) => [r.tbl, r]));
  for (const name of APPEND_ONLY_REVIEWED)
    if (!known.has(name)) add(false, `append-only ${name}`, "no append-only trigger is installed");
  for (const r of appendOnly.rows) {
    const problems = [
      ...(r.rows_ok ? [] : ["the UPDATE/DELETE trigger is missing or disabled"]),
      ...(r.truncate_ok ? [] : ["the TRUNCATE trigger is missing or disabled"]),
      ...(r.can_change ? ["the tenant role has UPDATE, DELETE or TRUNCATE on it"] : []),
    ];
    add(
      problems.length === 0,
      `append-only ${r.tbl}`,
      problems.length === 0 ? "triggers enabled, no change privilege" : problems.join("; "),
    );
  }
  return out;
}

export function format(findings: readonly Finding[]): { code: number; lines: string[] } {
  const lines = findings.map((f) => `${f.ok ? "ok  " : "FAIL"} ${f.check}: ${f.detail}`);
  const bad = findings.filter((f) => !f.ok).length;
  lines.push(
    `rls-smoke: ${String(findings.length - bad)} of ${String(findings.length)} checks passed`,
  );
  return { code: bad === 0 ? 0 : 1, lines };
}

export async function main(
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ code: number; lines: string[] }> {
  const url = env.DATABASE_URL;
  if (url === undefined || url === "")
    return { code: 2, lines: ["rls-smoke: DATABASE_URL (the runtime URL) is required"] };
  if (env.MIGRATION_DATABASE_URL !== undefined)
    return {
      code: 2,
      lines: [
        "rls-smoke: MIGRATION_DATABASE_URL is set: this check must run with the runtime role only",
      ],
    };
  const manifest = parseManifest(
    readFileSync(resolve(import.meta.dirname, "../seed/demo.json"), "utf8"),
  );
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => undefined); // a dropped connection fails the pending query, which is reported
  await client.connect();
  try {
    return format(await rlsSmoke(client, manifest));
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
      console.error("rls-smoke: stopped (details withheld)");
      process.exit(1);
    });
}
