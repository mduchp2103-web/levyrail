// REAL POSTGRES, ADR-034 §3.2 steps 3 to 6, §6 item 12: POST /public/confirmations/view and /confirm
// under role levyrail_app. Two agencies (A, B) with a client org each, both kinds of receipt. The token
// is the only authority: a view shows the page's allowlist and changes nothing, a click confirms or
// withdraws once in the token's own org, and every token that opens nothing is one answer.
import { createHash, randomBytes } from "node:crypto";
import { ConfirmationConfirmedV1, ConfirmationViewV1 } from "@levyrail/contracts/api";
import {
  type ConfirmationReceiptKind,
  claimConfirmationMail,
  createApiKey,
  requestClientConfirmation,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type Client, confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";
import { awaitSafeWindow } from "./auth/window-guard.js";

const VIEW = "/public/confirmations/view";
const CONFIRM = "/public/confirmations/confirm";
const PATHS = [VIEW, CONFIRM] as const;
const KINDS = ["action", "verification"] as const;
const mint = () => randomBytes(16).toString("base64url");
const sha = (token: string) => createHash("sha256").update(token).digest("hex");

describePg("the routes of the client's link (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let app: ReturnType<typeof createApp>;
  let logged: unknown[][] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Lr");
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      logger: { error: (...a: unknown[]) => void logged.push(a) },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    logged = [];
    await w.raw(sql`delete from confirmation_request_mails`);
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}, on = app) =>
    on.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  /** The whole answer, to compare two of them. */
  const whole = async (r: Response) => ({
    status: r.status,
    text: await r.text(),
    headers: [...r.headers.entries()].sort(([a], [b]) => a.localeCompare(b)),
  });

  const ready = async () => {
    const [A, B] = await w.clients();
    const [a, b] = [await w.agent(A, "admin"), await w.agent(B, "admin")];
    await w.address(A, a, "a@example.test");
    await w.address(B, b, "b@example.test");
    return { A, B, a, b };
  };
  /** A VERIFIED, signed receipt; an action with its stored check, as every VERIFIED one has. */
  const receipt = async (t: Client, kind: ConfirmationReceiptKind): Promise<string> => {
    const x = await w[kind](t);
    if (kind === "verification") return x;
    await w.raw(sql`delete from receipt_signatures where action_id = ${x}::uuid`);
    await w.raw(sql`with v as (
        insert into verification_results
          (id, org_id, action_id, job_id, "check", result, address_class, evidence, checked_at)
        values (gen_random_uuid(), ${t.org}::uuid, ${x}::uuid, gen_random_uuid(), 'http_check', 'pass',
                'public', '{"url":"https://hidden.example/a"}'::jsonb, now()) returning id)
      insert into action_events (id, seq, org_id, action_id, axis, from_status, to_status, actor_kind, source,
                                 data, occurred_at)
      select gen_random_uuid(), 1000, ${t.org}::uuid, ${x}::uuid, 'verification', 'PENDING', 'VERIFIED', 'system', 'verifier',
             jsonb_build_object('results', jsonb_build_array(v.id)), now() from v`);
    await w.signAction(t, x, 1);
    return x;
  };
  /** Asks for a link of `x` and sends it, as the agency and the worker do: the token of the e-mail. */
  const link = async (t: Client, user: string, kind: ConfirmationReceiptKind, x: string) => {
    const r = await withOrg(pgx.app, t.org, (tx) =>
      requestClientConfirmation(tx, { userId: user, kind, receiptId: x }),
    );
    if (r.outcome !== "requested") throw new Error(r.outcome);
    const token = mint();
    const m = await claimConfirmationMail(pgx.worker, sha(token));
    if (m === null || m === "ended" || m.requestId !== r.requestId)
      throw new Error("another e-mail was claimed");
    return { token, request: r.requestId };
  };
  /** Everything a click could write, of every org. */
  const written = () =>
    queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select c.org_id as org, coalesce(c.action_id, c.verification_id) as receipt, c.party,
                 c.receipt_version as version, c.withdraws is not null as withdrawal, c.user_id,
                 q.status, (select count(*)::int from confirmation_events e where e.confirmation_id = c.id) as events
            from receipt_confirmations c left join confirmation_requests q on q.id = c.request_id
           order by c.confirmed_at, c.id`,
    );
  const open = () =>
    queryRows(pgx.admin, sql`select id, status, token_hash from confirmation_requests order by id`);

  it("a view shows the page's allowlist and changes nothing; the click confirms once in the token's own org", async () => {
    const { A, B, a, b } = await ready();
    for (const [t, user, name] of [
      [A, a, "Studio A"],
      [B, b, "Studio B"],
    ] as const)
      await pgx.admin
        .execute(sql`insert into report_branding (org_id, display_name, updated_at, updated_by)
                                  values (${t.org}::uuid, ${name}, now(), ${user}::uuid)`);
    for (const [t, user, name] of [
      [A, a, "Studio A"],
      [B, b, "Studio B"],
    ] as const)
      for (const kind of KINDS) {
        const x = await receipt(t, kind);
        const { token, request } = await link(t, user, kind, x);
        const before = [await written(), await open()];
        const r = await post(VIEW, { token });
        const text = await r.text();
        expect(r.status, text).toBe(200);
        expect(r.headers.get("Cache-Control")).toBe("no-store");
        expect(r.headers.get("Content-Type")).toContain("application/json");
        const v = ConfirmationViewV1.parse(JSON.parse(text));
        expect(v).toMatchObject({
          verdict: "VERIFIED",
          signature_status: "signed",
          client_confirmed_version: null,
          checks: [{ check: kind === "action" ? "http_check" : "title", result: "pass" }],
        });
        // the agency of this client, never the other one
        const [org] = await queryRows<{ name: string }>(
          pgx.admin,
          sql`select name from organizations where id = ${t.agency}::uuid`,
        );
        expect(v.agency_display_name).toBe(name);
        const never = [
          org?.name ?? "",
          x,
          t.org,
          t.agency,
          user,
          request,
          token,
          sha(token),
          "example.test",
          "hidden",
        ];
        for (const secret of never) expect(text).not.toContain(secret);
        expect((await post(VIEW, { token })).status).toBe(200);
        expect([await written(), await open()]).toEqual(before);

        const c = await post(CONFIRM, { token });
        const said = await c.text();
        expect(c.status, said).toBe(201);
        expect(c.headers.get("Cache-Control")).toBe("no-store");
        expect(ConfirmationConfirmedV1.parse(JSON.parse(said))).toMatchObject({
          as: "client",
          withdrawn: false,
        });
        for (const secret of never) expect(said).not.toContain(secret);
        const rows = await written();
        expect(rows.slice(0, -1)).toEqual(before[0]);
        expect(rows.at(-1)).toEqual({
          org: t.org,
          receipt: x,
          party: "client",
          version: 1,
          withdrawal: false,
          user_id: null,
          status: "used",
          events: 1,
        });
        expect((await post(CONFIRM, { token })).status).toBe(404);
        expect((await post(VIEW, { token })).status).toBe(404);
        expect(await written()).toEqual(rows);
      }
    expect(logged).toEqual([]);
  });

  it("the next link shows the confirmed version and its click withdraws it", async () => {
    const { A, a } = await ready();
    for (const kind of KINDS) {
      const x = await receipt(A, kind);
      await post(CONFIRM, { token: (await link(A, a, kind, x)).token });
      const { token } = await link(A, a, kind, x);
      const v = (await (await post(VIEW, { token })).json()) as ConfirmationViewV1;
      expect(v.client_confirmed_version).toBe(1);
      const r = await post(CONFIRM, { token });
      expect(r.status).toBe(201);
      expect(await r.json()).toMatchObject({ as: "client", withdrawn: true });
      expect((await written()).at(-1)).toMatchObject({ receipt: x, withdrawal: true, events: 1 });
    }
  });

  it("every token that opens nothing is one answer, byte for byte, on both routes, and records nothing", async () => {
    const { A, B, a, b } = await ready();
    const made = async (t: Client, user: string) => {
      const x = await receipt(t, "action");
      return { x, ...(await link(t, user, "action", x)) };
    };
    const used = await made(A, a);
    expect((await post(CONFIRM, { token: used.token })).status).toBe(201);
    const expired = await made(A, a);
    await w.raw(
      sql`update confirmation_requests set created_at = now() - interval '8 days',
            expires_at = now() - interval '1 day' where id = ${expired.request}::uuid`,
    );
    const moved = await made(A, a);
    await w.signAction(A, moved.x, 2);
    const failed = await made(A, a);
    await w.setAction(failed.x, "FAILED");
    // a change of the address voids the open requests of its org, and of no other
    const voided = await made(A, a);
    const live = await made(B, b);
    await w.address(A, a, "new@example.test");
    expect((await post(VIEW, { token: live.token })).status).toBe(200);
    const erased = live;
    await w.markErased(B.org);

    const before = [await written(), await open()];
    for (const path of PATHS) {
      const unknown = await whole(await post(path, { token: mint() }));
      expect(unknown.status).toBe(404);
      expect(new Map(unknown.headers).get("cache-control")).toBe("no-store");
      expect(JSON.parse(unknown.text)).not.toHaveProperty("instance");
      for (const [why, { token }] of Object.entries({
        used,
        expired,
        moved,
        failed,
        voided,
        erased,
      }))
        expect(await whole(await post(path, { token })), `${why} at ${path}`).toEqual(unknown);
    }
    expect([await written(), await open()]).toEqual(before);
    expect(logged).toEqual([]);
  });

  it("two clicks at once: one is recorded, the other is the 404", async () => {
    const { A, a } = await ready();
    const { token } = await link(A, a, "action", await receipt(A, "action"));
    const n = (await written()).length;
    const both = await Promise.all([post(CONFIRM, { token }), post(CONFIRM, { token })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 404]);
    expect(await written()).toHaveLength(n + 1);
  });

  it("the token alone decides: a credential or an org of another tenant changes nothing", async () => {
    const { A, B, a } = await ready();
    const x = await receipt(A, "action");
    const { token } = await link(A, a, "action", x);
    const { key } = await createApiKey(pgx.admin, B.org, ["receipts:read"], {
      pepper: PEPPER,
      agentId: B.agent,
    });
    const other = {
      Authorization: `Bearer ${key}`,
      Cookie: "levyrail_session=x",
      "X-Org-Id": B.org,
    };
    // a click names nothing but its token
    for (const more of [{ org_id: B.org }, { withdraws: x }, { version: 1 }, { as: "agency" }])
      for (const path of PATHS) expect((await post(path, { token, ...more })).status).toBe(400);
    // the token is read from the body only, never from an address that a log keeps
    for (const path of PATHS) {
      expect((await post(`${path}?token=${token}`, {})).status).toBe(400);
      expect((await app.request(`${path}?token=${token}`)).status).toBe(404);
    }
    const plain = await whole(await post(VIEW, { token }));
    expect(await whole(await post(VIEW, { token }, other))).toEqual(plain);
    expect((await post(CONFIRM, { token }, other)).status).toBe(201);
    expect((await written()).at(-1)).toMatchObject({ org: A.org, receipt: x, user_id: null });
  });

  it("one per-IP budget for both routes: over it is 429, and a refused click uses nothing up", async () => {
    const { A, a } = await ready();
    const { token } = await link(A, a, "action", await receipt(A, "action"));
    let from = "203.0.113.7";
    const limited = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      rateLimit: {
        ipHashKey: "k".repeat(32),
        socketAddress: () => from,
        publicIpPerMinute: 3,
      },
    });
    await awaitSafeWindow();
    // the limit counts a token that opens nothing and a body that is none, too
    expect((await post(VIEW, { token }, {}, limited)).status).toBe(200);
    expect((await post(CONFIRM, { token: mint() }, {}, limited)).status).toBe(404);
    expect((await post(VIEW, "{", {}, limited)).status).toBe(400);
    const n = (await written()).length;
    for (const path of PATHS) {
      const r = await post(path, { token }, {}, limited);
      expect(r.status).toBe(429);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      expect(Number(r.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await r.text()).not.toContain(token);
    }
    expect(await written()).toHaveLength(n);
    // another address has its own budget, and the link still works
    from = "198.51.100.9";
    expect((await post(CONFIRM, { token }, {}, limited)).status).toBe(201);
  });
});
