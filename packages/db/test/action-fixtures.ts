import { createHash, randomUUID } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import {
  type Db,
  approvals,
  jobs,
  actionAgents,
  actionEvents,
  actions,
  cmsDrafts,
  cmsSites,
  users,
  workflows,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { first } from "./pglite.js";

export const hex = (s: string): string => createHash("sha256").update(s).digest("hex");
export const T0 = new Date("2027-03-04T10:00:00Z");

export interface Tenant {
  org: string;
  agent: string;
  user: string;
  site: string;
  drafts: string[];
}

/**
 * A user of `orgId` with a person of its own (never shared with another user or tenant): a user
 * with no person reads as `viewer` (0109). Only the owner of `users` may link one (0027), so for
 * this one insert a caller on the app connection steps back to the connection's own superuser role;
 * both settings are local to the caller's transaction, and every other row keeps the app role.
 */
export async function personUser(
  db: Db,
  orgId: string,
  displayName: string,
  role = "owner",
): Promise<string> {
  const read = async (q: SQL) => first(((await db.execute(q)) as { rows: { v: string }[] }).rows).v;
  const was = await read(sql`select current_setting('role') as v`);
  await db.execute(sql`select set_config('role', 'none', true)`);
  const id = await read(
    sql`with p as (insert into people (id, email)
          values (gen_random_uuid(), ${`fixture-${randomUUID()}@example.com`}) returning id)
        insert into users (id, org_id, display_name, person_id, role)
        select gen_random_uuid(), ${orgId}::uuid, ${displayName}, p.id, ${role} from p
        returning id as v`,
  );
  await db.execute(sql`select set_config('role', ${was}, true)`);
  return id;
}

/** A client org with one agent, one approver, one site and `drafts` free drafts. */
export async function tenant(
  db: Db,
  name: string,
  drafts = 2,
  org?: string,
  // The tenant's user gets this person (the admin connection only). Absent: a person of its own.
  // Null: no person, so the user reads as `viewer` (0109).
  personId?: string | null,
): Promise<Tenant> {
  const o = org ?? (await createOrg(db, name));
  const agent = first(
    await db.insert(actionAgents).values({ orgId: o, name: "writer" }).returning(),
  ).id;
  const user =
    personId === undefined
      ? await personUser(db, o, "Approver")
      : first(
          await db
            .insert(users)
            .values({ orgId: o, displayName: "Approver", personId })
            .returning(),
        ).id;
  const site = first(
    await db
      .insert(cmsSites)
      .values({
        orgId: o,
        kind: "wordpress",
        baseUrl: `https://${name.toLowerCase()}.example`,
        credentialRef: "WP_DEMO",
      })
      .returning(),
  ).id;
  const ids: string[] = [];
  for (let i = 0; i < drafts; i++)
    ids.push(
      first(
        await db
          .insert(cmsDrafts)
          .values({ orgId: o, siteId: site, postId: String(100 + i) })
          .returning(),
      ).id,
    );
  return { org: o, agent, user, site, drafts: ids };
}

/** Assigns a draft through the database function and opens a workflow on it (one transaction). */
export async function workflow(
  db: Db,
  t: Tenant,
  key: string,
): Promise<{ id: string; draft: string; postId: string }> {
  return db.transaction(async (tx) => {
    const id = crypto.randomUUID();
    // assign_cms_draft only hands out drafts of the org in app.org_id (as withOrg sets it).
    await tx.execute(sql`select set_config('app.org_id', ${t.org}, true)`);
    const res: unknown = await tx.execute(
      sql`select assign_cms_draft(${t.site}::uuid, ${id}::uuid, ${T0.toISOString()}::timestamptz) as d`,
    );
    const draft = (res as { rows: { d: string | null }[] }).rows[0]?.d;
    if (draft === null || draft === undefined) throw new Error("no free draft");
    await tx.insert(workflows).values({
      id,
      orgId: t.org,
      agentId: t.agent,
      idempotencyKey: key,
      fingerprint: hex(key),
      siteId: t.site,
      draftId: draft,
    });
    const [d] = await tx
      .select()
      .from(cmsDrafts)
      .where(sql`${cmsDrafts.id} = ${draft}`);
    return { id, draft, postId: d?.postId ?? "" };
  });
}

export async function action(
  db: Db,
  t: Tenant,
  w: { id: string; postId: string },
  key: string,
  content = "body",
) {
  return first(
    await db
      .insert(actions)
      .values({
        orgId: t.org,
        workflowId: w.id,
        type: "cms.publish_post",
        agentId: t.agent,
        idempotencyKey: key,
        fingerprint: hex(`${key}:${content}`),
        siteId: t.site,
        postId: w.postId,
        draftVersion: "2027-03-04T09:00:00",
        sourceDraftDigest: hex("draft"),
        snapshotSchema: "levyrail.cms_publish.v1",
        snapshotHash: hex(content),
        expiresAt: new Date(T0.getTime() + 3_600_000),
      })
      .returning(),
  );
}

/** Appends one transition (the trigger applies it to the action). */
export const move = (
  db: Db,
  org: string,
  actionId: string,
  axis: string,
  from: string,
  to: string,
  at = T0,
) =>
  db.insert(actionEvents).values({
    orgId: org,
    actionId,
    axis,
    fromStatus: from,
    toStatus: to,
    actorKind: "system",
    source: "test",
    occurredAt: at,
  });

export async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const out: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) out.push(e.message);
    return out.join(" <- ");
  }
  return "succeeded";
}

/** Approval with its evidence, as decideApproval writes it: decision + AUTHORIZED, one transaction. */
export const authorize = (db: Db, t: Tenant, a: { id: string; snapshotHash: string }) =>
  db.transaction(async (tx) => {
    await tx.insert(approvals).values({
      orgId: t.org,
      actionId: a.id,
      decision: "approve",
      approverUserId: t.user,
      snapshotHash: a.snapshotHash,
      decidedAt: T0,
    });
    await move(tx, t.org, a.id, "authorization", "PENDING", "AUTHORIZED");
  });

/** QUEUED with its dispatch job, one transaction. */
export const queue = (db: Db, t: Tenant, a: { id: string }) =>
  db.transaction(async (tx) => {
    await tx.insert(jobs).values({ orgId: t.org, kind: "dispatch", actionId: a.id, runAfter: T0 });
    await move(tx, t.org, a.id, "execution", "NOT_STARTED", "QUEUED");
  });
