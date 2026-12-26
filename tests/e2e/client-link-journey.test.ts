// The client's side of a confirmation over HTTP, against a running stack, two tenants (ADR-034 §3.2,
// api-spec §6.6j, hard rules 2, 5 and 16): the client org's address is set and checked with a code;
// an approver asks the client to confirm; the worker mails the link; the page's two routes show the
// receipt and record the confirmation once; the confirmation is signed and verifies off-line; the
// other org sees and loses nothing; every token that opens nothing answers the same generic 404.
//
// Runs only with E2E_BASE_URL, E2E_OUTBOX_SECRET, E2E_VERIFY_URL, E2E_CONFIRMATIONS=1 and
// E2E_LINK_MAILS_URL: a plain-http address of a mail catcher that the stack's worker sends through
// and that answers, one JSON object per line, `{ "to": [address], "text": "..." }` for each mail it
// received. The stack's app origin (the page the link opens) must be https. Without the variables
// the file is skipped. One run makes 2 sign-ups.
import { describe, expect, it } from "vitest";
import { verifyConfirmation } from "../../packages/sdk-ts/src/index.js";
import { json } from "./client.js";
import { agentKey, outboxSecret, runAction, signUp, stack, target, waitFor } from "./support.js";
import type { Session } from "./support.js";

const verifyUrl = process.env.E2E_VERIFY_URL ?? "";
const verifyText = process.env.E2E_VERIFY_TEXT ?? "";
const mailsUrl = process.env.E2E_LINK_MAILS_URL ?? "";
const enabled =
  target !== null &&
  outboxSecret !== "" &&
  verifyUrl !== "" &&
  mailsUrl !== "" &&
  process.env.E2E_CONFIRMATIONS === "1";
const describeLink = describe.skipIf(!enabled);

const run = Math.random().toString(36).slice(2, 10);
const NO_SUCH_ACTION = "0190f5d2-0000-7000-8000-00000000e2e5";
const VIEW = "/public/confirmations/view";
const CONFIRM = "/public/confirmations/confirm";
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

interface Tenant {
  session: Session;
  email: string;
  client: string;
  key: string;
  id: string;
  token?: string;
  confirmation?: string;
}
const t: { a?: Tenant; b?: Tenant; jwks?: unknown } = {};
const need = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("an earlier step did not run");
  return v;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const requestPath = (x: Tenant) => `/v1/actions/${x.id}/confirmation-requests`;
const problem = (r: { text: string }) => (JSON.parse(r.text) as { code: string }).code;

/** `PUT` is not a method of the shared client, so this one call is made here. */
const putAddress = (x: Tenant, email: string) =>
  fetch(new URL("/v1/client-org/confirmation-email", stack().baseUrl), {
    method: "PUT",
    headers: {
      Cookie: x.session.cookie,
      "X-CSRF-Token": x.session.csrf,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ email }),
    signal: AbortSignal.timeout(10_000),
  });
const checkAddress = (x: Tenant, code: string, as: Tenant = x) =>
  stack().request("/v1/client-org/confirmation-email/check", {
    session: as.session,
    body: { code },
  });
const codeMail = async (address: string) => {
  const r = await waitFor("the code mail", async () => {
    const got = await stack().request(`/internal/e2e/outbox?to=${encodeURIComponent(address)}`, {
      bearer: outboxSecret,
    });
    return got.status === 200 ? got : undefined;
  });
  return /\b(\d{6})\b/.exec((json(r) as { text: string }).text)?.[1] ?? "";
};
/** The mails the catcher got for one address. */
const mailsTo = async (address: string) => {
  const r = await fetch(mailsUrl, { signal: AbortSignal.timeout(10_000) });
  const lines = (await r.text()).split("\n").filter((l) => l.trim() !== "");
  return lines
    .map((l) => JSON.parse(l) as { to: string[]; text: string })
    .filter((m) => m.to.includes(address));
};
const view = (token: string) => stack().request(VIEW, { body: { token } });
const list = async (x: Tenant) => {
  const r = await stack().request(`/v1/actions/${x.id}/confirmations`, { bearer: x.key });
  expect(r.status).toBe(200);
  return json(r) as {
    data: {
      id: string;
      as: string;
      channel: string;
      signature_status: string;
      signatures: { jws: string }[];
    }[];
  };
};
/** A refusal's body with the id of the request masked, so two refusals can be compared byte for byte. */
const generic = (text: string) => text.replace(/\/v1\/actions\/[0-9a-f-]{36}/g, "/v1/actions/ID");

