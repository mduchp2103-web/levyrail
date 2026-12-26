// REAL POSTGRES: migration 0187 (ADR-034 §3.2). What the client reads as the agency's name, in the e-mail
// and on the link page: the name the agency chose for this client, never one made from a person's address.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { claimConfirmationMail, viewConfirmationLink, requestClientConfirmation, withOrg } from "../src/index.js"; // prettier-ignore
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const NEUTRAL = "An agency that uses Levyrail";

describePg("the agency's name that a client reads (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "An");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** Asks the client of `t` about a new receipt; the name in the claimed e-mail and on its page. */
  const read = async (t: Client, user: string, kind: "action" | "verification") => {
    const receiptId = await w[kind](t);
    const r = await withOrg(pgx.app, t.org, (tx) =>
      requestClientConfirmation(tx, { userId: user, kind, receiptId }),
    );
    expect(r.outcome).toBe("requested");
    const hash = randomBytes(32).toString("hex");
    const mail = await claimConfirmationMail(pgx.worker, hash);
    if (mail === null || mail === "ended") throw new Error("nothing claimed");
    expect(mail.orgId).toBe(t.org);
    return [mail.agencyName, (await viewConfirmationLink(pgx.app, hash))?.agencyName];
  };

  it("is the agency's own for this client or a neutral phrase, never the account's, which holds an address's local part", async () => {
    const [A, B] = await w.clients();
    const [a, b] = [await w.agent(A, "admin"), await w.agent(B, "admin")];
    // as sign-up names an account (0167)
    for (const [t, local] of [
      [A, "jane.doe"],
      [B, "john.roe"],
    ] as const)
      // prettier-ignore
      await w.raw(sql`update organizations set name = ${`${local}'s account`}
                       where id = (select parent_org_id from organizations where id = ${t.org}::uuid)`);
    await w.address(A, a, "a@example.test");
    await w.address(B, b, "b@example.test");
    await w.raw(sql`insert into report_branding (org_id, display_name, updated_at, updated_by)
                    values (${B.org}::uuid, 'Studio B', now(), ${b}::uuid)`);
    for (const kind of ["action", "verification"] as const) {
      expect(await read(A, a, kind)).toEqual([NEUTRAL, NEUTRAL]);
      expect(await read(B, b, kind)).toEqual(["Studio B", "Studio B"]);
    }
  });

  it("is no name for an org without an agency, and stays closed to the service roles", async () => {
    const [A] = await w.clients();
    await w.raw(sql`update organizations set parent_org_id = null where id = ${A.org}::uuid`);
    const [r] = await queryRows<Record<string, unknown>>(
      pgx.admin,
      sql`select confirmation_agency_name(${A.org}::uuid) as name,
                 has_function_privilege('levyrail_app', 'confirmation_agency_name(uuid)', 'execute') as app,
                 has_function_privilege('levyrail_worker', 'confirmation_agency_name(uuid)', 'execute') as worker`,
    );
    expect(r).toEqual({ name: null, app: false, worker: false });
  });
});
