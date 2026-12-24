// REAL POSTGRES, ADR-032 §3.6 "When it is signed": a decided verification answers `signature:
// "pending"` until the signer has written its row, then `{kid, jws}` on `GET` (and on a replayed
// `POST`); while it is read it answers `null`. Two tenants (A, B): B's key never sees A's
// signature, signed or not, and asking for A's id is the same generic 404 as an unknown id.
import { randomUUID } from "node:crypto";
import { VerificationV1 } from "@levyrail/contracts/api";
import { notionCreatePageAdapter } from "@levyrail/connectors-verified";
import { createRegistry } from "@levyrail/actions-core";
import { createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const read = () => [
  {
    check: "connector_read",
    result: "pass",
    code: null,
    evidence: { title_sha256: "x" },
    checked_at: new Date().toISOString(),
  },
];
const b64u = (b: Buffer) => b.toString("base64url");

describePg("a verification's signature on GET (ADR-032 §3.6, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let kid = "";
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vg");
    const [k] = await queryRows<{ kid: string }>(
      pgx.admin,
      sql`select (add_receipt_signing_key('lr-202612-' || left(encode(sha256(decode(repeat('11', 32), 'hex')), 'hex'), 8),
                  decode(repeat('11', 32), 'hex'), 'https://levyrail.test')).kid`,
    );
    kid = k?.kid ?? "";
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      now: () => new Date(),
      registry: createRegistry([notionCreatePageAdapter]),
      verifyHashKey: new Uint8Array(32).fill(7),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const agentKey = async (o: Org) =>
    (await createApiKey(pgx.admin, o.org, ["actions:read"], { pepper: PEPPER, agentId: o.agent }))
      .key;
  /** A verification of `o` the worker is reading. */
  const reading = async (o: Org) => {
    const { id } = await w.create(o);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    return { id, job: job?.job_id ?? "", token: job?.claim_token ?? "" };
  };
  const decide = async (o: Org) => {
    const v = await reading(o);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${v.job}::uuid, ${v.token}::uuid,
            ${JSON.stringify(read())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
    );
    return v.id;
  };
  const sign = (o: Org, id: string, payload: string) =>
    queryRows(
      pgx.admin,
      sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature)
          values (gen_random_uuid(), ${o.org}::uuid, ${id}::uuid, ${kid}, ${Buffer.from(payload)},
                  sha256(${Buffer.from(payload)}), decode(repeat('22', 64), 'hex'))`,
    );
  const get = async (key: string, id: string) => {
    const r = await call(app, "GET", `/v1/verifications/${id}`, key);
    return { status: r.status, text: await r.text() };
  };

  it("null while it is read, 'pending' once decided and not signed, the JWS once signed", async () => {
    const [a] = await w.pair();
    const key = await agentKey(a);
    const v = await reading(a);
    let r = await get(key, v.id);
    expect(r.status).toBe(200);
    expect(VerificationV1.parse(JSON.parse(r.text)).signature).toBeNull();

    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${v.job}::uuid, ${v.token}::uuid,
            ${JSON.stringify(read())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
    );
    r = await get(key, v.id);
    expect(VerificationV1.parse(JSON.parse(r.text)).signature).toBe("pending");

    await sign(a, v.id, '{"schema":"levyrail.verification_receipt.v1"}');
    r = await get(key, v.id);
    expect(r.status).toBe(200);
    const body = VerificationV1.parse(JSON.parse(r.text));
    const header = b64u(
      Buffer.from(`{"alg":"EdDSA","kid":"${kid}","typ":"levyrail-verification+jws"}`),
    );
    expect(body.signature).toEqual({
      kid,
      jws: `${header}.${b64u(Buffer.from('{"schema":"levyrail.verification_receipt.v1"}'))}.${b64u(Buffer.alloc(64, 0x22))}`,
    });
  });

  it("two tenants: B's key gets the generic 404 for A's id, signed or not, and keeps its own answer", async () => {
    const [a, b] = await w.pair();
    const [ka, kb] = [await agentKey(a), await agentKey(b)];
    const signed = await decide(a);
    await sign(a, signed, '{"schema":"levyrail.verification_receipt.v1"}');
    const unsigned = await decide(a);
    const own = await decide(b);
    const unknown = await get(kb, randomUUID());
    expect(unknown.status).toBe(404);
    for (const id of [signed, unsigned]) {
      const r = await get(kb, id);
      expect(r).toEqual({
        status: 404,
        text: unknown.text.replace(/"instance":"[^"]*"/, `"instance":"/v1/verifications/${id}"`),
      });
    }
    expect(VerificationV1.parse(JSON.parse((await get(kb, own)).text)).signature).toBe("pending");
    expect(VerificationV1.parse(JSON.parse((await get(ka, signed)).text)).signature).toMatchObject({
      kid,
    });
    expect(VerificationV1.parse(JSON.parse((await get(ka, unsigned)).text)).signature).toBe(
      "pending",
    );
  });
});
