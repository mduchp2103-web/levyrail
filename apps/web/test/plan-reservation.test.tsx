import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { PlanReservationPage } from "../src/PlanReservation.js";
import { button, drop, focused, press } from "./keyboard-helpers.js";

afterEach(cleanup);

/** ADR-022 §4, the approved wording, verbatim. */
const CONSENT =
  "Levyrail may keep my email address, the plan I chose and my number of clients for up to 12 months, to ask me to confirm the address and then to write to me once about this plan. Nothing is charged and nothing is promised.";
const THANKS = "Thanks. Your place is noted. Nothing is charged and no e-mail is sent now.";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

interface Call {
  url: string;
  method: string;
  body: unknown;
  credentials: RequestCredentials | undefined;
}

/** A signed-out browser: no cookie; every request is recorded; no answer = network failure. */
function open(
  answer?: () => Response | Promise<Response>,
  humanCheck: () => Promise<string> = () => Promise.resolve("tok-1"),
) {
  const calls: Call[] = [];
  const checks: unknown[] = [];
  const client = createApiClient(
    (url, init) => {
      calls.push({
        url: url instanceof Request ? url.url : url.toString(),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
        credentials: init?.credentials,
      });
      return answer ? Promise.resolve(answer()) : Promise.reject(new TypeError("network"));
    },
    () => "",
  );
  render(
    <PlanReservationPage
      client={client}
      humanCheck={(...a) => {
        checks.push(a);
        return humanCheck();
      }}
    />,
  );
  return { calls, checks };
}

const email = () => screen.getByLabelText<HTMLInputElement>("E-mail");
const plan = (n: 1 | 2 | 3) => screen.getByRole<HTMLInputElement>("radio", { name: `Plan ${n}` });
const clients = () => screen.getByLabelText<HTMLInputElement>("Number of clients");
const consent = () => screen.getByRole<HTMLInputElement>("checkbox", { name: CONSENT });
const submit = () => button("Reserve a place") as HTMLButtonElement;
const region = () => document.querySelector("[data-region='reservation-status']");

interface Fill {
  mail?: string;
  n?: 1 | 2 | 3 | null;
  count?: string;
  tick?: boolean;
}
function fill({ mail = "Someone@Example.com", n = 2, count = "3", tick = true }: Fill = {}) {
  fireEvent.change(email(), { target: { value: mail } });
  if (n !== null) fireEvent.click(plan(n));
  fireEvent.change(clients(), { target: { value: count } });
  if (tick) fireEvent.click(consent());
}

/** Submits as a keyboard does: the button has the focus, then it is pressed. */
async function submitByKeyboard() {
  await act(async () => {
    press(submit());
    drop();
    await Promise.resolve();
  });
}

