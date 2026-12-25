// REAL POSTGRES, ADR-034 §3 (docs/api-spec-v1.md §6.6j): the list of a receipt's confirmations and the
// agency's own confirmation, over HTTP, for both kinds of receipt. Two agencies with a client org each
// (A, B), and a second agent in A. The database's own rules are tested in packages/db; here: who reads,
// who confirms, each refusal's code, and that nothing of the request names an org or a person.
import { randomUUID } from "node:crypto";
import { ConfirmationList, ConfirmationV1 } from "@levyrail/contracts/api";
import { anchorBatchInput, createApiKey, recordAnchorBatch } from "@levyrail/db";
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
import { buildAnchorTree } from "../../worker/src/anchor-tree.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
type Headers = Record<string, string>;
type Kind = "actions" | "verifications";

describePg("the confirmations of a receipt (ADR-034 §3, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let a: Client;
  let b: Client;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "CfR");
    [a, b] = await w.clients();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      verifyHashKey: new Uint8Array(32).fill(7),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** The headers of a live session of `user` in `c`, CSRF header included. */
  const session = async (c: Client, user: string): Promise<Headers> => {
    const id = randomUUID();
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${c.org}::uuid, ${user}::uuid, ${await w.personOf(user)}::uuid, ${secretHash},
             ${"0".repeat(64)}, x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      Cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      "X-CSRF-Token": csrfToken(SECRET, id),
    };
  };
  const agency = async (c: Client, role = "approver") => session(c, await w.agent(c, role));
  const bearer = async (
    c: Client,
    of: { agentId: string } | { userId: string },
    scopes: ("receipts:read" | "actions:read")[] = ["receipts:read"],
  ): Promise<Headers> => ({
    Authorization: `Bearer ${(await createApiKey(pgx.admin, c.org, scopes, { pepper: PEPPER, ...of })).key}`,
  });
  const receipt = (kind: Kind, c: Client) => (kind === "actions" ? w.action(c) : w.verification(c));
  const at = (kind: Kind, id: string) => `/v1/${kind}/${id}/confirmations`;
  const list = (kind: Kind, id: string, headers: Headers) => app.request(at(kind, id), { headers });
  const post = (kind: Kind, id: string, headers: Headers, body: unknown = { as: "agency" }) =>
    app.request(at(kind, id), {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const codeOf = async (r: Response) => {
    const p = (await r.json()) as { code: string; required_role?: string };
    return [r.status, p.code, ...(p.required_role === undefined ? [] : [p.required_role])];
  };
  /** Status, headers and the body without `instance`, which names the path that was asked for. */
  const bodyOf = async (r: Response) => {
    const body = (await r.json()) as Record<string, unknown>;
    delete body["instance"];
    const headers = Object.fromEntries(r.headers);
    // the caller's own session, which differs between callers and never between ids
    delete headers["levyrail-session"];
    return { status: r.status, headers, ...body };
  };
  const rows = async () =>
    (
      await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*)::text as n from receipt_confirmations`,
      )
    )[0]?.n;

  it.each(["actions", "verifications"] as const)(
    "%s: the agency confirms, withdraws and confirms again; the list has every row, and one state each",
    async (kind) => {
      const id = await receipt(kind, a);
      const who = await agency(a);
      expect(await (await list(kind, id, who)).json()).toEqual({ data: [], state: [] });

      const first = await post(kind, id, who);
      expect(first.status).toBe(201);
      expect(first.headers.get("Cache-Control")).toBe("no-store");
      const one = ConfirmationV1.parse(await first.json());
      expect(one).toMatchObject({
        receipt_kind: kind === "actions" ? "action" : "verification",
        receipt_id: id,
        receipt_version: 1,
        as: "agency",
        channel: "session",
        withdraws: null,
        signature_status: "pending",
      });
      expect(await codeOf(await post(kind, id, who))).toEqual([409, "already_confirmed"]);

      // an upper-case id is the same id
      const gone = await post(kind, id, who, { withdraws: one.id.toUpperCase() });
      expect(gone.status).toBe(201);
      const two = ConfirmationV1.parse(await gone.json());
      expect(two).toMatchObject({ withdraws: one.id, receipt_version: 1, as: "agency" });
      expect(await codeOf(await post(kind, id, who, { withdraws: one.id }))).toEqual([409, "not_withdrawable"]); // prettier-ignore
      const three = ConfirmationV1.parse(await (await post(kind, id, who)).json());

      const answer = await list(kind, id, who);
      expect(answer.headers.get("Cache-Control")).toBe("no-store");
      const l = ConfirmationList.parse(await answer.json());
      expect(l.data.map((d) => d.id)).toEqual([one.id, two.id, three.id]);
      for (const [i, d] of l.data.entries())
        expect(d).toEqual({ ...[one, two, three][i], signatures: [], anchors: [], address_changed_since_confirmation: false }); // prettier-ignore
      expect(l.state).toEqual([
        { confirmation_id: one.id, as: "agency", status: "withdrawn" },
        { confirmation_id: three.id, as: "agency", status: "active" },
      ]);
    },
  );

  it.each(["actions", "verifications"] as const)(
    "%s: a signed row carries its signatures, a client's row its channel and the changed address",
    async (kind) => {
      const id = await receipt(kind, a);
      const own = ConfirmationV1.parse(await (await post(kind, id, await agency(a))).json());
      const column = kind === "actions" ? sql`action_id` : sql`verification_id`;
      const client = async (withdraws: string | null, changed: boolean, minutes: number) => {
        const row = randomUUID();
        await w.raw(sql`insert into receipt_confirmations (id, org_id, ${column}, receipt_version, receipt_payload_sha256,
            party, withdraws, request_id, confirmed_at, address_changed_since_confirmation)
          select ${row}::uuid, org_id, ${id}::uuid, 1, receipt_payload_sha256, 'client', ${withdraws}::uuid,
                 gen_random_uuid(), confirmed_at + ${minutes} * interval '1 minute', ${changed}
            from receipt_confirmations where id = ${own.id}::uuid`);
        return row;
      };
      const said = await client(null, false, 1);
      const back = await client(said, true, 2);
      await w.raw(sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature, signed_at)
        values (gen_random_uuid(), ${a.org}::uuid, ${own.id}::uuid, ${w.kid}, '\\x7b7d', sha256('\\x7b7d'),
                decode(repeat('22', 64), 'hex'), now())`);
      const l = ConfirmationList.parse(await (await list(kind, id, await agency(a))).json());
      expect(l.data.map((d) => [d.id, d.as, d.channel, d.signature_status, d.signatures.length, d.address_changed_since_confirmation])).toEqual([
        [own.id, "agency", "session", "signed", 1, false],
        [said, "client", "email_link", "pending", 0, false],
        [back, "client", "email_link", "pending", 0, true],
      ]); // prettier-ignore
      const [signature] = l.data[0]?.signatures ?? [];
      expect(signature?.kid).toBe(w.kid);
      expect(signature?.jws.split(".")[1]).toBe(Buffer.from("{}").toString("base64url"));
      expect(l.state).toEqual([
        { confirmation_id: own.id, as: "agency", status: "active" },
        { confirmation_id: said, as: "client", status: "withdrawn" },
      ]);
    },
  );

  it.each(["actions", "verifications"] as const)(
    "%s: an agent's key reads only its own agent's receipts; every other id is one 404",
    async (kind) => {
      const id = await receipt(kind, a);
      const foreign = await receipt(kind, b);
      const written = await post(kind, foreign, await agency(b));
      expect(written.status).toBe(201);
      const second = randomUUID();
      await pgx.admin.execute(
        sql`insert into action_agents (id, org_id, name) values (${second}::uuid, ${a.org}::uuid, ${`second of ${kind}`})`,
      );
      const own = await bearer(a, { agentId: a.agent });
      expect((await list(kind, id, own)).status).toBe(200);
      const person = await bearer(a, { userId: a.user });
      expect((await list(kind, id, person)).status).toBe(200);
      const viewer = await session(a, await w.person(a, "viewer"));
      expect((await list(kind, id, viewer)).status).toBe(200);

      const unknown = await bodyOf(await list(kind, randomUUID(), own));
      expect(unknown).toMatchObject({ status: 404, code: "not_found" });
      const refused = [
        await list(kind, id, await bearer(a, { agentId: second })),
        await list(kind, foreign, own),
        await list(kind, foreign, person),
        await list(kind, foreign, viewer),
        await list(kind, id, await bearer(b, { agentId: b.agent })),
        await list(kind, "not-a-uuid", own),
        // the other kind's id is no id of this kind
        await list(kind === "actions" ? "verifications" : "actions", id, own),
      ];
      for (const r of refused) expect(await bodyOf(r)).toEqual(unknown);

      expect(await codeOf(await list(kind, id, {}))).toEqual([401, "unauthorized"]);
      const scoped = await bearer(a, { agentId: a.agent }, ["actions:read"]);
      expect((await list(kind, id, scoped)).status).toBe(403);
    },
  );

  it("once its day is batched, each signature's anchor entry is on its own row, for both kinds", async () => {
    const seen = [];
    for (const kind of ["actions", "verifications"] as const) {
      const id = await receipt(kind, a);
      const who = await agency(a);
      const one = ConfirmationV1.parse(await (await post(kind, id, who)).json());
      const two = ConfirmationV1.parse(await (await post(kind, id, who, { withdraws: one.id })).json()); // prettier-ignore
      for (const [i, x] of [one, two].entries())
        await w.raw(sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature, signed_at)
          values (gen_random_uuid(), ${a.org}::uuid, ${x.id}::uuid, ${w.kid}, ${Buffer.from(x.id)}, sha256(${Buffer.from(x.id)}),
                  decode(repeat('33', 64), 'hex'), date_trunc('day', now(), 'UTC') - interval '1 day' + ${i} * interval '1 minute')`);
      seen.push({ kind, id, who, of: [one.id, two.id] });
    }
    const claim = { jobId: randomUUID(), claimToken: randomUUID() };
    await w.raw(sql`insert into receipt_anchor_jobs (id, kind, status, run_after, lease_until, claim_token, claims)
      values (${claim.jobId}::uuid, 'anchor_build', 'claimed', now(), now() + interval '10 minutes', ${claim.claimToken}::uuid, 1)`);
    const input = await anchorBatchInput(pgx.worker, claim);
    if (input === null) throw new Error("nothing to anchor");
    await recordAnchorBatch(pgx.worker, claim, { cutAt: input.cutAt, chains: ["eip155:8453"], ...buildAnchorTree(input.rows) }); // prettier-ignore
    for (const { kind, id, who, of } of seen) {
      const l = ConfirmationList.parse(await (await list(kind, id, who)).json());
      expect(l.data.map((d) => d.anchors.map((x) => [x.confirmation_id, x.kid]))).toEqual(
        of.map((x) => [[x, w.kid]]),
      );
    }
  });

  it.each(["actions", "verifications"] as const)(
    "%s: a sandbox key reads no real receipt, its own agent's included",
    async (kind) => {
      const id = await receipt(kind, a);
      const { key } = await createApiKey(pgx.admin, a.org, ["receipts:read"], { pepper: PEPPER, agentId: a.agent, sandbox: true }); // prettier-ignore
      const r = await list(kind, id, { Authorization: `Bearer ${key}` });
      expect(await codeOf(r)).toEqual([404, "not_found"]);
    },
  );

  it.each(["actions", "verifications"] as const)(
    "%s: a key of neither an agent nor a person reads no list",
    async (kind) => {
      const id = await receipt(kind, a);
      const { key } = await createApiKey(pgx.admin, a.org, ["receipts:read"], { pepper: PEPPER });
      const r = await list(kind, id, { Authorization: `Bearer ${key}` });
      expect(await codeOf(r)).toEqual([404, "not_found"]);
    },
  );

  it("answers with the version that is confirmed, and a withdrawal with the one that was", async () => {
    const id = await w.action(a);
    const who = await agency(a);
    await w.signAction(a, id, 2);
    const one = ConfirmationV1.parse(await (await post("actions", id, who)).json());
    expect(one.receipt_version).toBe(2);
    await w.signAction(a, id, 3);
    const two = ConfirmationV1.parse(await (await post("actions", id, who, { withdraws: one.id })).json()); // prettier-ignore
    expect(two.receipt_version).toBe(2);
    const l = ConfirmationList.parse(await (await list("actions", id, who)).json());
    expect(l.data.map((d) => d.receipt_version)).toEqual([2, 2]);
  });

  it.each(["actions", "verifications"] as const)(
    "%s: who may confirm: a session with CSRF, approver or above, of the agency, for the session's own org",
    async (kind) => {
      const id = await receipt(kind, a);
      const before = await rows();
      const who = await agency(a);
      const noCsrf = { Cookie: who["Cookie"] ?? "" };
      expect(await codeOf(await post(kind, id, noCsrf))).toEqual([403, "csrf_failed"]);
      expect(await codeOf(await post(kind, id, {}))).toEqual([401, "unauthorized"]);
      expect(await codeOf(await post(kind, id, await bearer(a, { agentId: a.agent })))).toEqual([403, "wrong_principal_kind"]); // prettier-ignore
      expect(await codeOf(await post(kind, id, await bearer(a, { userId: a.user })))).toEqual([403, "session_required"]); // prettier-ignore
      expect(await codeOf(await post(kind, id, await agency(a, "viewer")))).toEqual([403, "insufficient_role", "approver"]); // prettier-ignore
      // a person of the client org only, an owner included, and before the receipt is read
      const outsider = await session(a, await w.person(a, "owner"));
      expect(await codeOf(await post(kind, id, outsider))).toEqual([403, "not_agency_member"]);
      expect(await codeOf(await post(kind, randomUUID(), outsider))).toEqual([403, "not_agency_member"]); // prettier-ignore

      // before the id and the body, too
      expect(await codeOf(await post(kind, "not-a-uuid", outsider))).toEqual([403, "not_agency_member"]); // prettier-ignore
      expect(await codeOf(await post(kind, id, outsider, "{"))).toEqual([403, "not_agency_member"]);
      // the account org itself is the parent of the client org: its own session names no client's receipt
      const parent = await session({ ...a, org: a.agency }, await w.join(a.agency, await w.personOf(await w.person(a, "viewer")), "owner")); // prettier-ignore
      const [real, none] = [await post(kind, id, parent), await post(kind, randomUUID(), parent)];
      expect(real.status).toBe(403);
      expect(await bodyOf(real)).toEqual(await bodyOf(none));
      expect((await list(kind, id, parent)).status).toBe(404);

      const unknown = await bodyOf(await post(kind, randomUUID(), who));
      expect(unknown).toMatchObject({ status: 404, code: "not_found" });
      for (const r of [
        await post(kind, await receipt(kind, b), who),
        await post(kind, id, await agency(b)),
        await post(kind, "not-a-uuid", who),
        await post(kind === "actions" ? "verifications" : "actions", id, who),
      ])
        expect(await bodyOf(r)).toEqual(unknown);
      expect(await rows()).toBe(before);
    },
  );

  it("only a VERIFIED, signed receipt: anything else is not_confirmable", async () => {
    const who = await agency(a);
    const mismatch = await w.verification(a, "MISMATCH", false);
    const unsigned = await w.verification(a, "VERIFIED", false);
    const open = await w.action(a);
    await w.setAction(open, "UNKNOWN");
    for (const [kind, id] of [
      ["verifications", mismatch],
      ["verifications", unsigned],
      ["actions", open],
    ] as const)
      // prettier-ignore
      expect(await codeOf(await post(kind, id, who))).toEqual([409, "not_confirmable"]);
  });

  it("the body is closed: no org, no person, no client side, nothing larger than 1 KiB", async () => {
    const id = await w.action(a);
    const who = await agency(a);
    const before = await rows();
    for (const body of [
      {},
      { as: "client" },
      { as: "agency", org_id: b.org },
      { as: "agency", user_id: b.user },
      { as: "agency", withdraws: randomUUID() },
      { withdraws: "x" },
      "{",
      "null",
      { as: "agency", pad: "x".repeat(2000) },
    ])
      expect(await codeOf(await post("actions", id, who, body))).toEqual([
        400,
        "validation_failed",
      ]);
    // the body is read before the id (ADR-034 §3.2)
    expect(await codeOf(await post("actions", randomUUID(), who, {}))).toEqual([400, "validation_failed"]); // prettier-ignore
    // another agency's confirmation is none of this receipt's
    const theirs = await w.action(b);
    const other = ConfirmationV1.parse(
      await (await post("actions", theirs, await agency(b))).json(),
    );
    expect(await codeOf(await post("actions", id, who, { withdraws: other.id }))).toEqual([409, "not_withdrawable"]); // prettier-ignore
    expect(Number(await rows())).toBe(Number(before) + 1);
  });
});
