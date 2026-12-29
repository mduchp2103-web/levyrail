// @vitest-environment node
// The two-step client (ADR-041) on its routes: method, path and JSON body of each call through the
// real `createApiClient` (global fetch stubbed), a refused code as `ApiProblem`, and the ticket
// only ever in the body, never in the URL. Two people with their own tickets (rule 16).
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem, createApiClient } from "../src/api.js";
import {
  secondStepApi,
  secondStepEnrolApi,
  secondStepSignInApi,
} from "../src/second-step-client.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
}

const json = (status: number, body: unknown, type = "application/json") =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": type } });

/** Stubs fetch with the given answers in order; returns what was sent. */
function stub(answers: Response[]): Sent[] {
  const sent: Sent[] = [];
  let i = 0;
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => {
    const u = url instanceof Request ? url.url : url.toString();
    const raw = init?.body;
    sent.push({
      method: init?.method ?? "GET",
      url: u,
      body: typeof raw === "string" ? JSON.parse(raw) : raw,
    });
    const a = answers[i++];
    return a ? Promise.resolve(a) : Promise.reject(new TypeError("network"));
  });
  return sent;
}

const client = () => createApiClient(undefined, () => "__Host-levyrail_csrf=csrf");
const SETUP = { secret: "JBSWY3DPEHPK3PXP", otpauth_url: "otpauth://totp/Levyrail:x?secret=JBSW" };
const CODES = { recovery_codes: ["ABCD-EFGH-IJKL", "MNOP-QRST-UVWX"] };
const SESSION = { session: { expires_at: "2099-01-01T00:00:00Z" } };
const REFUSED = () =>
  json(400, { status: 400, code: "invalid_second_step" }, "application/problem+json");

const PEOPLE = [
  { name: "Anna", ticket: "t-anna", code: "123456" },
  { name: "Ben", ticket: "t-ben", code: "654321" },
] as const;

describe("secondStepApi (settings, a session)", () => {
  it("status is GET /v1/auth/second-step with no body", async () => {
    const sent = stub([json(200, { enabled: true, recovery_codes_left: 7 })]);
    await expect(secondStepApi(client()).status()).resolves.toEqual({
      enabled: true,
      recovery_codes_left: 7,
    });
    expect(sent).toEqual([{ method: "GET", url: "/v1/auth/second-step", body: undefined }]);
  });

  it("setup sends {} without a code and {code} with one", async () => {
    const sent = stub([json(200, SETUP), json(200, SETUP)]);
    const api = secondStepApi(client());
    await expect(api.setup()).resolves.toEqual(SETUP);
    await expect(api.setup("123456")).resolves.toEqual(SETUP);
    expect(sent).toEqual([
      { method: "POST", url: "/v1/auth/second-step/setup", body: {} },
      { method: "POST", url: "/v1/auth/second-step/setup", body: { code: "123456" } },
    ]);
  });

  it("confirm, disable and new recovery codes post {code} to their routes", async () => {
    const sent = stub([json(200, { ...CODES, ...SESSION }), json(200, {}), json(200, CODES)]);
    const api = secondStepApi(client());
    await expect(api.confirm("111111")).resolves.toEqual(CODES);
    await expect(api.disable("222222")).resolves.toBeUndefined();
    await expect(api.newRecoveryCodes("333333")).resolves.toEqual(CODES);
    expect(sent).toEqual([
      { method: "POST", url: "/v1/auth/second-step/confirm", body: { code: "111111" } },
      { method: "POST", url: "/v1/auth/second-step/disable", body: { code: "222222" } },
      { method: "POST", url: "/v1/auth/second-step/recovery-codes", body: { code: "333333" } },
    ]);
  });

  it.each([
    ["confirm", (c: string) => secondStepApi(client()).confirm(c)],
    ["disable", (c: string) => secondStepApi(client()).disable(c)],
    ["newRecoveryCodes", (c: string) => secondStepApi(client()).newRecoveryCodes(c)],
    ["setup", (c: string) => secondStepApi(client()).setup(c)],
  ])("%s: a 400 invalid_second_step is an ApiProblem with that code", async (_n, call) => {
    stub([REFUSED()]);
    const err: unknown = await call("000000").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiProblem);
    expect((err as ApiProblem).problem.code).toBe("invalid_second_step");
    expect((err as ApiProblem).problem.status).toBe(400);
  });
});

describe.each(PEOPLE)("$name with ticket $ticket", ({ ticket, code }) => {
  it("enrol setup posts {ticket}; confirm posts {code, ticket}; never in the URL", async () => {
    const sent = stub([json(200, SETUP), json(200, { ...CODES, ...SESSION })]);
    const api = secondStepEnrolApi(client());
    await expect(api.setup(ticket)).resolves.toEqual(SETUP);
    await expect(api.confirm(ticket, code)).resolves.toEqual(CODES);
    expect(sent).toEqual([
      { method: "POST", url: "/v1/auth/second-step/setup", body: { ticket } },
      { method: "POST", url: "/v1/auth/second-step/confirm", body: { code, ticket } },
    ]);
    for (const s of sent) expect(s.url).not.toContain(ticket);
  });

  it("sign-in verify posts {ticket, code} and resolves; never in the URL", async () => {
    const sent = stub([json(200, SESSION)]);
    await expect(secondStepSignInApi(client()).verify(ticket, code)).resolves.toBeUndefined();
    expect(sent).toEqual([
      { method: "POST", url: "/v1/auth/second-step/verify", body: { ticket, code } },
    ]);
    expect(sent[0]?.url).not.toContain(ticket);
  });

  it("a refused code at verify and at enrol confirm is ApiProblem invalid_second_step", async () => {
    const sent = stub([REFUSED(), REFUSED()]);
    for (const call of [
      () => secondStepSignInApi(client()).verify(ticket, code),
      () => secondStepEnrolApi(client()).confirm(ticket, code),
    ]) {
      const err: unknown = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiProblem);
      expect((err as ApiProblem).problem.code).toBe("invalid_second_step");
    }
    for (const s of sent) expect(s.url).not.toContain(ticket);
  });
});

it("Anna's and Ben's requests each carry only their own ticket", async () => {
  const sent = stub([json(200, SESSION), json(200, SESSION)]);
  const api = secondStepSignInApi(client());
  await api.verify("t-anna", "123456");
  await api.verify("t-ben", "654321");
  expect(sent.map((s) => s.body)).toEqual([
    { ticket: "t-anna", code: "123456" },
    { ticket: "t-ben", code: "654321" },
  ]);
});
