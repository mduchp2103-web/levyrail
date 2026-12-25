// REAL POSTGRES, ADR-034 §3.2 ("The request"; docs/api-spec-v1.md §6.6j): `POST /v1/actions/{id}/confirmation-requests`
// and `POST /v1/verifications/{id}/confirmation-requests`. Two agencies, a client org each (two sites each),
// plus a second client of the first agency. What is proved: the org is the session's, never the request's; the
// role and the membership are read before the receipt (a refused person learns nothing about it); every refusal
// is its own word and writes nothing; the request, its event and the mail's outbox row are one commit; the answer
// holds no address and no token; the 21st request in an hour is `429`.
import { randomUUID } from "node:crypto";
import { ConfirmationLinkRequestV1 } from "@levyrail/contracts/api";
import { cmsSites, createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Client, confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const KINDS = ["action", "verification"] as const;
const pathOf = (kind: (typeof KINDS)[number], id: string) =>
  `/v1/${kind === "action" ? "actions" : "verifications"}/${id}/confirmation-requests`;

interface Person {
  cookie: string;
  csrf: string;
}

describePg("the request to the client (ADR-034 §3.2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Rq");
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** The session of a user (a person with a row in `org`). */
  const signIn = async (org: string, user: string): Promise<Person> => {
    const [personId, id] = [await w.personOf(user), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  /** Two agencies; each client has two sites, a checked address and an agency person. */
  const world = async () => {
    const [A, B] = await w.clients();
    for (const c of [A, B])
      await pgx.admin.insert(cmsSites).values({
        orgId: c.org,
        kind: "wordpress",
        baseUrl: `https://rq-${String(++n)}-2.example`,
        credentialRef: "WP_DEMO",
      });
    const [a, b] = [await w.agent(A, "approver"), await w.agent(B, "approver")];
    const [admA, admB] = [await w.agent(A, "admin"), await w.agent(B, "admin")];
    await w.address(A, admA, "a-client@example.test");
    await w.address(B, admB, "b-client@example.test");
    return { A, B, a, b, pa: await signIn(A.org, a), pb: await signIn(B.org, b) };
  };
  const receipt = (kind: (typeof KINDS)[number], c: Client) =>
    kind === "action" ? w.action(c) : w.verification(c);
  const post = (
    kind: (typeof KINDS)[number],
    id: string,
    p: Person | null,
    o: { csrf?: boolean; body?: string } = {},
  ) =>
    app.request(pathOf(kind, id), {
      method: "POST",
      headers: {
        ...(p === null ? {} : { Cookie: p.cookie }),
        ...(p !== null && o.csrf !== false ? { "X-CSRF-Token": p.csrf } : {}),
        "Content-Type": "application/json",
      },
      ...(o.body === undefined ? {} : { body: o.body }),
    });
  const requests = (org: string) =>
    queryRows<{
      id: string;
      status: string;
      email: string;
      action: string | null;
      verification: string | null;
      mails: string;
    }>(
      pgx.admin,
      sql`select q.id, q.status, q.email, q.action_id as action, q.verification_id as verification,
                 (select count(*)::text from confirmation_request_mails m where m.request_id = q.id) as mails
            from confirmation_requests q where q.org_id = ${org}::uuid order by q.created_at`,
    );
  const eventsOf = async (org: string) =>
    (
      await queryRows<{ t: string }>(
        pgx.admin,
        sql`select type as t from confirmation_events where org_id = ${org}::uuid order by occurred_at`,
      )
    ).map((r) => r.t);
  const problem = async (r: Response) => {
    const body = (await r.json()) as Record<string, unknown>;
    delete body["instance"];
    return body;
  };

  it("an agency person's request stores the row, its event and its mail for each kind, and the answer holds no address", async () => {
    const { A, B, pa } = await world();
    for (const kind of KINDS) {
      const id = await receipt(kind, A);
      const res = await post(kind, id, pa);
      expect(res.status).toBe(201);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const text = await res.text();
      const body = ConfirmationLinkRequestV1.parse(JSON.parse(text));
      expect(Object.keys(body).sort()).toEqual(
        ["created_at", "expires_at", "id", "receipt_id", "receipt_kind", "status"].sort(),
      );
      expect(body).toMatchObject({ receipt_kind: kind, receipt_id: id, status: "open" });
      expect(Date.parse(body.expires_at) - Date.parse(body.created_at)).toBe(7 * 86_400_000);
      // The address and any token are in no byte of the answer.
      expect(text).not.toContain("a-client@example.test");
      expect(text.toLowerCase()).not.toContain("token");
      const rows = await requests(A.org);
      expect(rows.at(-1)).toMatchObject({
        id: body.id,
        status: "open",
        email: "a-client@example.test",
        [kind]: id,
        mails: "1",
      });
      expect(await eventsOf(A.org)).toContain("confirmation.requested");
    }
    // Nothing of the other agency's client changed.
    expect(await requests(B.org)).toEqual([]);
    expect(await eventsOf(B.org)).not.toContain("confirmation.requested");
  });

  it("the account's holder with an approver row in the client org asks too", async () => {
    const [A] = await w.clients();
    const holder = await w.holder(A, "approver");
    await w.address(A, await w.agent(A, "admin"), "h-client@example.test");
    const id = await w.action(A);
    expect((await post("action", id, await signIn(A.org, holder))).status).toBe(201);
  });

  it("the role and the membership are read before the receipt: a refused person gets one answer whether it exists or not", async () => {
    const { A, pa } = await world();
    const staff = await signIn(A.org, await w.person(A, "approver")); // a row in the client org, none in the account org
    const viewer = await signIn(A.org, await w.agent(A, "viewer"));
    for (const kind of KINDS) {
      const real = await receipt(kind, A);
      const none = randomUUID();
      const [s1, s2] = [await post(kind, real, staff), await post(kind, none, staff)];
      expect([s1.status, s2.status]).toEqual([403, 403]);
      const sb = await problem(s1);
      expect(sb).toMatchObject({ code: "not_agency_member", status: 403 });
      expect(sb).not.toHaveProperty("required_role");
      expect(await problem(s2)).toEqual(sb);
      const [v1, v2] = [await post(kind, real, viewer), await post(kind, none, viewer)];
      expect([v1.status, v2.status]).toEqual([403, 403]);
      const vb = await problem(v1);
      expect(vb).toMatchObject({ code: "insufficient_role", required_role: "approver" });
      expect(await problem(v2)).toEqual(vb);
      // The membership is read before the body too: the client's own staff with a bad body is still 403.
      const staffBad = await post(kind, real, staff, { body: JSON.stringify({ org_id: A.org }) });
      expect(staffBad.status).toBe(403);
      expect(await problem(staffBad)).toEqual(sb);
      // The role is read before the body: a viewer's bad body is still the refusal of the role.
      const badBody = await post(kind, real, viewer, { body: JSON.stringify({ org_id: A.org }) });
      expect(await problem(badBody)).toEqual(vb);
      // The agency person is not refused, and an unknown id is the generic 404.
      expect((await post(kind, none, pa)).status).toBe(404);
    }
    expect(await requests(A.org)).toEqual([]);
  });

  it("another agency's person cannot reach this org's receipt: the generic 404 of an unknown id, and nothing is written", async () => {
    const { A, B, pa, pb } = await world();
    for (const kind of KINDS) {
      const idA = await receipt(kind, A);
      const cross = await post(kind, idA, pb);
      expect(cross.status).toBe(404);
      const unknown = await post(kind, randomUUID(), pb);
      expect(await problem(cross)).toEqual(await problem(unknown));
      // An id of the other kind of receipt is no receipt of this route.
      const other = kind === "action" ? "verification" : "action";
      expect((await post(kind, await receipt(other, A), pa)).status).toBe(404);
    }
    expect(await requests(A.org)).toEqual([]);
    expect(await requests(B.org)).toEqual([]);
  });

  it("a malformed id is the generic 404, never a database error", async () => {
    const { pa } = await world();
    for (const kind of KINDS)
      for (const id of ["not-a-uuid", "0", "A".repeat(36), randomUUID().toUpperCase()]) {
        const res = await post(kind, id, pa);
        expect(res.status).toBe(404);
        expect((await problem(res)).code).toBe("not_found");
      }
  });

  it("the client is never named: a body field is 400 and writes nothing", async () => {
    const { A, B, pa } = await world();
    const id = await w.action(A);
    for (const body of [
      JSON.stringify({ org_id: B.org }),
      JSON.stringify({ email: "x@example.test" }),
      JSON.stringify({ client: B.org }),
      "[]",
      "not json",
    ]) {
      const res = await post("action", id, pa, { body });
      expect(res.status).toBe(400);
      expect((await problem(res)).code).toBe("validation_failed");
    }
    expect(await requests(A.org)).toEqual([]);
    expect(await requests(B.org)).toEqual([]);
    // An empty object and an empty body are the request.
    expect((await post("action", id, pa, { body: "{}" })).status).toBe(201);
  });

  it("refuses every other credential and a missing CSRF header, before anything is read", async () => {
    const { A, pa } = await world();
    const id = await w.action(A);
    expect((await post("action", id, null)).status).toBe(401);
    const noCsrf = await post("action", id, pa, { csrf: false });
    expect(noCsrf.status).toBe(403);
    expect((await problem(noCsrf)).code).toBe("csrf_failed");
    const agentKey = (
      await createApiKey(pgx.admin, A.org, ["actions:write", "receipts:read"], {
        pepper: PEPPER,
        agentId: A.agent,
      })
    ).key;
    const byKey = await app.request(pathOf("action", id), {
      method: "POST",
      headers: { Authorization: `Bearer ${agentKey}`, "Content-Type": "application/json" },
    });
    expect(byKey.status).toBe(403);
    expect((await problem(byKey)).code).toBe("wrong_principal_kind");
    const both = await app.request(pathOf("action", id), {
      method: "POST",
      headers: { Cookie: pa.cookie, Authorization: `Bearer ${agentKey}`, "X-CSRF-Token": pa.csrf },
    });
    expect(both.status).toBe(400);
    expect(await requests(A.org)).toEqual([]);
  });

  it("each refusal of the function is its own answer and writes nothing", async () => {
    const [A, B] = await w.clients();
    for (const c of [A, B])
      await pgx.admin.insert(cmsSites).values({
        orgId: c.org,
        kind: "wordpress",
        baseUrl: `https://rq-${String(++n)}-3.example`,
        credentialRef: "WP_DEMO",
      });
    const [a, adm] = [await w.agent(A, "approver"), await w.agent(A, "admin")];
    const pa = await signIn(A.org, a);
    // No checked address yet.
    const first = await w.verification(A);
    const unchecked = await post("verification", first, pa);
    expect(unchecked.status).toBe(409);
    expect((await problem(unchecked)).code).toBe("confirmation_email_unchecked");
    await w.address(A, adm, "a-client@example.test");
    // A receipt that is not VERIFIED and signed.
    for (const unfit of [
      await w.verification(A, "MISMATCH"),
      await w.verification(A, "VERIFIED", false),
    ]) {
      const r = await post("verification", unfit, pa);
      expect(r.status).toBe(409);
      expect((await problem(r)).code).toBe("not_confirmable");
    }
    expect(await requests(A.org)).toEqual([]);
    // One open request per receipt; another receipt is free.
    expect((await post("verification", first, pa)).status).toBe(201);
    const again = await post("verification", first, pa);
    expect(again.status).toBe(409);
    expect((await problem(again)).code).toBe("confirmation_request_open");
    expect((await post("verification", await w.verification(A), pa)).status).toBe(201);
    expect(await requests(A.org)).toHaveLength(2);
    expect(await requests(B.org)).toEqual([]);
  });

  it("the 21st request of an org in an hour is 429 with Retry-After, and the other org is not counted", async () => {
    const { A, B, pa, pb } = await world();
    for (let i = 0; i < 20; i++)
      expect((await post("verification", await w.verification(A), pa)).status).toBe(201);
    const over = await post("verification", await w.verification(A), pa);
    expect(over.status).toBe(429);
    expect((await problem(over)).code).toBe("rate_limited");
    expect(over.headers.get("Retry-After")).toBe("3600");
    expect(await requests(A.org)).toHaveLength(20);
    // Client B of the other agency asks as before.
    expect((await post("verification", await w.verification(B), pb)).status).toBe(201);
  });
});
