// REAL POSTGRES: migration 0068 (LEV-010 slice L3b; ADR-010 §2.4, §2.7, §2.9;
// docs/lev-010/spec-erasure.md §3, §5, §8): `erase_account()`. Two accounts, "alpha" and "bravo",
// each one person, an account org with a site and a client org under it. Everything a customer
// typed carries the account's word, so "nothing of alpha is left" is a search of every table.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionSnapshots,
  beginIdempotent,
  claimJobs,
  completeIdempotent,
  costAlerts,
  kekFromBytes,
  policies,
  registerWebhookEndpoint,
  runTokenExpiry,
  setKillSwitch,
  setWalletLimit,
  withOrg,
  setReportBranding,
  writeNotificationSettings,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));
const NOW = new Date("2027-03-04T10:00:00Z");

interface Account extends DelegatedTenant {
  word: string;
  person: string;
  child: string;
  session: string;
  piiKey: string;
  started: StartedAction;
}

/** Every table with `org_id` belongs to exactly one of these (spec §5 "fail closed", §8 item 6). */
const HANDLED = [
  // sign-in and credentials
  "api_keys",
  "approval_prompts",
  "chat_deliveries",
  "chat_identities",
  "chat_link_codes",
  "chat_prompt_edits",
  "client_confirmation_emails",
  "email_checks",
  "notification_destinations",
  "oauth_flows",
  "report_branding",
  "sessions",
  // mutable tenant content
  "cms_site_secrets",
  "confirmation_anchor_leaves",
  "confirmation_requests",
  "confirmation_signatures",
  "connector_account_objects",
  "connector_pending_secrets",
  "connector_accounts",
  "connector_secrets",
  "evidence_packs",
  "idempotency_keys",
  "receipt_anchor_leaves",
  "receipt_confirmations",
  "receipt_signatures",
  "report_export_events",
  "slack_installation_secrets",
  "slack_installations",
  "verification_anchor_leaves",
  // 0203 (R6PD-2, ADR-010 §2.11): the caller's keys become their tombstone (erasure_redact_keys).
  "actions",
  "execution_tokens",
  // 0151 (ADR-032 §3.9): payload and external become the tombstone; hashes and verdicts stay.
  "verifications",
  "wallet_limits",
  "webhook_endpoints",
  // vault
  "pii_subject_keys",
  // written by the erasure itself
  "api_key_events",
  "erasure_holds",
  "org_content_erasures",
  "pii_erasure_log",
];
/** Kept: ids, states, hashes, amounts and times only, or kept on a legal basis (data-map.md). */
const KEPT = [
  "allocations",
  "anomaly_alerts",
  "anomaly_locks",
  "anomaly_settings",
  "anomaly_settings_events",
  "approvals",
  "auth_events",
  "budget_spent_months",
  "budgets",
  "chat_press_refusals",
  "cms_drafts",
  "confirmation_events",
  "confirmation_request_mails",
  "confirmation_sign_jobs",
  "connector_evidence_keys",
  "cost_entries",
  "cost_reservations",
  "erasure_gates",
  "evidence_pack_sign_jobs",
  "facts_snapshots",
  "identifiers",
  "inbox_events",
  "inbox_processing",
  "jobs",
  "ledger_entries",
  "legal_holds",
  "model_operations",
  "notification_settings",
  "notification_settings_events",
  "org_daily_usage",
  // F16-48 + L1-1 (0194): an org's slow site, ids and times only.
  "org_site_slowness",
  "payout_items",
  "payouts",
  "pii_values",
  "policy_heads",
  "publish_attempts",
  "quote_bindings",
  "quote_events",
  // 0097: which action was made public or withdrawn, by whom and when, and a random id; no text.
  // An erased org's receipts are never public (receipt_publishable).
  "receipt_publications",
  // 0185: the same for a verification's public page; an erased org's are never public
  // (verification_publishable).
  "verification_publications",
  "report_branding_events",
  // 0086: a kind, a closed reason and a time of a connector account; no text.
  "connector_account_events",
  "settlements",
  "supplies",
  "supply_events",
  "tax_determinations",
  "tax_quote_options",
  "tax_quotes",
  "tax_registrations",
  "tax_settings",
  "usage_records",
  "vat_checks",
  "verification_events",
  "verification_jobs",
  "verification_mismatches",
  "verification_sign_jobs",
  "verification_signatures",
  "wallet_spend",
  "wallet_spend_events",
  "webhook_endpoint_events",
  "x402_reports",
  // LEV-005a archive, legal basis 6(1)(c), retention by tax law (docs/privacy/data-map.md)
  "parties",
  "raw_events",
  "transactions",
];

