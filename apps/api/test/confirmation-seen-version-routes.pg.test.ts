// REAL POSTGRES, ADR-034 §3.2 (docs/api-spec-v1.md §6.6j): over HTTP, an agency confirmation may name
// the receipt version the person saw. Two agencies, each with a client org and its own site; both kinds
// of receipt. The order of the refusals and the races are tested in packages/db; here: what the route
// takes, the 409 and its member, and that a refusal of another kind says no version.
import { randomUUID } from "node:crypto";
import { Problem } from "@levyrail/contracts";
import { ConfirmationV1 } from "@levyrail/contracts/api";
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
type Headers = Record<string, string>;
type Kind = "actions" | "verifications";

describePg("the agency confirms the version it saw, over HTTP (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let a: Client;
  let b: Client;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "SvR");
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
  const post = (kind: Kind, id: string, headers: Headers, body: unknown) =>
    app.request(`/v1/${kind}/${id}/confirmations`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const seen = (receipt_version: unknown) => ({ as: "agency", receipt_version });
  /** The problem, checked against its contract, as status, code and the version it names. */
  const refusal = async (r: Response) => {
    const p = Problem.parse(await r.json());
    return [r.status, p.code, p.current_receipt_version];
  };
  /** Everything a confirmation writes, over all orgs. */
  const written = () =>
    queryRows(
      pgx.admin,
      sql`select (select count(*)::int from receipt_confirmations) as rows,
                 (select count(*)::int from confirmation_events) as events,
                 (select count(*)::int from confirmation_sign_jobs) as jobs`,
    );

  it("the version on the screen is confirmed; after a newer one it is a 409 that names it and writes nothing", async () => {
    const who = await agency(a);
    const [x, y] = [await w.action(a), await w.action(a)];
    for (const id of [x, y]) await w.signAction(a, id, 2);
    const ok = await post("actions", x, who, seen(2));
    expect(ok.status).toBe(201);
    expect(ConfirmationV1.parse(await ok.json())).toMatchObject({ receipt_version: 2 });

    await w.signAction(a, y, 3);
    const before = await written();
    for (const v of [1, 2, 4])
      expect(await refusal(await post("actions", y, who, seen(v)))).toEqual([
        409,
        "receipt_version_changed",
        3,
      ]);
    expect(await written()).toEqual(before);
    // without the field the current version is confirmed, as before
    const any = await post("actions", y, who, { as: "agency" });
    expect(ConfirmationV1.parse(await any.json())).toMatchObject({ receipt_version: 3 });
  });

  it("a verification has version 1 only", async () => {
    const [id, who] = [await w.verification(a), await agency(a)];
    expect(await refusal(await post("verifications", id, who, seen(2)))).toEqual([
      409,
      "receipt_version_changed",
      1,
    ]);
    expect((await post("verifications", id, who, seen(1))).status).toBe(201);
  });

  it("a value that is no version, and a version beside withdraws, are 400 and write nothing", async () => {
    const [id, who] = [await w.action(a), await agency(a)];
    const made = ConfirmationV1.parse(await (await post("actions", id, who, seen(1))).json());
    const before = await written();
    for (const v of [0, -1, 1.5, 2_147_483_648, null, "1"])
      expect(await refusal(await post("actions", id, who, seen(v))), String(v)).toEqual([
        400,
        "validation_failed",
        undefined,
      ]);
    const both = { withdraws: made.id, receipt_version: 1 };
    expect(await refusal(await post("actions", id, who, both))).toEqual([400, "validation_failed", undefined]); // prettier-ignore
    expect(await written()).toEqual(before);
    // a withdrawal is never compared with a version
    await w.signAction(a, id, 2);
    expect((await post("actions", id, who, { withdraws: made.id })).status).toBe(201);
  });

  it.each(["actions", "verifications"] as const)(
    "%s: a refusal of another kind comes first and names no version",
    async (kind) => {
      const make = (c: Client) => (kind === "actions" ? w.action(c) : w.verification(c));
      const [mine, theirs] = [await make(a), await make(b)];
      const who = await agency(a);
      const unknown: unknown = await (await post(kind, randomUUID(), who, { as: "agency" })).json();
      const before = await written();
      for (const v of [1, 9]) {
        // another org's receipt is the same 404 as an id nobody has, with a right and a stale version
        const r = await post(kind, theirs, who, seen(v));
        expect(r.status).toBe(404);
        expect(Object.keys((await r.json()) as object)).toEqual(Object.keys(unknown as object));
        expect(await refusal(await post(kind, mine, await agency(a, "viewer"), seen(v)))).toEqual([403, "insufficient_role", undefined]); // prettier-ignore
        const outsider = await session(a, await w.person(a, "owner"));
        expect(await refusal(await post(kind, mine, outsider, seen(v)))).toEqual([403, "not_agency_member", undefined]); // prettier-ignore
      }
      expect(await written()).toEqual(before);
      expect((await post(kind, mine, who, seen(1))).status).toBe(201);
      expect(await refusal(await post(kind, mine, who, seen(9)))).toEqual([409, "already_confirmed", undefined]); // prettier-ignore
    },
  );
});
