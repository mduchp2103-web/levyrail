// ADR-028 §2.2, AC-E1 and AC-E2, on a real PostgreSQL: the outbox events of the action ledger are
// stored by the database in the transaction that writes the ledger row. Two orgs with endpoints and
// one without; an endpoint that lists the type is the only one that gets a delivery; every state of
// §2.2 is a row, and a state that is not on the list is none.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { WebhookBody } from "@levyrail/contracts/api";
import {
  type Db,
  enqueueEvent,
  actionEvents,
  apiKeys,
  type CheckOutcome,
  actions,
  jobs,
  recordVerification,
  insertPolicyVersion,
  kekFromBytes,
  registerWebhookEndpoint,
  setWebhookEndpointActive,
  withOrg,
} from "../src/index.js";
import {
  T0,
  hex,
  type Tenant,
  action as cmsAction,
  authorize,
  move,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));
type K = "A" | "B" | "C" | "D" | "E" | "F";

describePg("the ledger writes the webhook events (real Postgres, ADR-028 §2.2)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten: Record<K, Tenant> = {} as never;
  const ep: Record<string, string> = {};
  let sandboxKey = "";
  let n = 0;

  // The person who owns the endpoints of each org (ADR-028 §2.1: only an admin or owner writes them).
  const owner: Record<string, string> = {};
  const endpoint = async (k: K, name: string, types: string[], active = true) => {
    const t = ten[k];
    const person = (owner[k] ??= await createUser(pgx.admin, t.org));
    const e = await withOrg(app, t.org, (tx) =>
      registerWebhookEndpoint(tx, kek, t.org, `https://${name}.example/h`, types, person),
    );
    if (!active)
      await withOrg(app, t.org, (tx) => setWebhookEndpointActive(tx, e.id, person, false));
    ep[name] = e.id;
  };
  const newAction = async (k: K) => {
    const t = ten[k];
    const name = `a${String(++n)}`;
    const w = await workflow(app, t, name);
    return withOrg(app, t.org, (tx) => cmsAction(tx, t, w, name));
  };
  /** The stored events of an org, in order of writing, as the sender will read them. */
  // The outbox is append-only, so a test reads only the events of the actions it made.
  const stored = (k: K, ids: string[]) =>
    queryRows<{ id: string; event: Record<string, unknown> }>(
      pgx.admin,
      sql`select id, event from outbox_events
           where org_id = ${ten[k].org}::uuid and event ->> 'action_id' = any(array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))
           order by created_at, id`,
    );
  const deliveries = (k: K, ids: string[]) =>
    queryRows<{ endpoint: string; status: string; event_id: string }>(
      pgx.admin,
      sql`select d.endpoint_id::text as endpoint, d.status, e.event ->> 'id' as event_id
            from outbox_deliveries d join outbox_events e on e.id = d.outbox_event_id
           where d.org_id = ${ten[k].org}::uuid and e.event ->> 'action_id' = any(array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))
           order by e.created_at, e.id, d.endpoint_id`,
    );
  /** The verification of an action, written as the worker does: one claimed verify job. */
  const verify = async (
    actionId: string,
    to: "VERIFIED" | "FAILED" | "UNKNOWN",
    t: Tenant = ten.A,
  ) => {
    const checks: CheckOutcome[] = [
      { check: "rest_readback", result: "pass", evidence: { status: "publish" }, checkedAt: T0 },
      to === "VERIFIED"
        ? {
            check: "public_url",
            result: "pass",
            addressClass: "public",
            evidence: { url: "https://alpha.example/p/1" },
            checkedAt: T0,
          }
        : {
            check: "public_url",
            result: to === "FAILED" ? "fail" : "unknown",
            evidence: { url: "https://alpha.example/p/1" },
            checkedAt: T0,
          },
    ];
    const [j] = await withOrg(pgx.worker, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const got = await queryRows<{ job_id: string; claim_token: string }>(
      pgx.worker,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
    );
    const mine = got.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the verify job was not claimed");
    const held = { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId };
    await withOrg(pgx.worker, t.org, (tx) => recordVerification(tx, held, checks, T0));
  };
  /** An action decided DENY and its policy denial, the one way an action ends DENIED. */
  const denied = async () => {
    const t = ten.D;
    const name = `d${String(++n)}`;
    const w = await workflow(app, t, name);
    return withOrg(app, t.org, async (tx) => {
      const [row] = await tx
        .insert(actions)
        .values({
          orgId: t.org,
          workflowId: w.id,
          type: "cms.publish_post",
          agentId: t.agent,
          idempotencyKey: name,
          fingerprint: name.padEnd(64, "f"),
          siteId: t.site,
          postId: w.postId,
          draftVersion: "2027-03-04T09:00:00",
          sourceDraftDigest: "d".repeat(64),
          snapshotSchema: "levyrail.cms_publish.v1",
          snapshotHash: name.padEnd(64, "e"),
          policyVersion: 1,
          policyDecision: "DENY",
          expiresAt: new Date(T0.getTime() + 3_600_000),
        })
        .returning();
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId: row?.id ?? "",
        axis: "authorization",
        fromStatus: "PENDING",
        toStatus: "DENIED",
        actorKind: "system",
        source: "policy",
        occurredAt: T0,
      });
      return { id: row?.id ?? "" };
    });
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B", "C", "D", "E", "F"] as const) {
      const id = await createOrg(pgx.admin, `Org ${k}`);
      ten[k] = await withOrg(app, id, (tx) => tenant(tx, `Org ${k}`, 40, id));
      // Org D has a policy (version 1): an action it decides ALLOW or DENY names that version.
      if (k === "D")
        await withOrg(app, id, (tx) =>
          insertPolicyVersion(tx, {
            orgId: id,
            document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
            documentHash: hex(`doc-${k}`),
            createdByUserId: ten[k].user,
          }),
        );
    }
    await endpoint("A", "a-auth-exec", ["action.authorization", "action.execution"]);
    await endpoint("A", "a-verif", ["action.verification"]);
    await endpoint("A", "a-off", ["action.authorization", "action.execution"], false);
    await endpoint("B", "b-auth", ["action.authorization"]);
    await endpoint("D", "d-auth-appr", ["action.authorization", "action.approval_requested"]);
    // Org E: the one endpoint that lists the type is switched off, the active one lists another
    // type, and a legacy "*" endpoint (§2.2: a new type reaches no endpoint that did not name it).
    await endpoint("E", "e-off", ["action.authorization"], false);
    await endpoint("E", "e-verif", ["action.verification"]);
    await endpoint("E", "e-star", ["*"]);
    // Org F listens to all four types and has a sandbox key (ADR-014).
    await endpoint("F", "f-all", [
      "action.approval_requested",
      "action.authorization",
      "action.execution",
      "action.verification",
    ]);
    const [sk] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: ten.F.org,
        prefix: "lr_test_whsbx00f",
        secretHash: hex("whsbx"),
        scopes: ["actions:write"],
        agentId: ten.F.agent,
        sandbox: true,
      })
      .returning({ id: apiKeys.id });
    sandboxKey = sk?.id ?? "";
    // Org C has no endpoint at all.
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("AC-E1: an org with no listening endpoint stores nothing, and an event reaches only its own org's active endpoints", async () => {
    const [a, c] = [await newAction("A"), await newAction("C")];
    await withOrg(app, ten.A.org, (tx) => authorize(tx, ten.A, a));
    await withOrg(app, ten.C.org, (tx) => authorize(tx, ten.C, c));
    const e = await newAction("E");
    await withOrg(app, ten.E.org, (tx) => authorize(tx, ten.E, e));
    // Org E has no active endpoint that lists the type: nothing is stored, even for "*".
    expect(await stored("E", [e.id])).toEqual([]);
    expect(await deliveries("E", [e.id])).toEqual([]);
    expect(await stored("C", [c.id])).toEqual([]);
    expect(await deliveries("C", [c.id])).toEqual([]);
    const events = await stored("A", [a.id]);
    expect(events.map((e) => e.event["id"])).toEqual([
      expect.stringMatching(/^authorization:[0-9a-f-]{36}$/),
    ]);
    // Only the active endpoint that lists the type: not the one listing other types, not the one
    // switched off, and none of org B's.
    expect(await deliveries("A", [a.id])).toEqual([
      { endpoint: ep["a-auth-exec"], status: "pending", event_id: events[0]?.event["id"] },
    ]);
    // Org B has an endpoint for authorization, but the event is org A's: B gets none of it.
    expect(await stored("B", [a.id])).toEqual([]);
    expect(await deliveries("B", [a.id])).toEqual([]);
  });

  it("the stored event holds ids and states only, and its id is the ledger row's", async () => {
    const a = await newAction("A");
    await withOrg(app, ten.A.org, (tx) => authorize(tx, ten.A, a));
    const [row] = await queryRows<{ id: string; occurred_at: string }>(
      pgx.admin,
      sql`select id::text, to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as occurred_at
            from action_events where action_id = ${a.id}::uuid and axis = 'authorization'`,
    );
    const [e] = await stored("A", [a.id]);
    // The sender adds receipt_url; with a test one added, the stored body is a valid contract body.
    expect(
      WebhookBody.safeParse({
        ...e?.event,
        receipt_url: `https://app.example/actions/${a.id}/receipt`,
      }).success,
    ).toBe(true);
    expect(e?.event).toEqual({
      schema: "levyrail.webhook.v1",
      id: `authorization:${row?.id ?? ""}`,
      type: "action.authorization",
      occurred_at: row?.occurred_at,
      action_id: a.id,
      action_type: "cms.publish_post",
      state: "AUTHORIZED",
    });
  });

  it("AC-E2: every ledger state of §2.2 is stored once, with its type, id and state; the states not on the list are not", async () => {
    // Org A's endpoints between them list authorization, execution and verification.
    await endpoint("A", "a-all", [
      "action.authorization",
      "action.execution",
      "action.verification",
    ]);
    // From PENDING (a REQUIRE_APPROVAL action): REJECTED, EXPIRED, CANCELLED; INVALIDATED follows an approval.
    for (const to of ["REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"]) {
      const a = await newAction("A");
      if (to === "INVALIDATED") await withOrg(app, ten.A.org, (tx) => authorize(tx, ten.A, a));
      await withOrg(app, ten.A.org, (tx) =>
        move(
          tx,
          ten.A.org,
          a.id,
          "authorization",
          to === "INVALIDATED" ? "AUTHORIZED" : "PENDING",
          to,
        ),
      );
      const got = await stored("A", [a.id]);
      expect(got.map((g) => [g.event["type"], g.event["state"]])).toEqual([
        ...(to === "INVALIDATED" ? [["action.authorization", "AUTHORIZED"]] : []),
        ["action.authorization", to],
      ]);
    }
    // DENIED is the policy's own step on an action decided DENY.
    const d = await denied();
    expect((await stored("D", [d.id])).map((g) => [g.event["type"], g.event["state"]])).toEqual([
      ["action.authorization", "DENIED"],
    ]);
    // The execution and verification states, through a real run: authorize, queue, dispatch, and the
    // verification as the worker records it (record_verification is its one writer).
    for (const [exec, verif] of [
      ["SUCCEEDED", "VERIFIED"],
      ["SUCCEEDED", "FAILED"],
      ["SUCCEEDED", "UNKNOWN"],
      ["FAILED", null],
      ["UNKNOWN", null],
    ] as const) {
      const a = await newAction("A");
      await withOrg(app, ten.A.org, (tx) => authorize(tx, ten.A, a));
      await withOrg(app, ten.A.org, (tx) => queue(tx, ten.A, a));
      await withOrg(app, ten.A.org, (tx) =>
        move(tx, ten.A.org, a.id, "execution", "QUEUED", "DISPATCHING"),
      );
      await withOrg(app, ten.A.org, (tx) =>
        move(tx, ten.A.org, a.id, "execution", "DISPATCHING", exec),
      );
      if (verif !== null) await verify(a.id, verif);
      // The whole body of every stored event: the id is the ledger row's, the time is the row's own.
      const ledger = await queryRows<{ id: string; axis: string; to_status: string; at: string }>(
        pgx.admin,
        sql`select id::text, axis, to_status,
                   to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
              from action_events where action_id = ${a.id}::uuid and to_status <> all (array['QUEUED', 'DISPATCHING'])
             order by seq`,
      );
      const body = (r: { id: string; axis: string; to_status: string; at: string }) => ({
        schema: "levyrail.webhook.v1",
        id: `${r.axis}:${r.id}`,
        type: `action.${r.axis}`,
        occurred_at: r.at,
        action_id: a.id,
        action_type: "cms.publish_post",
        state: r.to_status,
      });
      const got = await queryRows<{ event: Record<string, unknown> }>(
        pgx.admin,
        sql`select event from outbox_events where event ->> 'action_id' = ${a.id} order by created_at, id`,
      );
      expect(got.map((g) => g.event)).toEqual(ledger.map(body));
      expect(got.map((g) => [g.event["type"], g.event["state"]])).toEqual([
        ["action.authorization", "AUTHORIZED"],
        ["action.execution", exec],
        ...(verif === null ? [] : [["action.verification", verif]]),
      ]);
    }
    // QUEUED, DISPATCHING and NOT_CHECKED are not on the list: nothing is stored for them.
    const kinds = await queryRows<{ state: string }>(
      pgx.admin,
      sql`select distinct event ->> 'state' as state from outbox_events order by 1`,
    );
    for (const off of ["QUEUED", "DISPATCHING", "NOT_CHECKED", "NOT_STARTED"])
      expect(kinds.map((k) => k.state)).not.toContain(off);
  });

  it("an action decided REQUIRE_APPROVAL stores action.approval_requested once, and one decided ALLOW stores none", async () => {
    const t = ten.D;
    // The decision is part of the insert in the code; here a row inserted as REQUIRE_APPROVAL.
    const w = await workflow(app, t, `w-${String(++n)}`);
    const key = `k-${String(n)}`;
    const [row] = await withOrg(app, t.org, (tx) =>
      tx
        .insert(actions)
        .values({
          orgId: t.org,
          workflowId: w.id,
          type: "cms.publish_post",
          agentId: t.agent,
          idempotencyKey: key,
          fingerprint: "f".repeat(64),
          siteId: t.site,
          postId: w.postId,
          draftVersion: "2027-03-04T09:00:00",
          sourceDraftDigest: "d".repeat(64),
          snapshotSchema: "levyrail.cms_publish.v1",
          snapshotHash: "e".repeat(64),
          policyVersion: 1,
          policyDecision: "REQUIRE_APPROVAL",
          expiresAt: new Date(T0.getTime() + 3_600_000),
        })
        .returning(),
    );
    const w2 = await workflow(app, t, `w-${String(++n)}`);
    const allowed = await withOrg(app, t.org, async (tx) => {
      const rows = await tx
        .insert(actions)
        .values({
          orgId: t.org,
          workflowId: w2.id,
          type: "cms.publish_post",
          agentId: t.agent,
          idempotencyKey: `${key}-b`,
          fingerprint: "a".repeat(64),
          siteId: t.site,
          postId: w2.postId,
          draftVersion: "2027-03-04T09:00:00",
          sourceDraftDigest: "d".repeat(64),
          snapshotSchema: "levyrail.cms_publish.v1",
          snapshotHash: "c".repeat(64),
          policyVersion: 1,
          policyDecision: "ALLOW",
          expiresAt: new Date(T0.getTime() + 3_600_000),
        })
        .returning();
      // An ALLOW is settled in the transaction that creates it: the policy's own AUTHORIZED step.
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId: rows[0]?.id ?? "",
        axis: "authorization",
        fromStatus: "PENDING",
        toStatus: "AUTHORIZED",
        actorKind: "system",
        source: "policy",
        occurredAt: T0,
      });
      return rows;
    });
    const got = await stored("D", [row?.id ?? "", allowed[0]?.id ?? ""]);
    // One approval request, for the REQUIRE_APPROVAL action; the ALLOW action has only the
    // authorization step of the policy, and no request for a person.
    expect(got.map((g) => g.event["type"]).sort()).toEqual([
      "action.approval_requested",
      "action.authorization",
    ]);
    const [created] = await queryRows<{ at: string }>(
      pgx.admin,
      sql`select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
            from actions where id = ${row?.id ?? ""}::uuid`,
    );
    expect(got.find((g) => g.event["type"] === "action.approval_requested")?.event).toEqual({
      schema: "levyrail.webhook.v1",
      id: `approval:${row?.id ?? ""}`,
      occurred_at: created?.at,
      action_type: "cms.publish_post",
      type: "action.approval_requested",
      state: "PENDING",
      action_id: row?.id,
    });
    expect(
      got.filter((g) => g.event["action_id"] === allowed[0]?.id).map((g) => g.event["type"]),
    ).toEqual(["action.authorization"]);
    expect((await deliveries("D", [row?.id ?? ""])).map((d) => d.endpoint)).toEqual([
      ep["d-auth-appr"],
    ]);
  });

  it("AC-E3: an approval_requested event stored first under the same id stays the only one: no second event, no second delivery set, and the ledger insert succeeds", async () => {
    const t = ten.D;
    const id = randomUUID();
    const first = await withOrg(app, t.org, (tx) =>
      enqueueEvent(
        tx,
        t.org,
        {
          schema: "levyrail.webhook.v1",
          id: `approval:${id}`,
          type: "action.approval_requested",
          occurred_at: "2027-03-04T09:00:00.000Z",
          action_id: id,
          action_type: "cms.publish_post",
          state: "PENDING",
        },
        T0,
      ),
    );
    expect(first).toEqual({ status: "queued", deliveries: 1 });
    const w = await workflow(app, t, `w-${String(++n)}`);
    await withOrg(app, t.org, (tx) =>
      tx.insert(actions).values({
        id,
        orgId: t.org,
        workflowId: w.id,
        type: "cms.publish_post",
        agentId: t.agent,
        idempotencyKey: `k-${String(n)}`,
        fingerprint: "f".repeat(64),
        siteId: t.site,
        postId: w.postId,
        draftVersion: "2027-03-04T09:00:00",
        sourceDraftDigest: "d".repeat(64),
        snapshotSchema: "levyrail.cms_publish.v1",
        snapshotHash: "e".repeat(64),
        policyVersion: 1,
        policyDecision: "REQUIRE_APPROVAL",
        expiresAt: new Date(T0.getTime() + 3_600_000),
      }),
    );
    const got = await stored("D", [id]);
    expect(got.map((g) => g.event["id"])).toEqual([`approval:${id}`]);
    // The first, enqueued event's body is kept as it was written.
    expect(got[0]?.event["occurred_at"]).toBe("2027-03-04T09:00:00.000Z");
    expect((await deliveries("D", [id])).map((d) => d.endpoint)).toEqual([ep["d-auth-appr"]]);
  });

  it("a switched-off endpoint, and one that lists another type, get nothing; a later endpoint gets no earlier event", async () => {
    const a = await newAction("A");
    await withOrg(app, ten.A.org, (tx) =>
      move(tx, ten.A.org, a.id, "authorization", "PENDING", "REJECTED"),
    );
    expect((await deliveries("A", [a.id])).map((d) => d.endpoint).sort()).toEqual(
      [ep["a-auth-exec"], ep["a-all"]].sort(),
    );
    await endpoint("A", "a-late", ["action.authorization"]);
    expect((await stored("A", [a.id])).length).toBe(1);
    expect((await deliveries("A", [a.id])).map((d) => d.endpoint)).not.toContain(ep["a-late"]);
  });

  it("the event and the ledger row commit together: a rolled-back transition leaves no event", async () => {
    const a = await newAction("A");
    await expect(
      withOrg(app, ten.A.org, async (tx) => {
        await move(tx, ten.A.org, a.id, "authorization", "PENDING", "REJECTED");
        throw new Error("roll back");
      }),
    ).rejects.toThrow();
    expect(await stored("A", [a.id])).toEqual([]);
  });

  it("a sandbox action stores no event of any type, beside a real action of the same org that stores all four (ADR-014)", async () => {
    const t = ten.F;
    const run = async (sandbox: boolean) => {
      const name = `f${String(++n)}`;
      const w = await workflow(app, t, name);
      const a = await withOrg(app, t.org, async (tx) => {
        const [row] = await tx
          .insert(actions)
          .values({
            orgId: t.org,
            workflowId: w.id,
            type: "cms.publish_post",
            agentId: t.agent,
            apiKeyId: sandbox ? sandboxKey : null,
            sandbox,
            idempotencyKey: name,
            fingerprint: hex(name),
            siteId: t.site,
            postId: w.postId,
            draftVersion: "2027-03-04T09:00:00",
            sourceDraftDigest: hex("draft"),
            snapshotSchema: "levyrail.cms_publish.v1",
            snapshotHash: hex(`snap-${name}`),
            expiresAt: new Date(T0.getTime() + 3_600_000),
          })
          .returning();
        return row as { id: string; snapshotHash: string };
      });
      await withOrg(app, t.org, (tx) => authorize(tx, t, a));
      await withOrg(app, t.org, (tx) => queue(tx, t, a));
      await withOrg(app, t.org, (tx) =>
        move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING"),
      );
      await withOrg(app, t.org, (tx) =>
        move(tx, t.org, a.id, "execution", "DISPATCHING", "SUCCEEDED"),
      );
      await verify(a.id, "VERIFIED", t);
      return a.id;
    };
    const real = await run(false);
    const test = await run(true);
    expect((await stored("F", [real])).map((e) => e.event["type"])).toEqual([
      "action.approval_requested",
      "action.authorization",
      "action.execution",
      "action.verification",
    ]);
    expect(await stored("F", [test])).toEqual([]);
    expect(await deliveries("F", [test])).toEqual([]);
  });

  it("AC-E2: the two triggers exist, are enabled and call the one function, so a writer that is not in a list still stores its event", async () => {
    const rows = await queryRows<{ tbl: string; name: string; enabled: string; fn: string }>(
      pgx.admin,
      sql`select c.relname as tbl, t.tgname as name, t.tgenabled as enabled, p.proname as fn
            from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid
           where p.proname = 'webhook_event_from_ledger' and not t.tgisinternal order by 1, 2`,
    );
    expect(rows).toEqual([
      {
        tbl: "action_events",
        name: "action_events_webhook",
        enabled: "O",
        fn: "webhook_event_from_ledger",
      },
      {
        tbl: "actions",
        name: "actions_webhook_approval",
        enabled: "O",
        fn: "webhook_event_from_ledger",
      },
    ]);
  });
});
