// The agency's confirmation of a receipt over HTTP, against a running stack, two tenants (ADR-034
// §3.2 and §3.3, api-spec §6.6j, hard rules 2 and 5). A signed-in approver confirms the receipt of
// an action of their own org; the worker signs it; the signature verifies off-line against the
// issuer's keys; the pack of the receipt carries it; a second confirmation, a withdrawal twice and
// another org's person are refused, and a refusal changes nothing.
//
// Runs only with E2E_BASE_URL, E2E_OUTBOX_SECRET and E2E_VERIFY_URL (a page the verifier can read)
// and E2E_CONFIRMATIONS=1; otherwise it is skipped. The stack must have receipt signing on. One run
// makes 2 sign-ups: with the default limits a stack takes a few runs an hour.
import { describe, expect, it } from "vitest";
import { verifyConfirmation } from "../../packages/sdk-ts/src/index.js";
import { json } from "./client.js";
import { agentKey, outboxSecret, runAction, signUp, stack, target, waitFor } from "./support.js";
import type { Session } from "./support.js";

const verifyUrl = process.env.E2E_VERIFY_URL ?? "";
const verifyText = process.env.E2E_VERIFY_TEXT ?? "";
const enabled =
  target !== null &&
  outboxSecret !== "" &&
  verifyUrl !== "" &&
  process.env.E2E_CONFIRMATIONS === "1";
const describeConfirm = describe.skipIf(!enabled);

const run = Math.random().toString(36).slice(2, 10);
const NO_SUCH_ACTION = "0190f5d2-0000-7000-8000-00000000e2e4";

interface Tenant {
  session: Session;
  email: string;
  key: string;
  id: string;
}
const t: { a?: Tenant; b?: Tenant; jwks?: unknown; issuer?: string; first?: string } = {};
const need = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("an earlier step did not run");
  return v;
};

interface Listed {
  id: string;
  as: string;
  channel: string;
  withdraws: string | null;
  receipt_id: string;
  signature_status: string;
  signatures: { kid: string; jws: string }[];
}
const list = async (tenant: Tenant) => {
  const r = await stack().request(`/v1/actions/${tenant.id}/confirmations`, { bearer: tenant.key });
  expect(r.status).toBe(200);
  return json(r) as { data: Listed[]; state: { confirmation_id: string; status: string }[] };
};
const path = (tenant: Tenant) => `/v1/actions/${tenant.id}/confirmations`;
const said = (tenant: Tenant, session: Session, body: unknown) =>
  stack().request(path(tenant), { session, body });