describePg("erase_account (0068, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let A: Account;
  let B: Account;

  const account = async (word: string): Promise<Account> => {
    const t = await delegatedTenant(pgx, word, 100_000_000n);
    const child = await createOrg(pgx.admin, `${word} client`, "seller", t.org);
    await pgx.admin.execute(
      sql`update organizations set name = ${`${word}'s account`} where id = ${t.org}::uuid`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name) values (gen_random_uuid(), ${child}::uuid, ${`${word} clerk`})`,
    );
    const ids = await queryRows<{ person: string; user_id: string; session: string; k: string }>(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`owner@${word}.example`}) returning id),
               u as (insert into users (id, org_id, display_name, person_id)
                     select gen_random_uuid(), ${t.org}::uuid, ${`${word} owner`}, p.id from p returning id, person_id),
               s as (insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
                     select gen_random_uuid(), ${t.org}::uuid, u.id, u.person_id, ${hex(`s:${word}`)}, ${hex(`ip:${word}`)},
                            now(), now() + interval '1 hour' from u returning id),
               m as (insert into magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at)
                     values (gen_random_uuid(), ${`owner@${word}.example`}, ${hex(`m:${word}`)}, ${hex(`ip:${word}`)},
                             now(), now() + interval '10 minutes')),
               k as (insert into pii_subject_keys (id, org_id, subject_ref, wrapped_dek, kek_id)
                     values (gen_random_uuid(), ${child}::uuid, ${`party:${t.user}`}, '\\x0102'::bytea, 'kek-1') returning id)
          select u.person_id as person, u.id as user_id, s.id as session, k.id as k from u, s, k`,
    );
    const row = ids[0];
    if (!row) throw new Error("fixture: no account rows");
    // ADR-011 §2.9 (0072): a provider identity of the person, a one-time token that carries it
    // under ANOTHER address (§2.3 rule 1), and a connect flow of the org that points to the session.
    await pgx.admin.execute(
      sql`with i as (insert into user_identities (id, person_id, provider, subject, created_at, last_used_at)
                     values (gen_random_uuid(), ${row.person}::uuid, 'github', ${`gh-${word}`}, now(), now())),
               m as (insert into magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at,
                                                    identity_provider, identity_subject, binding_hash)
                     values (gen_random_uuid(), ${`moved@${word}.example`}, ${hex(`mi:${word}`)}, ${hex(`ip:${word}`)},
                             now(), now() + interval '60 seconds', 'github', ${`gh-${word}`}, ${hex(`b:${word}`)}))
          insert into oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at,
                                   org_id, user_id, session_id, host)
          values (gen_random_uuid(), 'connect', 'shopify', ${hex(`st:${word}`)}, ${hex(`ip:${word}`)}, now(),
                  now() + interval '10 minutes', ${t.org}::uuid, ${row.user_id}::uuid, ${row.session}::uuid,
                  ${`${word}-shop.myshopify.com`})`,
    );
    // f2 §2 (0074): a linked chat account of the user (its handle is personal data) and an open
    // link code.
    await pgx.admin.execute(
      sql`with c as (insert into chat_link_codes (id, org_id, user_id, provider, code_hmac, created_at, expires_at)
                     values (gen_random_uuid(), ${t.org}::uuid, ${row.user_id}::uuid, 'telegram', ${hex(`cl:${word}`)},
                             now(), now() + interval '10 minutes'))
          insert into chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${row.user_id}::uuid, 'telegram', ${`tg-${word}`}, ${`chat-${word}`},
                  ${`@${word}_owner`}, 'pending', now())`,
    );
    // F3 §3 (0079): the agency's report branding (free text); its event (no text) is kept.
    await withOrg(app, t.org, (tx) =>
      setReportBranding(tx, {
        userId: row.user_id,
        displayName: `${word} agency`,
        logoUrl: `https://cdn.${word}.example/logo.png`,
        accentColor: null,
        footerText: `Write to owner@${word}.example`,
      }),
    );
    // f2 §5 (0075): an address the org verified and the destination made of it; the settings
    // row and its event (ids, hashes and switches only) are kept.
    await pgx.admin.execute(
      sql`insert into email_checks (id, org_id, user_id, email, token_hash, created_at, expires_at, used_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${row.user_id}::uuid, ${`alerts@${word}.example`},
                  ${hex(`ec:${word}`)}, now(), now() + interval '1 hour', now())`,
    );
    await withOrg(app, t.org, (tx) =>
      writeNotificationSettings(tx, {
        userId: row.user_id,
        chatEnabled: true,
        chatCeiling: null,
        destinations: [
          {
            channel: "email",
            destination: `alerts@${word}.example`,
            events: ["kill_switch_on"],
            enabled: true,
          },
        ],
      }),
    );
    const done = await startDelegated(app, t, t.keys[0]);
    // f2 §3 (0077): a prompt of that action for the linked chat account and its message.
    await pgx.admin.execute(
      sql`with p as (insert into approval_prompts (id, org_id, action_id, identity_id, provider, snapshot_hash,
                                                   with_buttons, created_at, expires_at)
                     select gen_random_uuid(), ${t.org}::uuid, ${done.action}::uuid, i.id, 'telegram', ${hex(`pr:${word}`)},
                            true, now(), now() + interval '1 hour'
                       from chat_identities i where i.org_id = ${t.org}::uuid
                     returning id)
          insert into chat_deliveries (id, org_id, kind, channel, destination, source_id, prompt_id, status,
                                       attempt, created_at, expires_at, next_attempt_at)
          select gen_random_uuid(), ${t.org}::uuid, 'approval_pending', 'telegram', ${`chat-${word}`}, p.id, p.id,
                 'pending', 0, now(), now() + interval '1 hour', now() from p`,
    );
    await reportDelegated(app, done, "failed");
    // The customer's own switch, on and off again (its reasons are content).
    await setKillSwitch(app, t.org, {
      userId: t.user,
      scope: "org",
      apiKeyId: null,
      state: "on",
      reason: `${word} says stop`,
    });
    await setKillSwitch(app, t.org, {
      userId: t.user,
      scope: "org",
      apiKeyId: null,
      state: "off",
      reason: `${word} says go`,
    });
    // Under way when the request comes in: it is reported before the erasure may run.
    const started = await startDelegated(app, t, t.keys[1]);
    await withOrg(pgx.admin, t.org, async (tx) => {
      await tx.insert(actionSnapshots).values({
        orgId: t.org,
        actionId: done.action,
        schemaVersion: "levyrail.action.v1",
        content: { title: `${word} words` },
        hash: hex(`snap:${word}`),
      });
      await tx.insert(policies).values({
        orgId: t.org,
        document: { schema: "levyrail.policy.v9", note: `policy of ${word}` },
        documentHash: hex(`policy:${word}`),
        createdByUserId: t.user,
      });
      await tx
        .insert(costAlerts)
        .values({ orgId: t.org, operationId: done.op, kind: "usage_mismatch", data: { word } });
    });
    await setWalletLimit(app, t.org, t.user, {
      network: "eip155:8453",
      asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      wallet: "0x1111111111111111111111111111111111111111",
      maxPerPayment: 5n,
      maxPerDay: 50n,
      maxPerMonth: null,
      allowedRecipients: ["0x2222222222222222222222222222222222222222"],
    });
    await withOrg(app, t.org, async (tx) => {
      await registerWebhookEndpoint(
        tx,
        kek,
        t.org,
        `https://hooks.${word}.example/h`,
        ["*"],
        row.user_id,
      );
      await beginIdempotent(tx, t.org, "k1", "POST", "/v1/x", hex(`k1:${word}`), NOW);
      await completeIdempotent(tx, t.org, "k1", 201, { said: `${word} response` });
      await tx.execute(
        sql`select connect_connector_account(gen_random_uuid(), ${t.user}::uuid, 'shopify', ${`${word} shop`},
              ${`${word}-shop.myshopify.com`}, 'key-1', '\\x000102030405060708090a0b'::bytea, decode(repeat('0a', 20), 'hex'))`,
      );
    });
    return {
      ...t,
      word,
      person: row.person,
      child,
      session: row.session,
      piiKey: row.k,
      started,
    };
  };

  const tables = () =>
    queryRows<{ t: string; org: boolean }>(
      pgx.admin,
      sql`select c.relname as t,
                 exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'org_id'
                           and not a.attisdropped) as org
          from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by 1`,
    );
  /** One checksum per table: of all its rows, or of the rows of `orgs`. */
  const sums = async (orgs?: string[]): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const { t, org } of await tables()) {
      if (orgs && !org) continue;
      const where = orgs ? `where r.org_id in (${orgs.map((o) => `'${o}'`).join(",")})` : "";
      const rows = await queryRows<{ s: string | null; n: string }>(
        pgx.admin,
        sql.raw(
          `select md5(string_agg(to_jsonb(r)::text, '|' order by to_jsonb(r)::text)) as s, count(*) as n
           from ${t} r ${where}`,
        ),
      );
      out[t] = `${rows[0]?.n ?? "0"}:${rows[0]?.s ?? ""}`;
    }
    return out;
  };
  /** Tables that still hold `word` anywhere in a row, with the number of such rows. */
  const mentions = async (word: string): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const { t } of await tables()) {
      const rows = await queryRows<{ n: string }>(
        pgx.admin,
        sql.raw(`select count(*) as n from ${t} r where to_jsonb(r)::text ilike '%${word}%'`),
      );
      const n = Number(rows[0]?.n ?? "0");
      if (n > 0) out[t] = n;
    }
    return out;
  };
  const erase = async (person: string, dry: boolean | null): Promise<Record<string, number>> => {
    const r = await pgx.adminPool.query<{ class: string; rows: string }>(
      dry === null
        ? "select class, rows from erase_account($1::uuid, 'operator one', 'customer request #1')"
        : "select class, rows from erase_account($1::uuid, 'operator one', 'customer request #1', $2)",
      dry === null ? [person] : [person, dry],
    );
    return Object.fromEntries(r.rows.map((x) => [x.class, Number(x.rows)]));
  };
  const lock = (t: Account) =>
    pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [
      t.org,
    ]);
  /** The agent reports the action that was under way, and the worker runs what is queued. */
  const settle = async (t: Account) => {
    await reportDelegated(app, t.started, "failed");
    await drain();
  };
  const drain = async () => {
    const at = new Date(Date.now() + 24 * 3_600_000);
    for (const j of await claimJobs(app, at, 600, 100, ["token_expiry"]))
      await withOrg(app, j.orgId, (tx) => runTokenExpiry(tx, j, at));
  };
  const requests = () =>
    queryRows<{ person_id: string; org_ids: string[]; email_sha256: string; counts: unknown }>(
      pgx.admin,
      sql`select person_id, org_ids, email_sha256, counts from erasure_requests order by created_at`,
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    A = await account("alpha");
    B = await account("bravo");
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("every table with org_id is classified: content catalog, handled by erase_account, or kept", async () => {
    const all = (await tables()).filter((x) => x.org).map((x) => x.t);
    const catalog = (
      await queryRows<{ tbl: string }>(pgx.admin, sql`select distinct tbl from erasure_columns`)
    ).map((r) => r.tbl);
    const classified = [...catalog, ...HANDLED, ...KEPT];
    expect(new Set(classified).size).toBe(classified.length);
    expect([...classified].sort()).toEqual(all);
  });

  it("no runtime role can run it", async () => {
    const rows = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*) as n from pg_proc p, (values ('levyrail_app'), ('levyrail_auth'), ('levyrail_ops'), ('public')) r(name)
          where p.proname in ('erase_account', 'erasure_apply') and has_function_privilege(r.name, p.oid, 'execute')`,
    );
    expect(rows[0]?.n).toBe("0");
    await expectDbError(
      withOrg(app, A.org, (tx) =>
        tx.execute(sql`select * from erase_account(${A.person}::uuid, 'me', 'because')`),
      ),
      /permission denied/,
    );
  });

  it("refuses, and changes nothing: unknown person, bad operator text, account not locked, action under way, legal hold, a second person", async () => {
    const before = await sums();
    await expectDbError(
      erase("00000000-0000-7000-8000-000000000000", false),
      /erase_account: no_such_person/,
    );
    await expectDbError(
      pgx.adminPool.query("select * from erase_account($1::uuid, '', 'x', false)", [A.person]),
      /erase_account: requested_by and reason/,
    );
    await expectDbError(erase(A.person, false), /erase_account: account_not_locked/);
    await settle(A);
    await settle(B);
    // A hold that has ended does not stop a request.
    await pgx.admin.execute(
      sql`insert into legal_holds (id, org_id, subject_key_id, reason, held_from, held_until)
          values (gen_random_uuid(), ${A.child}::uuid, ${A.piiKey}::uuid, 'court order, lifted',
                  now() - interval '2 days', now() - interval '1 day')`,
    );
    // An action under way (its token is out), or any job still queued: the request waits.
    const F = await account("foxtrot");
    await lock(F);
    await expectDbError(erase(F.person, false), /erase_account: refused_active_actions/);
    await expectDbError(erase(F.person, true), /erase_account: refused_active_actions/);
    // Its token was revoked by the lock and the worker has closed the job: the outcome is
    // unknown, and an unknown outcome is never erased (hard rule 5).
    await drain();
    expect(
      await queryRows(
        pgx.admin,
        sql`select 1 from jobs where org_id = ${F.org}::uuid and status in ('queued', 'claimed')
              and kind not in ('receipt_sign', 'receipt_resign')`,
      ),
    ).toEqual([]);
    await expectDbError(erase(F.person, false), /erase_account: refused_active_actions/);
    // Reported, but its token_expiry job has not run yet.
    const G = await account("golf");
    await reportDelegated(app, G.started, "failed");
    await lock(G);
    await expectDbError(erase(G.person, false), /erase_account: refused_active_actions/);
    await lock(A);
    await lock(B);
    const locked = await sums();

    // A legal hold on a subject of the client org stops the whole request (Art. 17(3)).
    const E = await account("echo");
    await settle(E);
    await lock(E);
    // A client org created after the lock is not locked: the account is not locked as a whole.
    await createOrg(pgx.admin, "echo late client", "seller", E.org);
    await expectDbError(erase(E.person, false), /erase_account: account_not_locked/);
    await lock(E);
    await pgx.admin.execute(
      sql`insert into legal_holds (id, org_id, subject_key_id, reason, held_from)
          values (gen_random_uuid(), ${E.child}::uuid, ${E.piiKey}::uuid, 'court order', now() - interval '1 day')`,
    );
    const held = await sums([E.org, E.child]);
    await expectDbError(erase(E.person, false), /erase_account: refused_legal_hold/);
    expect(await sums([E.org, E.child])).toEqual(held);

    // Another person signs in to the same org: the request of one is not the erasure of both.
    const reported = await sums();
    const other = await queryRows<{ id: string }>(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), 'second@charlie.example') returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${B.child}::uuid, 'charlie', p.id from p returning person_id as id`,
    );
    expect(other).toHaveLength(1);
    await expectDbError(erase(B.person, false), /erase_account: refused_shared_account/);

    // Nothing of the refusals is left but the user row this test itself wrote.
    expect(before).not.toEqual(locked);
    const now = await sums();
    for (const t of Object.keys(reported)) {
      if (["people", "users"].includes(t)) continue;
      expect(now[t], t).toBe(reported[t]);
    }
  });

  it("a dry run (the default) returns the counts and changes nothing", async () => {
    const before = await sums();
    const counts = await erase(A.person, null);
    expect(counts).toEqual(await erase(A.person, true));
    expect(await sums()).toEqual(before);
    expect(await requests()).toEqual([]);
    expect(counts).toMatchObject({
      api_keys_revoked: 2,
      sessions_deleted: 1,
      magic_links_deleted: 2,
      oauth_flows_deleted: 1,
      user_identities_deleted: 1,
      chat_deliveries_deleted: 2,
      approval_prompts_deleted: 1,
      chat_link_codes_deleted: 1,
      chat_identities_deleted: 1,
      notification_destinations_deleted: 1,
      email_checks_deleted: 1,
      report_branding_deleted: 1,
      webhook_endpoints_closed: 1,
      connector_accounts_closed: 1,
      connector_secrets_deleted: 1,
      wallet_limits_closed: 1,
      people: 1,
      organizations: 2,
      "content:action_snapshots": 1,
      "content:policies": 1,
      "content:cost_alerts": 1,
      "content:users": 3,
    });
    expect(counts.idempotency_keys_deleted).toBeGreaterThan(0);
    expect(counts.pii_subjects_shredded).toBeGreaterThan(1);
  });

  it("the real run: nothing of alpha is left anywhere, the ledger keeps its shape, bravo is bit for bit the same", async () => {
    const dry = await erase(A.person, true);
    const bBefore = await sums([B.org, B.child]);
    const bWords = await mentions("bravo");
    const kept = await queryRows<{ k: string; v: string }>(
      pgx.admin,
      sql`select 'actions' as k, md5(string_agg((to_jsonb(a) - 'idempotency_key')::text, '|' order by a.id)) as v from actions a where a.org_id = ${A.org}::uuid
          union all select 'approvals', md5(string_agg(to_jsonb(a)::text, '|' order by a.id)) from approvals a where a.org_id = ${A.org}::uuid
          union all select 'cost_events', md5(string_agg((to_jsonb(a) - 'reason' - 'data')::text, '|' order by a.id)) from cost_events a where a.org_id = ${A.org}::uuid
          union all select 'action_events', md5(string_agg((to_jsonb(a) - 'reason' - 'data')::text, '|' order by a.id)) from action_events a where a.org_id = ${A.org}::uuid
          union all select 'snapshot hashes', md5(string_agg(a.hash, '|' order by a.hash)) from action_snapshots a where a.org_id = ${A.org}::uuid
          order by 1`,
    );
    expect(Object.keys(await mentions("alpha")).length).toBeGreaterThan(8);

    const authBefore = await queryRows<{ row: string }>(
      pgx.admin,
      sql`select to_jsonb(a)::text as row from auth_events a where a.org_id = ${A.org}::uuid order by 1`,
    );

    const counts = await erase(A.person, false);
    expect(counts).toEqual(dry);

    // The auth log keeps every row it had; the revoke path appends its own (opaque ids only).
    const authAfter = await queryRows<{ row: string; kind: string }>(
      pgx.admin,
      sql`select to_jsonb(a)::text as row, a.kind from auth_events a where a.org_id = ${A.org}::uuid order by 1`,
    );
    const had = new Set(authBefore.map((r) => r.row));
    expect(authAfter.filter((r) => had.has(r.row))).toHaveLength(authBefore.length);
    expect([...new Set(authAfter.filter((r) => !had.has(r.row)).map((r) => r.kind))]).toEqual([
      "api_key_revoked",
    ]);

    expect(await mentions("alpha")).toEqual({});
    expect(await mentions("bravo")).toEqual(bWords);
    // ADR-011 §5 test 11: no identity of the person and no flow of the org is left; bravo's stay.
    expect(
      await queryRows<{ t: string; who: string }>(
        pgx.admin,
        sql`select 'user_identities' as t, person_id::text as who from user_identities
              where person_id in (${A.person}::uuid, ${B.person}::uuid)
            union all select 'oauth_flows', org_id::text from oauth_flows
              where org_id in (${A.org}::uuid, ${B.org}::uuid)
            union all select 'approval_prompts', org_id::text from approval_prompts
              where org_id in (${A.org}::uuid, ${B.org}::uuid)
            union all select 'chat_deliveries', org_id::text from chat_deliveries
              where org_id in (${A.org}::uuid, ${B.org}::uuid)
            union all select 'chat_identities', org_id::text from chat_identities
              where org_id in (${A.org}::uuid, ${B.org}::uuid)
            union all select 'chat_link_codes', org_id::text from chat_link_codes
              where org_id in (${A.org}::uuid, ${B.org}::uuid)
            union all select 'email_checks', org_id::text from email_checks
              where org_id in (${A.org}::uuid, ${B.org}::uuid)
            union all select 'notification_destinations', org_id::text from notification_destinations
              where org_id in (${A.org}::uuid, ${B.org}::uuid)
            union all select 'notification_settings_events', org_id::text from notification_settings_events
              where org_id in (${A.org}::uuid, ${B.org}::uuid)
            union all select 'report_branding', org_id::text from report_branding
              where org_id in (${A.org}::uuid, ${B.org}::uuid)
            union all select 'report_branding_events', org_id::text from report_branding_events
              where org_id in (${A.org}::uuid, ${B.org}::uuid)
            union all select 'magic_link_tokens', identity_subject from magic_link_tokens
              where identity_subject in ('gh-alpha', 'gh-bravo')
            order by 1`,
      ),
    ).toEqual([
      { t: "approval_prompts", who: B.org },
      { t: "chat_deliveries", who: B.org },
      { t: "chat_deliveries", who: B.org },
      { t: "chat_identities", who: B.org },
      { t: "chat_link_codes", who: B.org },
      { t: "email_checks", who: B.org },
      { t: "magic_link_tokens", who: "gh-bravo" },
      { t: "notification_destinations", who: B.org },
      { t: "notification_settings_events", who: A.org },
      { t: "notification_settings_events", who: B.org },
      { t: "oauth_flows", who: B.org },
      { t: "report_branding", who: B.org },
      { t: "report_branding_events", who: A.org },
      { t: "report_branding_events", who: B.org },
      { t: "user_identities", who: B.person },
    ]);
    expect(await sums([B.org, B.child])).toEqual(bBefore);
    const keptAfter = await queryRows<{ k: string; v: string }>(
      pgx.admin,
      sql`select 'actions' as k, md5(string_agg((to_jsonb(a) - 'idempotency_key')::text, '|' order by a.id)) as v from actions a where a.org_id = ${A.org}::uuid
          union all select 'approvals', md5(string_agg(to_jsonb(a)::text, '|' order by a.id)) from approvals a where a.org_id = ${A.org}::uuid
          union all select 'cost_events', md5(string_agg((to_jsonb(a) - 'reason' - 'data')::text, '|' order by a.id)) from cost_events a where a.org_id = ${A.org}::uuid
          union all select 'action_events', md5(string_agg((to_jsonb(a) - 'reason' - 'data')::text, '|' order by a.id)) from action_events a where a.org_id = ${A.org}::uuid
          union all select 'snapshot hashes', md5(string_agg(a.hash, '|' order by a.hash)) from action_snapshots a where a.org_id = ${A.org}::uuid
          order by 1`,
    );
    expect(keptAfter).toEqual(kept);

    const state = await queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select
            (select email = 'erased+' || id::text || '@erased.invalid' and deleted_at is not null from people where id = ${A.person}::uuid) as person,
            (select array_agg(name order by name) from organizations where id in (${A.org}::uuid, ${A.child}::uuid)) as org_names,
            (select count(*)::int from api_keys where org_id = ${A.org}::uuid and revoked_at is null) as live_keys,
            (select count(*)::int from sessions where org_id = ${A.org}::uuid) as sessions,
            (select count(*)::int from idempotency_keys where org_id = ${A.org}::uuid) as idem,
            (select count(*)::int from connector_secrets where org_id = ${A.org}::uuid) as secrets,
            (select jsonb_agg(jsonb_build_object('label', label, 'host', host = 'erased-' || id::text || '.myshopify.com', 'revoked', revoked_at is not null))
               from connector_accounts where org_id = ${A.org}::uuid) as connectors,
            (select jsonb_agg(jsonb_build_object('url', url = 'https://erased.invalid/' || id::text, 'active', active))
               from webhook_endpoints where org_id = ${A.org}::uuid) as hooks,
            (select jsonb_agg(jsonb_build_object('p', max_per_payment, 'd', max_per_day, 'm', max_per_month, 'r', allowed_recipients, 'w', wallet))
               from wallet_limits where org_id = ${A.org}::uuid) as limits,
            (select count(*)::int from pii_subject_keys where org_id in (${A.org}::uuid, ${A.child}::uuid) and wrapped_dek is not null) as live_pii,
            (select count(*)::int from org_content_erasures where org_id in (${A.org}::uuid, ${A.child}::uuid)) as markers,
            org_locked(${A.org}::uuid) and org_locked(${A.child}::uuid) as locked`,
    );
    expect(state[0]).toEqual({
      person: true,
      org_names: ["Erased account", "Erased account"],
      live_keys: 0,
      sessions: 0,
      idem: 0,
      secrets: 0,
      connectors: [{ label: "erased", host: true, revoked: true }],
      hooks: [{ url: true, active: false }],
      limits: [{ p: 0, d: 0, m: 0, r: [], w: "0x1111111111111111111111111111111111111111" }],
      live_pii: 0,
      markers: 2,
      locked: true,
    });
    const reqs = await requests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({
      person_id: A.person,
      org_ids: [A.org, A.child].sort(),
      counts,
    });
    const sha = await queryRows<{ h: string }>(
      pgx.admin,
      sql`select encode(sha256(convert_to('owner@alpha.example', 'UTF8')), 'hex') as h`,
    );
    expect(reqs[0]?.email_sha256).toBe(sha[0]?.h);
    // The ledgers are append-only again, for the owner too.
    await expectDbError(
      pgx.admin.execute(sql`update action_events set reason = 'x' where org_id = ${A.org}::uuid`),
      /append-only/,
    );
  });

  it("the exception of the two guarded mutable tables needs the marker too", async () => {
    const on = "select set_config('levyrail.erasure', 'on', true)";
    for (const stmt of [
      `update webhook_endpoints set url = 'https://erased.invalid/' || id::text, active = false where org_id = '${B.org}'`,
      `update connector_accounts set label = 'erased', host = 'erased-' || id::text || '.myshopify.com',
         revoked_at = now(), revoked_by_user_id = created_by_user_id where org_id = '${B.org}'`,
    ]) {
      const c = await pgx.adminPool.connect();
      try {
        await c.query("begin");
        await c.query(on);
        await expectDbError(c.query(stmt), /the only (allowed )?change is/);
      } finally {
        await c.query("rollback");
        c.release();
      }
    }
    // With the marker and the setting, still nothing but the tombstone.
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query(on);
      await expectDbError(
        c.query(
          `update webhook_endpoints set url = 'https://elsewhere.example/h' where org_id = '${A.org}'`,
        ),
        /the only allowed change is/,
      );
    } finally {
      await c.query("rollback");
      c.release();
    }
  });

  it("a second run returns the stored counts and writes nothing", async () => {
    const before = await sums();
    const stored = (await requests())[0]?.counts;
    expect(await erase(A.person, false)).toEqual(stored);
    expect(await erase(A.person, true)).toEqual(stored);
    expect(await sums()).toEqual(before);
  });

  it("a kill-switch setter under way on a CLIENT org holds the erasure back until it commits", async () => {
    // C4's nit on #876: erasure_guard_switch_reason relies on the erasure holding the switch's
    // hold row of EVERY erased org, the client orgs included, not only the account's.
    const H = await account("hotel");
    await settle(H);
    await lock(H);
    const setter = await pgx.adminPool.connect();
    let running: Promise<Record<string, number>>;
    try {
      await setter.query("begin");
      // What a setter on the client org holds until it commits (0039).
      const held = await setter.query(
        "select 1 from kill_switch_locks where scope_key = $1 for update",
        [`org:${H.child}`],
      );
      expect(held.rowCount).toBe(1);
      running = erase(H.person, false);
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        const w = await queryRows<{ n: string }>(
          pgx.admin,
          sql`select count(*)::text as n from pg_stat_activity
              where wait_event_type = 'Lock' and query like '%erase_account%' and pid <> pg_backend_pid()`,
        );
        waiting = w[0]?.n !== "0";
        if (!waiting) await new Promise((r) => setTimeout(r, 50));
      }
      expect(waiting).toBe(true);
      // Nothing of the erasure is visible while the setter runs.
      const during = await queryRows<{ gone: boolean; markers: number }>(
        pgx.admin,
        sql`select (select deleted_at is not null from people where id = ${H.person}::uuid) as gone,
                   (select count(*)::int from org_content_erasures
                     where org_id in (${H.org}::uuid, ${H.child}::uuid)) as markers`,
      );
      expect(during).toEqual([{ gone: false, markers: 0 }]);
      await setter.query("commit");
    } finally {
      setter.release();
    }
    await running;
    const after = await queryRows<{ gone: boolean; markers: number }>(
      pgx.admin,
      sql`select (select deleted_at is not null from people where id = ${H.person}::uuid) as gone,
                 (select count(*)::int from org_content_erasures
                   where org_id in (${H.org}::uuid, ${H.child}::uuid)) as markers`,
    );
    expect(after).toEqual([{ gone: true, markers: 2 }]);
  });

  it("an unlock under way decides before the erasure reads the lock; a content write waits for the erasure and is stored erased", async () => {
    // Bravo is locked and has no action under way; charlie's user row is in its client org, so
    // it is erased through a fresh account instead.
    const C = await account("delta");
    await settle(C);
    await lock(C);

    // 1. unlock_account has not committed: erase_account waits for it, then refuses.
    const u = await pgx.adminPool.connect();
    const e = await pgx.adminPool.connect();
    try {
      await u.query("begin");
      await u.query("select unlock_account($1::uuid, 'operator two', 'mistake')", [C.org]);
      await e.query("set lock_timeout = '20s'");
      let settled = false;
      const run = e
        .query("select * from erase_account($1::uuid, 'operator one', 'request', false)", [
          C.person,
        ])
        .finally(() => {
          settled = true;
        });
      // The refusal is awaited from now on: it can arrive before the await of the commit below
      // returns, and a rejection nobody listens to yet is an unhandled one.
      const refused = expectDbError(run, /erase_account: account_not_locked/);
      await new Promise((r) => setTimeout(r, 400));
      expect(settled).toBe(false);
      await u.query("commit");
      await refused;
      expect(Object.keys(await mentions("delta")).length).toBeGreaterThan(8);

      // 1b. A write of the org is under way: the erasure waits for it before it changes
      // anything, and so erases what that write stored.
      await lock(C);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let inside: () => void = () => undefined;
      const entered = new Promise<void>((r) => {
        inside = r;
      });
      const early = withOrg(app, C.org, async (tx) => {
        await beginIdempotent(tx, C.org, "early", "POST", "/v1/x", hex("early"), NOW);
        await completeIdempotent(tx, C.org, "early", 201, { said: "early delta response" });
        inside();
        await gate;
      });
      await entered;
      let erased = false;
      const waiting = e
        .query<{ class: string; rows: string }>(
          "select * from erase_account($1::uuid, 'operator one', 'request', true)",
          [C.person],
        )
        .finally(() => {
          erased = true;
        });
      await new Promise((r) => setTimeout(r, 400));
      expect(erased).toBe(false);
      release();
      await early;
      const seen = await waiting;
      expect(Number(seen.rows.find((x) => x.class === "idempotency_keys_deleted")?.rows)).toBe(2);

      // 2. The erasure has not committed: a content write of the org and an unlock both wait.
      await e.query("begin");
      await e.query("select * from erase_account($1::uuid, 'operator one', 'request', false)", [
        C.person,
      ]);
      let wrote = false;
      const write = withOrg(app, C.org, async (tx) => {
        await beginIdempotent(tx, C.org, "late", "POST", "/v1/x", hex("late"), NOW);
        await completeIdempotent(tx, C.org, "late", 201, { said: "late delta response" });
      }).finally(() => {
        wrote = true;
      });
      let unlocked = false;
      const unlock = u
        .query("select unlock_account($1::uuid, 'operator two', 'mistake')", [C.org])
        .finally(() => {
          unlocked = true;
        });
      await new Promise((r) => setTimeout(r, 400));
      expect([wrote, unlocked]).toEqual([false, false]);
      await e.query("commit");
      await write;
      await unlock;
      expect(await mentions("delta")).toEqual({});
    } finally {
      u.release();
      e.release();
    }
  });
});
