// REAL POSTGRES: what a receipt lists of its confirmations (ADR-034 §3.2). Two agencies with a client
// org each: every row oldest first with its state and signatures, no person and no address, and
// nothing of another org or another receipt.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ConfirmationReceiptKind,
  confirmReceiptAsAgency,
  listConfirmations,
  requestClientConfirmation,
  withOrg,
} from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

describePg("a receipt's confirmations (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Ct");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const list = (t: Client, kind: ConfirmationReceiptKind, receiptId: string) =>
    withOrg(pgx.app, t.org, (tx) => listConfirmations(tx, { kind, receiptId }));
  const agency = async (
    t: Client,
    userId: string,
    kind: ConfirmationReceiptKind,
    receiptId: string,
    withdraws: string | null = null,
  ) => {
    const r = await withOrg(pgx.app, t.org, (tx) =>
      confirmReceiptAsAgency(tx, { userId, kind, receiptId, withdraws }),
    );
    if (r.outcome !== "recorded") throw new Error(r.outcome);
    return r.confirmationId;
  };
  const client = async (
    t: Client,
    userId: string,
    kind: ConfirmationReceiptKind,
    receiptId: string,
    withdraws: string | null = null,
  ) => {
    const r = await withOrg(pgx.app, t.org, (tx) =>
      requestClientConfirmation(tx, { userId, kind, receiptId }),
    );
    if (r.outcome !== "requested") throw new Error(r.outcome);
    return w.clientRow(r.requestId, withdraws);
  };

  it("lists every row oldest first, with each confirmation's own state, for each kind and org", async () => {
    const clients = await w.clients();
    for (const t of clients) {
      const user = await w.agent(t, "admin");
      await w.address(t, user, "client@example.test");
      for (const kind of ["action", "verification"] as const) {
        const x = await w[kind](t);
        const other = await w[kind](t);
        expect(await list(t, kind, x)).toEqual([]);
        const a1 = await agency(t, user, kind, x);
        const c1 = await client(t, user, kind, x);
        await agency(t, user, kind, other);
        await w.address(t, user, "elsewhere@example.test"); // checked after the client confirmed
        const c2 = await client(t, user, kind, x, c1);
        const a2 = await agency(t, user, kind, x, a1);
        const a3 = await agency(t, user, kind, x);
        const got = await list(t, kind, x);
        expect(
          got.map((r) => [r.id, r.as, r.withdraws, r.state, r.addressChangedSinceConfirmation]),
        ).toEqual([
          [a1, "agency", null, "withdrawn", false],
          [c1, "client", null, "withdrawn", false],
          [c2, "client", c1, null, true],
          [a2, "agency", a1, null, false],
          [a3, "agency", null, "active", false],
        ]);
        expect(got.every((r) => r.receiptVersion === 1 && r.signatures.length === 0)).toBe(true);
        expect(JSON.stringify(got)).not.toMatch(new RegExp(`example|${user}|${t.org}`));
        // as the other kind, and from the other org: nothing
        expect(await list(t, kind === "action" ? "verification" : "action", x)).toEqual([]);
        for (const o of clients.filter((o) => o !== t)) expect(await list(o, kind, x)).toEqual([]);
        // nor from the account org above it, which row-level security lets read its clients
        expect(
          await withOrg(pgx.app, t.agency, (tx) => listConfirmations(tx, { kind, receiptId: x })),
        ).toEqual([]);
      }
    }
  });

  it("gives each row its own signatures as compact JWS, oldest first", async () => {
    const [A] = await w.clients();
    const user = await w.agent(A);
    const x = await w.verification(A);
    const first = await agency(A, user, "verification", x);
    const second = await agency(A, user, "verification", x, first);
    const put = (id: string, body: string, seconds: number, byte: string) =>
      w.raw(sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature, signed_at)
                values (gen_random_uuid(), ${A.org}::uuid, ${id}::uuid, ${byte === "22" ? w.kid : "lr-202612-0000000a"},
                        convert_to(${body}, 'UTF8'), sha256(convert_to(${body}, 'UTF8')),
                        decode(repeat(${byte}, 64), 'hex'), now() - make_interval(secs => ${seconds}::integer))`);
    await put(first, '{"n":"later"}', 10, "22");
    await put(first, '{"n":"earlier"}', 20, "33");
    const got = await list(A, "verification", x);
    expect(got.map((r) => r.id)).toEqual([first, second]);
    expect(got[1]?.signatures).toEqual([]);
    const parts = (got[0]?.signatures ?? []).map((s) => {
      const [h, p, sig] = s.jws.split(".").map((b) => Buffer.from(b, "base64url"));
      return [h?.toString(), p?.toString(), sig?.toString("hex").slice(0, 4), sig?.length];
    });
    const header = (kid: string) =>
      `{"alg":"EdDSA","kid":"${kid}","typ":"levyrail-confirmation+jws"}`;
    expect(parts).toEqual([
      [header("lr-202612-0000000a"), '{"n":"earlier"}', "3333", 64],
      [header(w.kid), '{"n":"later"}', "2222", 64],
    ]);
  });
});