describeConfirm("the agency's confirmation of an action receipt, two tenants", () => {
  it("A and B each have a VERIFIED action and no confirmation", async () => {
    for (const name of ["a", "b"] as const) {
      const email = `e2e-conf-${name}-${run}@example.com`;
      const session = await signUp(email);
      const key = await agentKey(session);
      const flow = await runAction(
        session,
        key,
        `conf-${name}-${run}`,
        verifyUrl,
        verifyText || undefined,
      );
      const state = await waitFor("verification", async () => {
        const r = await stack().request(`/v1/actions/${flow.id}`, { bearer: key });
        const s = json(r) as { status: { verification: string } };
        return s.status.verification === "NOT_CHECKED" ? undefined : s.status.verification;
      });
      expect(state, `the verification of ${name.toUpperCase()}`).toBe("VERIFIED");
      t[name] = { session, email, key, id: flow.id };
    }
    for (const tenant of [need(t.a), need(t.b)])
      expect(await list(tenant)).toEqual({ data: [], state: [] });
    const keys = await stack().request("/.well-known/levyrail-receipt-keys.json");
    t.jwks = json(keys);
    t.issuer = (t.jwks as { issuer: string }).issuer;
  }, 90_000);

  it("what is refused records nothing: an agent key, no CSRF header, another org's person", async () => {
    const a = need(t.a);
    const b = need(t.b);
    // An agent key is not a person: it never confirms.
    const viaKey = await stack().request(path(a), { bearer: a.key, body: { as: "agency" } });
    expect([401, 403]).toContain(viaKey.status);
    // A session without its CSRF token is refused.
    const noCsrf = await stack().request(path(a), {
      session: { cookie: a.session.cookie },
      body: { as: "agency" },
    });
    expect(noCsrf.status).toBeGreaterThanOrEqual(400);
    // B's person on A's receipt is the generic 404, the same as for an id nobody has.
    const foreign = await said(a, b.session, { as: "agency" });
    const unknown = await stack().request(`/v1/actions/${NO_SUCH_ACTION}/confirmations`, {
      session: b.session,
      body: { as: "agency" },
    });
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(foreign.text.replace(a.id, "ID")).toBe(unknown.text.replace(NO_SUCH_ACTION, "ID"));
    // B's agent key reads A's list: the same generic 404 as for an id nobody has, and nothing of A's.
    const readForeign = await stack().request(path(a), { bearer: b.key });
    const readUnknown = await stack().request(`/v1/actions/${NO_SUCH_ACTION}/confirmations`, {
      bearer: b.key,
    });
    expect(readForeign.status).toBe(404);
    expect(readForeign.text.replace(a.id, "ID")).toBe(
      readUnknown.text.replace(NO_SUCH_ACTION, "ID"),
    );
    expect((await list(a)).data).toHaveLength(0);
    expect((await list(b)).data).toHaveLength(0);
  });

  it("A's approver confirms: 201, pending; a second confirmation is refused; B sees nothing of it", async () => {
    const a = need(t.a);
    const b = need(t.b);
    const c = await said(a, a.session, { as: "agency" });
    expect(c.status).toBe(201);
    const row = json(c) as Listed & { receipt_version: number };
    expect(row).toMatchObject({
      receipt_id: a.id,
      receipt_version: 1,
      as: "agency",
      channel: "session",
      withdraws: null,
      signature_status: "pending",
    });
    t.first = row.id;
    const again = await said(a, a.session, { as: "agency" });
    expect(again.status).toBe(409);
    expect((json(again) as { code: string }).code).toBe("already_confirmed");
    expect((await list(a)).data.map((d) => d.id)).toEqual([row.id]);
    // B's own receipt has none, and B's list never names A's row.
    const mine = await list(b);
    expect(mine.data).toHaveLength(0);
    expect(JSON.stringify(mine).includes(row.id)).toBe(false);
  });

  it("the worker signs it; the signature verifies off-line and carries no person or org", async () => {
    const a = need(t.a);
    const b = need(t.b);
    const first = need(t.first);
    const row = await waitFor("a signed confirmation", async () => {
      const found = (await list(a)).data.find((d) => d.id === first);
      return found?.signature_status === "signed" ? found : undefined;
    });
    expect(row.signatures.length).toBeGreaterThanOrEqual(1);
    for (const s of row.signatures) {
      const v = await verifyConfirmation(s.jws, t.jwks, {
        expectedConfirmationId: first,
        expectedIssuer: need(t.issuer),
      });
      expect(v.result).toBe("valid");
      const payload = JSON.parse(
        Buffer.from(s.jws.split(".")[1] ?? "", "base64url").toString("utf8"),
      ) as Record<string, unknown>;
      expect(payload).toMatchObject({
        receipt_id: a.id,
        as: "agency",
        channel: "session",
        withdraws: null,
      });
      // Booleans, so a failure never prints a value.
      const text = JSON.stringify(payload);
      for (const [name, value] of Object.entries({
        "A's address": a.email,
        "A's org": a.session.org,
        "B's org": b.session.org,
        "A's agent key": a.key,
      }))
        expect(text.includes(value), `${name} in the signed confirmation`).toBe(false);
      // The signature of A's row is not the signature of any other id.
      const other = await verifyConfirmation(s.jws, t.jwks, {
        expectedConfirmationId: need(t.b).id,
        expectedIssuer: need(t.issuer),
      });
      expect(other.result).toBe("malformed");
    }
  }, 60_000);

  it("a withdrawal: 201 once, then not withdrawable; B cannot withdraw it; A may confirm again", async () => {
    const a = need(t.a);
    const b = need(t.b);
    const first = need(t.first);
    const foreign = await said(a, b.session, { withdraws: first });
    expect(foreign.status).toBe(404);
    const w = await said(a, a.session, { withdraws: first });
    expect(w.status).toBe(201);
    expect(json(w)).toMatchObject({ as: "agency", withdraws: first });
    const twice = await said(a, a.session, { withdraws: first });
    expect(twice.status).toBe(409);
    expect((json(twice) as { code: string }).code).toBe("not_withdrawable");
    // A row that is not an active confirmation of this receipt is not withdrawable either.
    const nobody = await said(a, a.session, { withdraws: NO_SUCH_ACTION });
    expect([404, 409]).toContain(nobody.status);
    const again = await said(a, a.session, { as: "agency" });
    expect(again.status).toBe(201);
    const l = await list(a);
    expect(l.data).toHaveLength(3);
    expect(l.data.filter((d) => d.withdraws !== null)).toHaveLength(1);
  });

  it("the pack of the receipt carries every signed confirmation, the withdrawal and the later one too", async () => {
    const a = need(t.a);
    // The pack holds what is signed: wait until the worker has signed all three rows.
    await waitFor("all rows signed", async () => {
      const rows = (await list(a)).data;
      return rows.length === 3 && rows.every((d) => d.signature_status === "signed")
        ? true
        : undefined;
    });
    const r = await fetch(new URL(`/v1/actions/${a.id}/evidence-pack`, stack().baseUrl), {
      headers: { Cookie: a.session.cookie },
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    expect(r.status).toBe(200);
    const body = Buffer.from(await r.arrayBuffer());
    // The names of the files, read from the ZIP's central directory by a plain search for `confirmations/`.
    const names = new Set(
      body.toString("latin1").match(/confirmations\/[0-9a-f-]{36}\.jws/g) ?? [],
    );
    const ids = (await list(a)).data.map((d) => d.id);
    expect([...names].map((n) => n.slice(14, 50)).sort()).toEqual([...ids].sort());
  });
});
