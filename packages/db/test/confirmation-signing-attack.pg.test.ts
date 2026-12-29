// REAL POSTGRES, independent tester (C10): the builder and the signature store of a confirmation
// (ADR-034 §3.3, migrations 0174 and 0175) against the offline verifier of C16
// (`verifyConfirmation`). The database builds the payload for each of the four kinds of row (the agency
// confirms, the agency withdraws, the client confirms by the e-mailed link, the client withdraws), a
// real Ed25519 key signs, the database stores it, and the judge of what was stored is the verifier:
// valid for its own id and no other; the fields are the ledger's and the receipt's own hash; no org id,
// user id, name, address or request id is anywhere in the bytes, and the keys are exactly the ADR's eleven.
// Two clients, an action and a verification each; a receipt that moves on to a second signed version is
// confirmed, withdrawn and confirmed again, so the version and the hash are the confirmed one's.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  claimConfirmationMail,
  confirmByLink,
  confirmReceiptAsAgency,
  requestClientConfirmation,
  withOrg,
} from "../src/index.js";
import { verifyConfirmation } from "../../sdk-ts/src/receipt/confirmation.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const ISS = "https://c10.levyrail.test"; // another issuer than the fixture key: a second key of one issuer waits 24 hours
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPublic = Buffer.from(
  (publicKey.export({ format: "jwk" }) as { x: string }).x,
  "base64url",
);
const KID = `lr-202612-${createHash("sha256").update(rawPublic).digest("hex").slice(0, 8)}`;
const b64u = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");
const jwks = {
  issuer: ISS,
  keys: [
    {
      kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid: KID, x: rawPublic.toString("base64url"),
      status: "active", created_at: "2026-12-01T00:00:00.000Z", activated_at: "2026-12-02T00:00:00.000Z",
      retired_at: null, revoked_at: null, untrusted_from: null,
    },
  ],
}; // prettier-ignore

