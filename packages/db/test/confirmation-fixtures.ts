// The world of the confirmation tests (ADR-034 §3): two agencies, each with its client orgs, people
// with a role in the client org and (or not) a row in the account org, and receipts that are
// VERIFIED and signed. Shared by the function tests of §3.
import { sql, type SQL } from "drizzle-orm";
import { withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { startDelegated } from "./delegated-fixtures.js";
import { type FreshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

const ISS = "https://levyrail.test";

export interface Client extends Org {
  agency: string;
}

export async function confirmationWorld(pgx: FreshPostgres, label: string) {
  const w = verificationWorld(pgx, label);
  const [k] = await queryRows<{ kid: string }>(
    pgx.admin,
    sql`select (add_receipt_signing_key('lr-202612-' || left(encode(sha256(decode(repeat('11', 32), 'hex')), 'hex'), 8),
          decode(repeat('11', 32), 'hex'), ${ISS}, null)).kid`,
  );
  const kid = k?.kid ?? "";
  /** Setup only: as the owner, with the triggers off. */
  const raw = (q: SQL) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });
  /** Marks the org as erased: the marker row, and the hold its (switched off) trigger would set. */
  const markErased = async (org: string) => {
    await raw(sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id)
                  values (${org}::uuid, now(), gen_random_uuid())`);
    await raw(sql`update erasure_holds set erased = true where org_id = ${org}::uuid`);
  };
  /** Two client orgs of two agencies, or of one (`same`). */
  const clients = async (same = false): Promise<[Client, Client]> => {
    const pair = await w.pair();
    const first = await createOrg(pgx.admin, `${label} agency`);
    const second = same ? first : await createOrg(pgx.admin, `${label} agency 2`);
    const out = [
      { ...pair[0], agency: first },
      { ...pair[1], agency: second },
    ] as [Client, Client];
    for (const c of out)
      await raw(
        sql`update organizations set parent_org_id = ${c.agency}::uuid where id = ${c.org}::uuid`,
      );
    return out;
  };
  const personOf = async (user: string) =>
    (
      await queryRows<{ p: string }>(
        pgx.admin,
        sql`select person_id as p from users where id = ${user}::uuid`,
      )
    )[0]?.p ?? "";
  const join = (org: string, person: string, role: string) =>
    queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into users (id, org_id, display_name, person_id, role)
          values (gen_random_uuid(), ${org}::uuid, 'Person', ${person}::uuid, ${role}) returning id`,
    ).then((r) => r[0]?.id ?? "");
  /** The user, in the client org, of a person with `role` there and a row in the account org. */
  const agent = async (c: Client, role = "approver"): Promise<string> => {
    const user = await w.person(c, role);
    await join(c.agency, await personOf(user), "viewer");
    return user;
  };
  /** The same for the account's holder (ADR-017 §2.5): no row in the account org. */
  const holder = async (c: Client, role = "owner"): Promise<string> => {
    const user = await w.person(c, role);
    await raw(sql`update organizations set kind = 'platform', holder_person_id = ${await personOf(user)}::uuid
                   where id = ${c.agency}::uuid`);
    return user;
  };
  /** A checked confirmation address of `c`, set by `user` (an agency admin), through the functions. */
  const address = async (c: Client, user: string, email = "client@example.test") => {
    const mac = "c".repeat(64);
    const [r] = await withOrg(pgx.app, c.org, async (tx) => {
      await queryRows(
        tx,
        sql`select set_client_confirmation_email(${user}::uuid, ${email}, ${mac})`,
      );
      return queryRows<{ r: string }>(
        tx,
        sql`select check_client_confirmation_email(${user}::uuid, ${mac}) as r`,
      );
    });
    if (r?.r !== "checked") throw new Error(`the address was not checked: ${String(r?.r)}`);
  };
  /** The client's click on the link of request `q`: its row, as the public function will write it. */
  const clientRow = (q: string, withdraws: string | null = null) =>
    queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into receipt_confirmations (id, org_id, action_id, verification_id, receipt_version,
            receipt_payload_sha256, party, withdraws, request_id, confirmed_at)
          select gen_random_uuid(), q.org_id, q.action_id, q.verification_id, q.receipt_version,
                 r.sha256, 'client', ${withdraws}::uuid, q.id, now()
            from confirmation_requests q,
                 lateral (select coalesce(
                   (select c.receipt_payload_sha256 from receipt_confirmations c where c.id = ${withdraws}::uuid),
                   (select x.sha256 from confirmation_receipt(q.org_id, case when q.action_id is null
                      then 'verification' else 'action' end, coalesce(q.action_id, q.verification_id)) x)) as sha256) r
           where q.id = ${q}::uuid returning id`,
    ).then((r) => r[0]?.id ?? "");
  /** A verification decided `verdict` by the worker and, unless told not to, signed by the writer. */
  const verification = async (c: Client, verdict = "VERIFIED", signed = true): Promise<string> => {
    const { id } = await w.create(c);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    const pass = verdict === "VERIFIED";
    const reads = [
      {
        check: "title",
        result: pass ? "pass" : "fail",
        code: pass ? null : "title",
        evidence: { title_sha256: "x" },
        checked_at: "2026-12-24T12:00:03.120Z",
      },
    ];
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${job?.job_id}::uuid, ${job?.claim_token}::uuid,
            ${JSON.stringify(reads)}::jsonb, ${verdict}, ${pass ? null : "title"}, ${pass ? null : "title"},
            'reported', 'obj-1')`,
    );
    if (!signed) return id;
    const [s] = await queryRows<{ job: string; token: string }>(
      pgx.worker,
      sql`select job_id as job, claim_token as token from claim_verification_sign_job(100, 60)
           where verification_id = ${id}::uuid`,
    );
    const [p] = await queryRows<{ p: unknown }>(
      pgx.worker,
      sql`select verification_sign_input(${s?.job}::uuid, ${s?.token}::uuid) as p`,
    );
    const [b] = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select receipt_jcs(${JSON.stringify(p?.p)}::jsonb || jsonb_build_object('iss', ${ISS}::text)) as t`,
    );
    await queryRows(
      pgx.worker,
      sql`select record_verification_signature(${s?.job}::uuid, ${s?.token}::uuid, convert_to(${b?.t}, 'UTF8'),
            sha256(convert_to(${b?.t}, 'UTF8')), ${kid}, decode(repeat('22', 64), 'hex'))`,
    );
    return id;
  };
  /** Stores a signature of the action's content of now as `version` (setup: the triggers are off). */
  const signAction = (c: Client, action: string, version: number) =>
    raw(sql`insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload,
              payload_sha256, signature, basis_event_seq, basis_report_count, signed_at)
            select gen_random_uuid(), ${c.org}::uuid, ${action}::uuid, ${version}, ${kid}, b.p, sha256(b.p),
                   decode(repeat('22', 64), 'hex'), 1, 0, clock_timestamp()
              from (select convert_to(receipt_jcs(receipt_payload_core(${action}::uuid)
                      || jsonb_build_object('iss', ${ISS}::text, 'receipt_version', ${version}::int)), 'UTF8') as p) b`);
  const setAction = (action: string, status: string) =>
    raw(sql`update actions set verification_status = ${status}, execution_status = 'SUCCEEDED',
              closed_at = coalesce(closed_at, now()) where id = ${action}::uuid`);
  /** An action at VERIFIED, signed at version 1. */
  const action = async (c: Client): Promise<string> => {
    const { action: id } = await startDelegated(pgx.app, c, c.keys[0]);
    await setAction(id, "VERIFIED");
    await signAction(c, id, 1);
    return id;
  };
  return { ...w, kid, raw, markErased, clients, personOf, join, agent, holder, address, clientRow, verification, action, signAction, setAction }; // prettier-ignore
}
