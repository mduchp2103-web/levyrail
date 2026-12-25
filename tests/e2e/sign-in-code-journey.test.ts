// The six-digit sign-in code over HTTP, against a running stack, with the switch off and with it on
// (ADR-005b §2.1 and §2.2, api-spec §6.2, hard rule 2). With the switch off
// the e-mail carries no code and the route is the generic 404; with it on the code signs the person
// in like the link, one wrong answer for every refusal, and a spent code never works again.
//
// Runs only with E2E_BASE_URL, E2E_OUTBOX_SECRET and E2E_SIGNIN_CODE=on|off, which must say how the
// stack was started (LEVYRAIL_SIGNIN_CODE_ENABLED); otherwise it is skipped. A run with the switch on
// sends 4 e-mails and makes about 12 counted verifications: with the default limits (10 e-mails and 30
// verifications an hour per address) a stack takes two or three runs an hour.
import { describe, expect, it } from "vitest";
import { json } from "./client.js";
import { humanToken, outboxSecret, stack, target } from "./support.js";

const mode = process.env.E2E_SIGNIN_CODE ?? "";
const enabled = target !== null && outboxSecret !== "" && (mode === "on" || mode === "off");
const describeOn = describe.skipIf(!enabled || mode !== "on");
const describeOff = describe.skipIf(!enabled || mode !== "off");

const run = Math.random().toString(36).slice(2, 10);
const LINK = /\/auth\/callback#token=([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/;
const CODE = /type this code on the sign-in page: (\d{6})(?!\d)/;

/** Asks for a sign-in e-mail and returns its text. */
async function mail(email: string): Promise<string> {
  const sent = await stack().request("/v1/auth/magic-link", {
    body: { email, turnstile_token: humanToken },
  });
  expect(sent.status).toBe(202);
  const until = Date.now() + 5_000;
  for (;;) {
    const r = await stack().request(`/internal/e2e/outbox?to=${encodeURIComponent(email)}`, {
      bearer: outboxSecret,
    });
    if (r.status === 200) return (json(r) as { text: string }).text;
    if (r.status !== 404 || Date.now() > until) throw new Error(`outbox: ${String(r.status)}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}

const verify = (email: string, code: string) =>
  stack().request("/v1/auth/sign-in-code/verify", { body: { email, code } });

describeOff("the sign-in code, switch off", () => {
  it("the e-mail has the link and no code; the route is the generic 404 of an unknown path", async () => {
    const email = `e2e-code-off-${run}@example.com`;
    const text = await mail(email);
    expect(LINK.test(text)).toBe(true);
    expect(CODE.test(text)).toBe(false);
    expect(/\b\d{6}\b/.test(text)).toBe(false);
    const asked = await verify(email, "123456");
    const unknown = await stack().request("/v1/auth/no-such-route", {
      body: { email, code: "123456" },
    });
    expect(asked.status).toBe(404);
    expect(asked.text.replace(/"instance":"[^"]*"/, "")).toBe(
      unknown.text.replace(/"instance":"[^"]*"/, ""),
    );
    expect(asked.headers.getSetCookie()).toHaveLength(0);
  });
});

describeOn("the sign-in code, switch on", () => {
  it("the e-mail carries the link and a six-digit code; the code signs in like the link", async () => {
    const email = `e2e-code-on-${run}@example.com`;
    const text = await mail(email);
    const code = CODE.exec(text)?.[1];
    expect(code).toMatch(/^\d{6}$/);
    expect(LINK.test(text)).toBe(true);
    const ok = await verify(email, code ?? "");
    expect(ok.status).toBe(200);
    const body = json(ok) as { user: { email: string }; org: { id: string }; csrf_token: string };
    expect(body.user.email).toBe(email);
    const cookie = ok.headers
      .getSetCookie()
      .map((c) => c.split(";")[0] ?? "")
      .join("; ");
    expect(cookie.includes("__Host-levyrail_session=")).toBe(true);
    const me = await stack().request("/v1/session", { session: { cookie } });
    expect(me.status).toBe(200);
    expect((json(me) as { org: { id: string } }).org.id).toBe(body.org.id);
    // A spent code never works again, and it is the same answer as a code that never existed.
    const again = await verify(email, code ?? "");
    expect(again.status).toBe(400);
    expect(again.headers.getSetCookie()).toHaveLength(0);
    const never = await verify(`e2e-code-none-${run}@example.com`, "000000");
    expect(never.status).toBe(400);
    expect(again.text).toBe(never.text);
    for (const h of ["content-type", "cache-control", "www-authenticate"])
      expect(again.headers.get(h), h).toBe(never.headers.get(h));
    expect((json(again) as { code: string }).code).toBe("invalid_code");
  });

  it("one person's code never signs in another person, and each gets their own org", async () => {
    const a = `e2e-code-pa-${run}@example.com`;
    const b = `e2e-code-pb-${run}@example.com`;
    const codeA = CODE.exec(await mail(a))?.[1] ?? "";
    const codeB = CODE.exec(await mail(b))?.[1] ?? "";
    // Two six-digit codes are equal about once in a million: then the cross attempt would sign B in.
    expect(codeA).not.toBe(codeB);
    const cross = await verify(b, codeA);
    expect(cross.status).toBe(400);
    expect((json(cross) as { code: string }).code).toBe("invalid_code");
    expect(cross.headers.getSetCookie()).toHaveLength(0);
    // The failed cross attempt used up nothing of A's own code.
    const orgs: string[] = [];
    for (const [email, code] of [
      [a, codeA],
      [b, codeB],
    ] as const) {
      const ok = await verify(email, code);
      expect(ok.status).toBe(200);
      const body = json(ok) as { user: { email: string }; org: { id: string } };
      expect(body.user.email).toBe(email);
      orgs.push(body.org.id);
    }
    expect(orgs[0]).not.toBe(orgs[1]);
  });

  it("five wrong codes void the code; the link of the same e-mail still works; no tenant in the body", async () => {
    const email = `e2e-code-wrong-${run}@example.com`;
    const text = await mail(email);
    const code = CODE.exec(text)?.[1] ?? "";
    const wrong = code === "111111" ? "222222" : "111111";
    const answers = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      const r = await verify(email, wrong);
      expect(r.status).toBe(400);
      answers.add(r.text);
    }
    expect(answers.size).toBe(1);
    // The right code is now void (ADR-005b §2.2): the same answer as for a wrong one.
    const voided = await verify(email, code);
    expect(voided.status).toBe(400);
    expect(voided.text).toBe([...answers][0]);
    expect(voided.headers.getSetCookie()).toHaveLength(0);
    // The link of the same e-mail is a different credential and still signs the person in.
    const token = LINK.exec(text)?.[1];
    const viaLink = await stack().request("/v1/auth/magic-link/verify", { body: { token } });
    expect(viaLink.status).toBe(200);
    // A tenant or a user in the request is refused, whatever the code (hard rule 2).
    for (const extra of [{ org_id: "0190f5d2-0000-7000-8000-00000000e2e3" }, { user_id: "x" }]) {
      const r = await stack().request("/v1/auth/sign-in-code/verify", {
        body: { email, code: "123456", ...extra },
      });
      expect(r.status).toBe(400);
      expect((json(r) as { code: string }).code).toBe("validation_failed");
    }
    // Not six digits: validation, never a guess against a stored code.
    for (const bad of ["12345", "1234567", "12345a", " 12345", "١٢٣٤٥٦"]) {
      const r = await verify(email, bad);
      expect(r.status).toBe(400);
      expect((json(r) as { code: string }).code).toBe("validation_failed");
    }
  });
});