describeLink("the client's confirmation of an action receipt, two tenants", () => {
  it("A and B each have a VERIFIED action and the keys of the issuer", async () => {
    for (const name of ["a", "b"] as const) {
      const email = `e2e-link-${name}-${run}@example.com`;
      const session = await signUp(email);
      const key = await agentKey(session);
      const flow = await runAction(
        session,
        key,
        `link-${name}-${run}`,
        verifyUrl,
        verifyText || undefined,
      );
      const state = await waitFor("verification", async () => {
        const r = await stack().request(`/v1/actions/${flow.id}`, { bearer: key });
        const s = json(r) as { status: { verification: string } };
        return s.status.verification === "NOT_CHECKED" ? undefined : s.status.verification;
      });
      expect(state, `the verification of ${name.toUpperCase()}`).toBe("VERIFIED");
      t[name] = {
        session,
        email,
        client: `e2e-link-client-${name}-${run}@example.com`,
        key,
        id: flow.id,
      };
    }
    t.jwks = json(await stack().request("/.well-known/levyrail-receipt-keys.json"));
  }, 90_000);

  it("no request before the address is checked; an agent key and another org's person are refused", async () => {
    const a = need(t.a);
    const b = need(t.b);
    const early = await stack().request(requestPath(a), { session: a.session, body: {} });
    expect(early.status).toBe(409);
    expect(problem(early)).toBe("confirmation_email_unchecked");
    const viaKey = await stack().request(requestPath(a), { bearer: a.key, body: {} });
    expect(viaKey.status).toBe(403);
    expect(problem(viaKey)).toBe("wrong_principal_kind");
    const noCsrf = await stack().request(requestPath(a), {
      session: { cookie: a.session.cookie },
      body: {},
    });
    expect(noCsrf.status).toBe(403);
    expect(problem(noCsrf)).toBe("csrf_failed");
    // B's person on A's action is the same 404 as an action that nobody has.
    const foreign = await stack().request(requestPath(a), { session: b.session, body: {} });
    const unknown = await stack().request(`/v1/actions/${NO_SUCH_ACTION}/confirmation-requests`, {
      session: b.session,
      body: {},
    });
    expect(foreign.status).toBe(404);
    expect(generic(foreign.text)).toBe(generic(unknown.text));
  });

  it("each client address is set, a wrong code and another org's code check nothing, the right one does", async () => {
    const a = need(t.a);
    const b = need(t.b);
    for (const x of [a, b]) expect((await putAddress(x, x.client)).status).toBe(200);
    const codeA = await codeMail(a.client);
    const codeB = await codeMail(b.client);
    expect(codeA).toMatch(/^\d{6}$/);
    const other = codeA === "000000" ? "111111" : "000000";
    const wrong = await checkAddress(a, other);
    expect(wrong.status).toBe(409);
    expect(problem(wrong)).toBe("code_invalid");
    // A's code in B's session, and B's in A's: the code belongs to its org's address.
    if (codeA !== codeB) {
      expect(problem(await checkAddress(b, codeA))).toBe("code_invalid");
      expect(problem(await checkAddress(a, codeB))).toBe("code_invalid");
    }
    for (const [x, code] of [
      [a, codeA],
      [b, codeB],
    ] as const) {
      const ok = await checkAddress(x, code);
      expect(ok.status).toBe(200);
      expect(json(ok)).toEqual({ email: x.client, status: "checked" });
    }
  }, 60_000);

  it("the request: 201 with no address in the answer; a second one while it is open is 409; an extra key is refused", async () => {
    for (const x of [need(t.a), need(t.b)]) {
      const extra = await stack().request(requestPath(x), {
        session: x.session,
        body: { to: "x@example.com" },
      });
      expect(extra.status).toBe(400);
      const r = await stack().request(requestPath(x), { session: x.session, body: {} });
      expect(r.status).toBe(201);
      const body = json(r) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual([
        "created_at",
        "expires_at",
        "id",
        "receipt_id",
        "receipt_kind",
        "status",
      ]);
      expect(body).toMatchObject({ receipt_kind: "action", receipt_id: x.id, status: "open" });
      expect(r.text.includes(x.client)).toBe(false);
      const again = await stack().request(requestPath(x), { session: x.session, body: {} });
      expect(again.status).toBe(409);
      expect(problem(again)).toBe("confirmation_request_open");
    }
  });

  it("the worker mails each client once, to its own address, with a link and nothing else of the system", async () => {
    const a = need(t.a);
    const b = need(t.b);
    for (const [x, y] of [
      [a, b],
      [b, a],
    ] as const) {
      const mails = await waitFor("the link mail", async () => {
        const got = await mailsTo(x.client);
        return got.length > 0 ? got : undefined;
      });
      // Not sent twice: wait a little for a duplicate that should not come.
      await sleep(3000);
      expect(await mailsTo(x.client)).toHaveLength(1);
      const text = mails[0]?.text ?? "";
      const link = /https:\/\/[^\s/]+\/confirm#([A-Za-z0-9_-]{22})(?=\s|$)/.exec(text);
      expect(link, "a link of the page with a 22-character token").not.toBeNull();
      const found = link?.[1];
      if (found === undefined) throw new Error("no link in the mail");
      x.token = found;
      // Booleans, so a failure never prints a mail.
      expect(UUID_ANYWHERE.test(text), "an id in the mail").toBe(false);
      for (const [name, value] of Object.entries({
        "the other client's address": y.client,
        "an address of a person": x.email,
        "the local part of that address": x.email.split("@")[0] ?? x.email,
        "the agent key": x.key,
        "the org": x.session.org,
        "the other org": y.session.org,
      }))
        expect(text.includes(value), `${name} in the mail`).toBe(false);
    }
    expect(need(a.token)).not.toBe(need(b.token));
  }, 60_000);

  it("the view shows the receipt's allowlist and the right agency; opening it twice confirms nothing; no other token opens anything", async () => {
    const a = need(t.a);
    const b = need(t.b);
    const first = await view(need(a.token));
    expect(first.status).toBe(200);
    const body = json(first) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "agency_display_name",
      "checks",
      "client_confirmed_version",
      "signature_status",
      "type",
      "verdict",
    ]);
    expect(body).toMatchObject({
      type: "http.request",
      verdict: "VERIFIED",
      signature_status: "signed",
      client_confirmed_version: null,
    });
    expect(first.text.includes(b.session.org) || first.text.includes(a.session.org)).toBe(false);
    expect(first.text.includes(a.client) || first.text.includes(b.client)).toBe(false);
    // Neither agency has a branding name, so the client reads the fixed fallback, and never a name made
    // from the agency's own address (its local part, or "<local part>'s account").
    const viewB = await view(need(b.token));
    const seenB = json(viewB) as { agency_display_name: string };
    expect([body.agency_display_name, seenB.agency_display_name]).toEqual([
      "An agency that uses Levyrail",
      "An agency that uses Levyrail",
    ]);
    // Neither view holds a part of either agency's address.
    for (const seen of [first, viewB])
      for (const x of [a, b]) {
        const local = x.email.split("@")[0] ?? "";
        expect(local.length, "the address has a local part").toBeGreaterThan(3);
        expect(seen.text.includes(local), "the agency's address part in a view").toBe(false);
      }
    expect((await view(need(a.token))).status).toBe(200);
    expect((await list(a)).data).toHaveLength(0);
    // A token that opens nothing: unknown, short, long, of another case, with a space. One answer, byte for byte.
    const token = need(a.token);
    const nothing = await view("A".repeat(22));
    expect(nothing.status).toBe(404);
    for (const bad of [
      "A".repeat(21),
      "A".repeat(23),
      token.slice(0, 21),
      `${token} `,
      `${token.slice(0, 21)}!`,
      "",
    ]) {
      const r = await view(bad);
      expect(r.status, "a token that is not one").toBe(400);
      expect(problem(r)).toBe("validation_failed");
    }
    const sameShape = await view(`${token.slice(0, 21)}${token.endsWith("A") ? "B" : "A"}`);
    expect(sameShape.status).toBe(404);
    expect(sameShape.text).toBe(nothing.text);
  });

  it("A's confirmation is recorded once; the used link and the unknown one answer the same; B's link is untouched", async () => {
    const a = need(t.a);
    const b = need(t.b);
    const done = await stack().request(CONFIRM, { body: { token: need(a.token) } });
    expect(done.status).toBe(201);
    const body = json(done) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["as", "confirmed_at", "withdrawn"]);
    expect(body).toMatchObject({ as: "client", withdrawn: false });
    const unknown = await stack().request(CONFIRM, { body: { token: "A".repeat(22) } });
    const used = await stack().request(CONFIRM, { body: { token: need(a.token) } });
    expect(used.status).toBe(404);
    expect(used.text).toBe(unknown.text);
    expect((await view(need(a.token))).text).toBe(unknown.text);
    expect((await view(need(b.token))).status).toBe(200);
    expect((await list(b)).data).toHaveLength(0);
  });

  it("the client's row is signed by the worker and verifies off-line; it names no address, token or org; B's list has none of it", async () => {
    const a = need(t.a);
    const b = need(t.b);
    const row = await waitFor("a signed client confirmation", async () => {
      const found = (await list(a)).data.find((d) => d.as === "client");
      return found?.signature_status === "signed" ? found : undefined;
    });
    a.confirmation = row.id;
    expect(row.channel).toBe("email_link");
    expect((await list(a)).data).toHaveLength(1);
    const jws = row.signatures[0]?.jws ?? "";
    const v = await verifyConfirmation(jws, t.jwks, {
      expectedConfirmationId: row.id,
      expectedIssuer: (t.jwks as { issuer: string }).issuer,
    });
    expect(v.result).toBe("valid");
    const payload = Buffer.from(jws.split(".")[1] ?? "", "base64url").toString("utf8");
    expect(JSON.parse(payload)).toMatchObject({
      as: "client",
      channel: "email_link",
      receipt_id: a.id,
      withdraws: null,
    });
    for (const [name, value] of Object.entries({
      "the client's address": a.client,
      "the token": need(a.token),
      "A's org": a.session.org,
      "B's org": b.session.org,
      "A's address": a.email,
    }))
      expect(payload.includes(value), `${name} in the signed confirmation`).toBe(false);
    expect(JSON.stringify(await list(b)).includes(row.id)).toBe(false);
  }, 60_000);

  it("B confirms its own receipt; A's list is as it was; the private pack carries the client's row", async () => {
    const a = need(t.a);
    const b = need(t.b);
    expect((await stack().request(CONFIRM, { body: { token: need(b.token) } })).status).toBe(201);
    const rowB = await waitFor("B's row signed", async () => {
      const l = await list(b);
      return l.data.length === 1 && l.data[0]?.signature_status === "signed"
        ? l.data[0]
        : undefined;
    });
    b.confirmation = rowB.id;
    expect((await list(a)).data.map((d) => d.id)).toEqual([need(a.confirmation)]);
    const r = await fetch(new URL(`/v1/actions/${a.id}/evidence-pack`, stack().baseUrl), {
      headers: { Cookie: a.session.cookie },
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    expect(r.status).toBe(200);
    const body = Buffer.from(await r.arrayBuffer()).toString("latin1");
    expect(body.includes(`confirmations/${need(a.confirmation)}.jws`)).toBe(true);
    expect(body.includes(`confirmations/${need(b.confirmation)}.jws`)).toBe(false);
  }, 60_000);
});