describe("reserve a place on a paid plan (ADR-022 §4; api-spec §6.6c)", () => {
  it("the status region is not a live region itself: its alert or status line is (C7 nit 3)", () => {
    open(() => json(202, {}));
    expect(region()?.hasAttribute("aria-live")).toBe(false);
  });

  it("shows one main, one h1, the fields, the consent sentence and the privacy note", () => {
    open();
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(email().type).toBe("email");
    expect([plan(1), plan(2), plan(3)].map((r) => r.value)).toEqual(["plan_1", "plan_2", "plan_3"]);
    expect(screen.getByRole("group", { name: "Plan" })).toBeTruthy();
    expect(consent().checked).toBe(false);
    const text = screen.getByRole("main").textContent;
    expect(text).toContain(CONSENT);
    expect(text).toMatch(/IP address to Cloudflare/);
    expect(text).toMatch(/up to 12 months/);
    expect(text).toMatch(/backups keep a deleted row until they expire/i);
    // ADR-022 §4: the privacy text makes no compliance claim (no "GDPR compliant" or the like).
    expect(text).not.toMatch(/GDPR|complian/i);
    expect(text).not.toMatch(/GDPR|compliant|we promise|guarantee/i);
    // The status region is there before anything is said, so nothing jumps.
    expect(region()?.textContent).toBe("");
  });

  it("posts exactly the closed body with the human check's token, and confirms neutrally", async () => {
    const { calls, checks } = open(() => json(202, {}));
    fill();
    await submitByKeyboard();
    const thanks = await screen.findByText(THANKS);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/public/plan-reservations");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toEqual({
      email: "Someone@Example.com",
      plan: "plan_2",
      clients: 3,
      consent: true,
      consent_text_version: "plan-reservation-v1",
      human_check: "tok-1",
    });
    expect(Object.keys(calls[0]?.body as object).sort()).toEqual(
      ["clients", "consent", "consent_text_version", "email", "human_check", "plan"].sort(),
    );
    expect(checks).toHaveLength(1);
    expect(focused()).toBe(thanks);
    expect(region()?.contains(thanks)).toBe(true);
    expect(thanks.getAttribute("role")).toBe("status");
  });

  it("a double submit sends one request and the button is disabled while sending", async () => {
    let release: (r: Response) => void = () => {};
    const { calls, checks } = open(() => new Promise<Response>((r) => (release = r)));
    fill();
    await act(async () => {
      fireEvent.submit(submit().closest("form") as HTMLFormElement);
      fireEvent.submit(submit().closest("form") as HTMLFormElement);
      await Promise.resolve();
    });
    expect(submit().disabled).toBe(true);
    await act(async () => {
      press(submit());
      await Promise.resolve();
    });
    expect(checks).toHaveLength(1);
    expect(calls).toHaveLength(1);
    await act(async () => {
      release(json(202, {}));
      await Promise.resolve();
    });
    await screen.findByText(THANKS);
    expect(submit().disabled).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["e-mail", { mail: "no-at-sign" }, () => email(), /e-mail address/i],
    ["e-mail with a blank", { mail: "a b@example.com" }, () => email(), /e-mail address/i],
    // C7 nit 1 on #1414: two @ are caught here, not left to the server's 400.
    ["e-mail with two @", { mail: "a@b@example.com" }, () => email(), /e-mail address/i],
    ["plan", { n: null }, () => plan(1), /choose a plan/i],
    ["clients 0", { count: "0" }, () => clients(), /1 to 1000/],
    ["clients 1001", { count: "1001" }, () => clients(), /1 to 1000/],
    ["clients 2.5", { count: "2.5" }, () => clients(), /1 to 1000/],
    ["clients empty", { count: "" }, () => clients(), /1 to 1000/],
    ["consent", { tick: false }, () => consent(), /tick the box/i],
  ] as const)(
    "an invalid %s is caught before sending; focus moves to it and its error describes it",
    async (_, wrong, field, message) => {
      const { calls, checks } = open(() => json(202, {}));
      fill(wrong);
      await submitByKeyboard();
      const el = field();
      expect(focused()).toBe(el);
      expect(el.getAttribute("aria-invalid")).toBe("true");
      const described = el.getAttribute("aria-describedby");
      expect(described).toBeTruthy();
      expect(document.getElementById(String(described))?.textContent).toMatch(message);
      expect(checks).toHaveLength(0);
      expect(calls).toHaveLength(0);
    },
  );

  it("focus goes to the first invalid field when several are wrong", async () => {
    open(() => json(202, {}));
    fill({ mail: "x", n: null, count: "0", tick: false });
    await submitByKeyboard();
    expect(focused()).toBe(email());
    for (const el of [email(), plan(1), clients(), consent()])
      expect(el.getAttribute("aria-invalid")).toBe("true");
  });

  it("the 1 and 1000 ends are accepted", async () => {
    for (const count of ["1", "1000"]) {
      const { calls } = open(() => json(202, {}));
      fill({ count });
      await submitByKeyboard();
      await screen.findByText(THANKS);
      expect((calls[0]?.body as { clients: number }).clients).toBe(Number(count));
      cleanup();
    }
  });

  it.each([
    [
      "400 validation_failed",
      () => json(400, { code: "validation_failed" }),
      /did not accept one of the values/,
    ],
    [
      "400 turnstile_failed",
      () => json(400, { code: "turnstile_failed" }),
      /human check did not pass/,
    ],
    ["429 rate_limited", () => json(429, { code: "rate_limited" }), /too many attempts/i],
    ["503", () => json(503, { code: "service_unavailable" }), /not available right now/],
    ["500", () => json(500, { code: "internal" }), /no clear answer arrived/i],
    ["no answer", undefined, /no clear answer arrived/i],
  ] as const)(
    "%s says so in the region, takes the focus and never confirms",
    async (_, answer, text) => {
      open(answer);
      fill();
      await submitByKeyboard();
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toMatch(text);
      expect(region()?.contains(alert)).toBe(true);
      expect(focused()).toBe(alert);
      expect(screen.queryByText(THANKS)).toBeNull();
      const page = screen
        .getByRole("main")
        .textContent.replace(/not a payment and not a promise|nothing is promised/gi, "");
      expect(page).not.toMatch(/payment|promise/i);
      expect(submit().disabled).toBe(false);
    },
  );

  it("a human check that does not finish sends nothing", async () => {
    const { calls } = open(
      () => json(202, {}),
      () => Promise.reject(new Error("turnstile failed")),
    );
    fill();
    await submitByKeyboard();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/human check did not finish/i);
    expect(calls).toHaveLength(0);
    expect(focused()).toBe(alert);
  });

  it("never calls the reservation a payment or a promise", async () => {
    open(() => json(202, {}));
    fill();
    await submitByKeyboard();
    await screen.findByText(THANKS);
    const text = screen.getByRole("main").textContent;
    expect(text).toMatch(/not a payment/i);
    expect(text.replace(/not a payment and not a promise|nothing is promised/gi, "")).not.toMatch(
      /payment|promise/i,
    );
  });
});