type Kind = "action" | "verification";
describePg("confirmation signing: builder and store against the offline verifier", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Cs");
    await queryRows(
      pgx.admin,
      sql`select (add_receipt_signing_key(${KID}, ${rawPublic}, ${ISS}, null)).kid`,
    );
  });
  afterAll(async () => {
    await pgx.close();
  });

  const verify = (jws: string, id: string) =>
    verifyConfirmation(jws, jwks, { expectedIssuer: ISS, expectedConfirmationId: id });

  /** Signs the row `id` as the signer job does, with this test's key; returns the stored compact JWS and the payload. */
  async function signRow(id: string) {
    const others = (by: SQL) =>
      w.raw(
        sql`update confirmation_sign_jobs set run_after = run_after + ${by} where status = 'queued' and confirmation_id <> ${id}::uuid`,
      );
    await others(sql`interval '7 days'`);
    const [j] = await queryRows<{ job: string; token: string; c: string }>(
      pgx.worker,
      sql`select job_id as job, claim_token as token, confirmation_id as c from claim_confirmation_sign_job(100, 60)`,
    );
    await others(sql`interval '-7 days'`);
    if (j?.c !== id) throw new Error("the job of another row was claimed");
    const [b] = await queryRows<{ p: Record<string, unknown> }>(
      pgx.worker,
      sql`select confirmation_sign_input(${j.job}::uuid, ${j.token}::uuid) as p`,
    );
    const [t] = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select receipt_jcs(${JSON.stringify(b?.p)}::jsonb || jsonb_build_object('iss', ${ISS}::text)) as t`,
    );
    const payload = t?.t ?? "";
    const header = `{"alg":"EdDSA","kid":"${KID}","typ":"levyrail-confirmation+jws"}`;
    const sig = sign(null, Buffer.from(`${b64u(header)}.${b64u(payload)}`, "ascii"), privateKey);
    await queryRows(
      pgx.worker,
      sql`select record_confirmation_signature(${j.job}::uuid, ${j.token}::uuid, convert_to(${payload}, 'UTF8'),
            sha256(convert_to(${payload}, 'UTF8')), ${KID}, ${sig})`,
    );
    const [s] = await queryRows<{ p: string; sig: string; kid: string }>(
      pgx.admin,
      sql`select convert_from(payload, 'UTF8') as p, encode(signature, 'base64') as sig, kid
            from confirmation_signatures where confirmation_id = ${id}::uuid and kid = ${KID}`,
    );
    const jws = `${b64u(header)}.${b64u(s?.p ?? "")}.${Buffer.from(s?.sig ?? "", "base64").toString("base64url")}`;
    return { jws, payload: s?.p ?? "" };
  }

  /** What the receipt's own stored signature says: the hash the confirmation must carry. */
  const receiptHash = async (kind: Kind, id: string, version = 1) =>
    (
      await queryRows<{ h: string }>(
        pgx.admin,
        kind === "action"
          ? sql`select encode(payload_sha256, 'hex') as h from receipt_signatures where action_id = ${id}::uuid and receipt_version = ${version}`
          : sql`select encode(payload_sha256, 'hex') as h from verification_signatures where verification_id = ${id}::uuid`,
      )
    )[0]?.h;

  /** One request of the agency, its mail and the client's click; returns the request's id. */
  async function clientClicks(c: Client, kind: Kind, receipt: string, agent: string) {
    const req = await withOrg(pgx.app, c.org, (tx) =>
      requestClientConfirmation(tx, { userId: agent, kind, receiptId: receipt }),
    );
    if (req.outcome !== "requested") throw new Error(req.outcome);
    const th = createHash("sha256").update(randomBytes(16)).digest("hex");
    await claimConfirmationMail(pgx.worker, th);
    const got = await pgx.app.transaction((tx) => confirmByLink(tx, th));
    if (got === null) throw new Error("the link did nothing");
    return req.requestId;
  }

  const rowIds = (org: string, receipt: string) =>
    queryRows<{ id: string; party: string; withdraws: string | null; at: string }>(
      pgx.admin,
      sql`select id, party, withdraws, to_char(confirmed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
            from receipt_confirmations
           where org_id = ${org}::uuid and (action_id = ${receipt}::uuid or verification_id = ${receipt}::uuid)
           order by confirmed_at, id`,
    );

  for (const kind of ["action", "verification"] as const) {
    it(`${kind}: agency confirms, agency withdraws, client confirms, client withdraws: each row is a receipt the verifier accepts`, async () => {
      const [A, B] = await w.clients();
      const [agentA, adminA] = [await w.agent(A, "approver"), await w.agent(A, "admin")];
      const agentB = await w.agent(B, "approver");
      await w.address(A, adminA, "client-a@example.test");
      await w.address(B, await w.agent(B, "admin"), "client-b@example.test");
      const mk = (c: Client) => (kind === "action" ? w.action(c) : w.verification(c));
      const [ra, rb] = [await mk(A), await mk(B)];
      const hashA = await receiptHash(kind, ra);
      const confirm = (c: Client, user: string, receipt: string, withdraws: string | null) =>
        withOrg(pgx.app, c.org, (tx) =>
          confirmReceiptAsAgency(tx, { userId: user, kind, receiptId: receipt, withdraws }),
        );
      // the other client's rows exist too, so that nothing can lean on there being one
      await confirm(B, agentB, rb, null);
      // 1 agency confirms, 2 agency withdraws, 3 the client confirms, 4 the client withdraws
      const c1 = await confirm(A, agentA, ra, null);
      if (c1.outcome !== "recorded") throw new Error(c1.outcome);
      const c2 = await confirm(A, adminA, ra, c1.confirmationId);
      if (c2.outcome !== "recorded") throw new Error(c2.outcome);
      const req1 = await clientClicks(A, kind, ra, agentA);
      const req2 = await clientClicks(A, kind, ra, agentA);
      const rows = await rowIds(A.org, ra);
      expect(rows.map((x) => [x.party, x.withdraws === null])).toEqual([
        ["agency", true], ["agency", false], ["client", true], ["client", false],
      ]); // prettier-ignore
      // the withdrawals name the rows they withdraw, in the ledger itself
      expect(rows[1]?.withdraws).toBe(c1.confirmationId);
      expect(rows[3]?.withdraws).toBe(rows[2]?.id);
      const names = (
        await queryRows<{ n: string }>(
          pgx.admin,
          sql`select name as n from organizations where id in (${A.org}::uuid, ${B.org}::uuid, ${A.agency}::uuid)`,
        )
      ).map((x) => x.n);
      const seen = new Set<string>();
      for (const r of rows) {
        const { jws, payload } = await signRow(r.id);
        const v = await verify(jws, r.id);
        expect(v.result, `${r.party}${r.withdraws === null ? "" : " withdrawal"}`).toBe("valid");
        const p = v.payload;
        expect(p?.confirmation_id).toBe(r.id);
        expect(p?.receipt_id).toBe(ra);
        expect(p?.receipt_kind).toBe(kind);
        expect(p?.receipt_version).toBe(1);
        expect(p?.receipt_payload_sha256, "the hash of the receipt's own signed bytes").toBe(hashA);
        expect([p?.as, p?.channel]).toEqual(
          r.party === "agency" ? ["agency", "session"] : ["client", "email_link"],
        );
        expect(p?.withdraws).toBe(r.withdraws);
        expect(p?.confirmed_at, "the ledger's own time").toBe(r.at);
        // exactly the ADR's eleven keys (ADR-034 §3.3), and no other
        expect(Object.keys(JSON.parse(payload) as object).sort()).toEqual([
          "as", "channel", "confirmation_id", "confirmed_at", "iss", "receipt_id", "receipt_kind", "receipt_payload_sha256", "receipt_version", "schema", "withdraws",
        ]); // prettier-ignore
        expect(v.status_not_checked).toBe(true);
        // another confirmation's id (of this receipt, and one of the other client) is not this one
        const rowB0 = (await rowIds(B.org, rb))[0]?.id ?? "";
        for (const other of [c1.confirmationId === r.id ? c2.confirmationId : c1.confirmationId, rowB0])
          expect((await verify(jws, other)).result).toBe("malformed"); // prettier-ignore
        // nothing of the client, the agency or the people is in the bytes
        const secrets = [
          A.org, B.org, A.agency, agentA, adminA, agentB, await w.personOf(agentA), await w.personOf(adminA),
          req1, req2, ...names, "client-a@example.test", "client-b@example.test", "Person", "approver",
        ]; // prettier-ignore
        for (const secret of secrets)
          expect(payload, `"${secret}" in the payload`).not.toContain(secret);
        // the check can fail: the same test finds a secret that is there
        expect(secrets.some((x) => `${payload}${A.org}`.includes(x))).toBe(true);
        expect(payload).not.toMatch(/user|address|name|@/i);
        seen.add(jws);
      }
      expect(seen.size, "four rows, four receipts").toBe(4);
      // the other client's row signs and verifies in its own right, with its own receipt's hash
      const [rowB] = await rowIds(B.org, rb);
      const signedB = await signRow(rowB?.id ?? "");
      const vB = await verify(signedB.jws, rowB?.id ?? "");
      expect(vB.result).toBe("valid");
      expect(vB.payload?.receipt_id).toBe(rb);
      expect(vB.payload?.receipt_payload_sha256).toBe(await receiptHash(kind, rb));
    });
  }

  it("a stored signature does not verify for a changed byte, and the store refuses to change", async () => {
    const [A] = await w.clients();
    const agent = await w.agent(A, "approver");
    const receipt = await w.action(A);
    const c = await withOrg(pgx.app, A.org, (tx) =>
      confirmReceiptAsAgency(tx, {
        userId: agent,
        kind: "action",
        receiptId: receipt,
        withdraws: null,
      }),
    );
    if (c.outcome !== "recorded") throw new Error(c.outcome);
    const { jws } = await signRow(c.confirmationId);
    const [h, p, s] = jws.split(".") as [string, string, string];
    const flip = (x: string, i: number) =>
      x.slice(0, i) + (x[i] === "A" ? "B" : "A") + x.slice(i + 1);
    for (const i of [0, 10, 40, 80]) {
      expect(
        (await verify(`${h}.${flip(p, i)}.${s}`, c.confirmationId)).result,
        `payload byte ${String(i)}`,
      ).toBe("invalid_signature"); // the signature is checked before the payload is read
      expect(
        (await verify(`${h}.${p}.${flip(s, i)}`, c.confirmationId)).result,
        `signature byte ${String(i)}`,
      ).toBe("invalid_signature");
    }
    // the application role can neither change nor remove the stored row
    for (const stmt of [
      sql`update confirmation_signatures set kid = kid where confirmation_id = ${c.confirmationId}::uuid`,
      sql`delete from confirmation_signatures where confirmation_id = ${c.confirmationId}::uuid`,
    ]) {
      await expectDbError(
        withOrg(pgx.app, A.org, (tx) => tx.execute(stmt)),
        /permission denied/,
      );
      // and not even the owner of the data, by the guard (append-only)
      await expectDbError(pgx.admin.execute(stmt), /append-only/);
    }
  });

  it("a receipt that moves on: the version and the hash are the confirmed one's, through a withdrawal and a new confirmation", async () => {
    const [A] = await w.clients();
    const agent = await w.agent(A, "approver");
    const admin = await w.agent(A, "admin");
    const receipt = await w.action(A);
    const confirm = (user: string, withdraws: string | null) =>
      withOrg(pgx.app, A.org, (tx) =>
        confirmReceiptAsAgency(tx, { userId: user, kind: "action", receiptId: receipt, withdraws }),
      );
    const h1 = await receiptHash("action", receipt, 1);
    const c1 = await confirm(agent, null);
    if (c1.outcome !== "recorded") throw new Error(c1.outcome);
    // the receipt is signed again (version 2) while the first confirmation stands
    await w.signAction(A, receipt, 2);
    const h2 = await receiptHash("action", receipt, 2);
    expect(h2).not.toBe(h1);
    const c2 = await confirm(admin, c1.confirmationId);
    if (c2.outcome !== "recorded") throw new Error(c2.outcome);
    const c3 = await confirm(agent, null);
    if (c3.outcome !== "recorded") throw new Error(c3.outcome);
    const expected: [string, number, string | undefined][] = [
      [c1.confirmationId, 1, h1],
      [c2.confirmationId, 1, h1], // the withdrawal names the version it withdraws
      [c3.confirmationId, 2, h2],
    ];
    for (const [id, version, hash] of expected) {
      const { jws } = await signRow(id);
      const v = await verify(jws, id);
      expect(v.result).toBe("valid");
      expect([v.payload?.receipt_version, v.payload?.receipt_payload_sha256]).toEqual([version, hash]);
    }
  }); // prettier-ignore
});
