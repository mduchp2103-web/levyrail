import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { createConfirmLinkApi, readDone, readView, takeToken } from "../src/confirm-link.js";
import { ConfirmPage } from "../src/ConfirmPage.js";
import { CONFIRM_TITLE, Root } from "../src/Root.js";

/**
 * The client's link page (ADR-034 §3.2, spec §6.6j; DRAFT for January). Two agencies, two tokens:
 * each page shows its own view only. The token leaves the browser only in a POST body; opening
 * never confirms; a confirm whose outcome is unknown is never sent again (rule 5).
 */
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  document.title = "Levyrail";
});

const AGENCIES = [
  { token: "AAAAAAAAAAAAAAAAAAAAAA", name: "North Agency", type: "cms.publish_post" },
  { token: "BBBBBBBBBBBBBBBBBBBBBw", name: "South Studio", type: "notion.update_page" },
] as const;

const view = (a: (typeof AGENCIES)[number], confirmed: number | null = null) => ({
  type: a.type,
  verdict: "VERIFIED",
  checks: [
    { check: "public_url", result: "pass", checked_at: "2026-12-20T10:00:00.000Z" },
    { check: "title", result: "pass", checked_at: "2026-12-20T10:00:01.000Z" },
  ],
  signature_status: "signed",
  agency_display_name: a.name,
  client_confirmed_version: confirmed,
});
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
const problem = (status: number, code: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ type: "about:blank", title: "x", status, code }), {
    status,
    headers: { "Content-Type": "application/problem+json", ...headers },
  });

interface Call {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
  readonly credentials: RequestCredentials | undefined;
}
function client(answers: Record<string, (() => Response)[]>, calls: Call[]) {
  return createApiClient(
    (url, init) => {
      const u = url instanceof Request ? url.url : url.toString();
      calls.push({
        method: init?.method ?? "GET",
        url: u,
        body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
        credentials: init?.credentials,
      });
      const next = answers[u]?.shift();
      return next ? Promise.resolve(next()) : new Promise<Response>(() => undefined);
    },
    () => "",
  );
}
const VIEW = "/public/confirmations/view";
const UNUSABLE =
  "This link has been used or is no longer valid. Your agency can show you the receipt, or send a new link.";
const CONFIRM = "/public/confirmations/confirm";

function open(token: string | null, answers: Record<string, (() => Response)[]>) {
  const calls: Call[] = [];
  render(
    <ConfirmPage
      api={createConfirmLinkApi(client(answers, calls))}
      token={token}
      now={() => Date.parse("2026-12-25T10:00:00.000Z")}
    />,
  );
  return calls;
}
const button = (name: string) => screen.getByRole("button", { name: new RegExp(name) });

describe("takeToken: from the fragment, then out of the address bar", () => {
  it.each(AGENCIES)("$name's token is read and the fragment removed", ({ token }) => {
    window.history.replaceState(null, "", `/confirm#${token}`);
    expect(takeToken()).toBe(token);
    expect(window.location.hash).toBe("");
    expect(window.location.pathname).toBe("/confirm");
  });

  it.each(["#short", "#AAAAAAAAAAAAAAAAAAAAA=", "#AAAAAAAAAAAAAAAAAAAAAAA", "#a.b"])(
    "%s is no token, and is removed too",
    (hash) => {
      window.history.replaceState(null, "", `/confirm${hash}`);
      expect(takeToken()).toBeNull();
      expect(window.location.hash).toBe("");
    },
  );
});

describe("the view", () => {
  it.each(AGENCIES)(
    "$name: its own allowlist only; opening never confirms; the token only in a POST body",
    async (a) => {
      const calls = open(a.token, { [VIEW]: [() => json(200, view(a))] });
      await screen.findByText(`${a.name} asks you to confirm this receipt.`);
      expect(screen.getByText(a.type).tagName).toBe("CODE");
      expect(screen.getByText("Verified")).toBeTruthy();
      expect(screen.getByText("Signed by Levyrail")).toBeTruthy();
      expect(screen.getAllByRole("row").map((r) => r.textContent)).toEqual([
        "CheckResultChecked at",
        "public_urlPassed20 Dec 2026, 10:00 UTC",
        "titlePassed20 Dec 2026, 10:00 UTC",
      ]);
      const other = AGENCIES.find((x) => x !== a);
      expect(document.body.textContent).not.toContain(other?.name);
      expect(calls).toEqual([
        { method: "POST", url: VIEW, body: { token: a.token }, credentials: "same-origin" },
      ]);
      expect(calls.some((c) => c.url.includes(a.token))).toBe(false);
      expect(
        screen.getByText(
          "Confirming records that you have seen this receipt. It is not your signature, and it checks nothing new.",
        ),
      ).toBeTruthy();
    },
  );

  it("no token: the one unusable line, and nothing is asked", async () => {
    const calls = open(null, {});
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This link has been used or is no longer valid. Your agency can show you the receipt, or send a new link.",
    );
    expect(calls).toEqual([]);
  });

  it("404: the same unusable line, in no error tone", async () => {
    open(AGENCIES[0].token, { [VIEW]: [() => problem(404, "not_found")] });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "This link has been used or is no longer valid. Your agency can show you the receipt, or send a new link.",
    );
    expect(alert.className).toBe("confirm-note");
  });

  it("503, then Try again: the link may still work", async () => {
    open(AGENCIES[1].token, {
      [VIEW]: [() => problem(503, "unavailable"), () => json(200, view(AGENCIES[1]))],
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Levyrail could not be reached. Your link may still work. Try again in a moment.",
    );
    fireEvent.click(button("Try again"));
    await screen.findByText(`${AGENCIES[1].name} asks you to confirm this receipt.`);
  });

  it("429 with Retry-After: try again after the time", async () => {
    open(AGENCIES[0].token, {
      [VIEW]: [() => problem(429, "rate_limited", { "Retry-After": "120" })],
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Levyrail could not be reached. Your link may still work. Try again after 25 Dec 2026, 10:02 UTC.",
    );
  });

  it.each([
    ["a payload", { ...view(AGENCIES[0]), payload: {} }],
    ["a cost", { ...view(AGENCIES[0]), cost: "1" }],
    ["another verdict", { ...view(AGENCIES[0]), verdict: "MISMATCH" }],
    ["unsigned", { ...view(AGENCIES[0]), signature_status: "pending" }],
    ["no checks", { ...view(AGENCIES[0]), checks: [] }],
    ["an empty agency name", { ...view(AGENCIES[0]), agency_display_name: " " }],
    ["version 0", { ...view(AGENCIES[0]), client_confirmed_version: 0 }],
    [
      "an impossible time",
      {
        ...view(AGENCIES[0]),
        checks: [{ check: "title", result: "pass", checked_at: "2026-13-45T99:99:99Z" }],
      },
    ],
  ])("an answer with %s is not shown", async (_c, body) => {
    expect(readView(body)).toBeNull();
    open(AGENCIES[0].token, { [VIEW]: [() => json(200, body)] });
    await screen.findByText(/Levyrail could not be reached/);
    expect(screen.queryByText(AGENCIES[0].type)).toBeNull();
  });
});

describe("confirm and withdraw", () => {
  it.each(AGENCIES)("$name: one press, one confirm, then the done line", async (a) => {
    const calls = open(a.token, {
      [VIEW]: [() => json(200, view(a))],
      [CONFIRM]: [
        () =>
          json(200, { as: "client", withdrawn: false, confirmed_at: "2026-12-25T10:00:00.000Z" }),
      ],
    });
    await screen.findByText(`${a.name} asks you to confirm this receipt.`);
    const b = button("Confirm as the client");
    fireEvent.click(b);
    fireEvent.click(b);
    const done = await screen.findByText(
      "Confirmed. The agency sees it on the receipt. You can close this page.",
    );
    expect(calls.filter((c) => c.url === CONFIRM)).toEqual([
      { method: "POST", url: CONFIRM, body: { token: a.token }, credentials: "same-origin" },
    ]);
    expect(document.activeElement).toBe(done.parentElement);
  });

  it("already confirmed: the lead, Withdraw asks once, Keep it keeps it", async () => {
    const calls = open(AGENCIES[1].token, {
      [VIEW]: [() => json(200, view(AGENCIES[1], 2))],
      [CONFIRM]: [
        () =>
          json(200, { as: "client", withdrawn: true, confirmed_at: "2026-12-25T10:00:00.000Z" }),
      ],
    });
    await screen.findByText(
      "Version 2 of this receipt was confirmed through a link sent to the address the agency registered for the client.",
    );
    expect(screen.queryByRole("button", { name: /Confirm as the client/ })).toBeNull();
    fireEvent.click(button("Withdraw the confirmation"));
    expect(
      screen.getByText("Withdraw your confirmation? The agency will see it as withdrawn."),
    ).toBeTruthy();
    fireEvent.click(button("Keep it"));
    expect(calls.filter((c) => c.url === CONFIRM)).toEqual([]);
    fireEvent.click(button("Withdraw the confirmation"));
    fireEvent.click(screen.getByRole("button", { name: /^Withdraw$/ }));
    await screen.findByText(
      "Withdrawn. The agency sees it on the receipt. You can close this page.",
    );
    expect(calls.filter((c) => c.url === CONFIRM)).toHaveLength(1);
  });

  it("C7 S1, rule 5: a lost confirm answer is said as unknown, never resent; the used token is 404", async () => {
    const calls = open(AGENCIES[0].token, {
      // As the server does: the click used the token, so the same token's view is now the 404.
      [VIEW]: [() => json(200, view(AGENCIES[0])), () => problem(404, "not_found")],
      [CONFIRM]: [() => problem(503, "unavailable")],
    });
    await screen.findByText(`${AGENCIES[0].name} asks you to confirm this receipt.`);
    fireEvent.click(button("Confirm as the client"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Levyrail could not tell whether your confirmation was recorded. Your agency can see it on the receipt, and can send you a new link if needed.",
    );
    expect(document.body.textContent).not.toContain("still works");
    fireEvent.click(button("Check again"));
    expect((await screen.findByRole("alert")).textContent).toBe(UNUSABLE);
    expect(calls.filter((c) => c.url === CONFIRM)).toHaveLength(1);
    expect(calls.filter((c) => c.url === VIEW)).toHaveLength(2);
  });

  it("a lost withdrawal answer: its own unknown line", async () => {
    open(AGENCIES[1].token, {
      [VIEW]: [() => json(200, view(AGENCIES[1], 3))],
      [CONFIRM]: [() => json(200, { as: "client", withdrawn: true })],
    });
    await screen.findByText(
      "Version 3 of this receipt was confirmed through a link sent to the address the agency registered for the client.",
    );
    fireEvent.click(button("Withdraw the confirmation"));
    fireEvent.click(screen.getByRole("button", { name: /^Withdraw$/ }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Levyrail could not tell whether your withdrawal was recorded. Your agency can see it on the receipt, and can send you a new link if needed.",
    );
  });

  it("a confirm refused by the rate limit: the link may still work, Try again reads the view", async () => {
    const calls = open(AGENCIES[1].token, {
      [VIEW]: [() => json(200, view(AGENCIES[1])), () => json(200, view(AGENCIES[1]))],
      [CONFIRM]: [() => problem(429, "rate_limited", { "Retry-After": "60" })],
    });
    await screen.findByText(`${AGENCIES[1].name} asks you to confirm this receipt.`);
    fireEvent.click(button("Confirm as the client"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Levyrail could not be reached. Your link may still work. Try again after 25 Dec 2026, 10:01 UTC.",
    );
    fireEvent.click(button("Try again"));
    expect(document.activeElement?.tagName).toBe("H1");
    await screen.findByRole("button", { name: /Confirm as the client/ });
    expect(calls.filter((c) => c.url === CONFIRM)).toHaveLength(1);
  });

  it("C7 nit: Try again keeps the focus on the page (the heading), not <body>", async () => {
    open(AGENCIES[0].token, {
      [VIEW]: [() => problem(503, "unavailable")],
    });
    await screen.findByText(/Levyrail could not be reached/);
    fireEvent.click(button("Try again"));
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
  });

  it("a confirm answered 404: the unusable line", async () => {
    open(AGENCIES[1].token, {
      [VIEW]: [() => json(200, view(AGENCIES[1]))],
      [CONFIRM]: [() => problem(404, "not_found")],
    });
    await screen.findByText(`${AGENCIES[1].name} asks you to confirm this receipt.`);
    fireEvent.click(button("Confirm as the client"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This link has been used or is no longer valid. Your agency can show you the receipt, or send a new link.",
    );
  });

  it.each([
    [{ as: "client", withdrawn: false, confirmed_at: "2026-12-25T10:00:00.000Z", id: "x" }],
    [{ as: "agency", withdrawn: false, confirmed_at: "2026-12-25T10:00:00.000Z" }],
    [{ as: "client", withdrawn: "no", confirmed_at: "2026-12-25T10:00:00.000Z" }],
  ])("readDone refuses %j", (x) => {
    expect(readDone(x)).toBeNull();
  });
});

describe("/confirm in Root, behind its build flag", () => {
  const mount = (on: boolean, calls: Call[]) => {
    window.history.replaceState(null, "", `/confirm#${AGENCIES[0].token}`);
    render(
      <Root
        client={client({ [VIEW]: [() => json(200, view(AGENCIES[0]))] }, calls)}
        humanCheck={() => Promise.reject(new Error("not used"))}
        publicPages={{ publicMetrics: false, planReservations: false, confirmations: on }}
      />,
    );
  };

  it("on: the page, its tab named, the token out of the address bar", async () => {
    const calls: Call[] = [];
    mount(true, calls);
    await screen.findByText(`${AGENCIES[0].name} asks you to confirm this receipt.`);
    expect(document.title).toBe(CONFIRM_TITLE);
    expect(window.location.hash).toBe("");
    expect(calls.map((c) => c.url)).toEqual([VIEW]);
  });

  it("off: the planned routes are never asked", async () => {
    const calls: Call[] = [];
    mount(false, calls);
    await waitFor(() => {
      expect(calls.length).toBeGreaterThan(0);
    });
    expect(calls.filter((c) => c.url.startsWith("/public/confirmations"))).toEqual([]);
  });
});

/** C12's delta read at 4bd76aef (#2222 8058716360) against #2203 §2: the lead, the ask's focus. */
describe("the link page, C12 delta (#2203 §2)", () => {
  const LEAD =
    "Version 2 of this receipt was confirmed through a link sent to the address the agency registered for the client.";
  const NEWER =
    "To confirm a newer version, if there is one, withdraw this confirmation, then ask the agency for a new link.";
  const confirmedPage = (answers: (() => Response)[] = []) =>
    open(AGENCIES[1].token, {
      [VIEW]: [() => json(200, view(AGENCIES[1], 2))],
      [CONFIRM]: answers,
    });

  it('1: the lead never says "you", and the line on a newer version is always there', async () => {
    confirmedPage();
    await screen.findByText(LEAD);
    expect(screen.getByText(NEWER)).toBeTruthy();
    expect(document.body.textContent).not.toContain("You confirmed");
  });

  it("1: a page not yet confirmed has neither line", async () => {
    open(AGENCIES[0].token, { [VIEW]: [() => json(200, view(AGENCIES[0]))] });
    await screen.findByText(`${AGENCIES[0].name} asks you to confirm this receipt.`);
    expect(document.body.textContent).not.toContain(NEWER);
    expect(document.body.textContent).not.toContain("was confirmed through a link");
  });

  it("2: unreachable says the link may still work, never that it does", async () => {
    open(AGENCIES[0].token, { [VIEW]: [() => problem(503, "unavailable")] });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Levyrail could not be reached. Your link may still work. Try again in a moment.",
    );
    expect(document.body.textContent).not.toContain("still works");
  });

  it("3: opening the ask moves the focus to Keep it", async () => {
    confirmedPage();
    await screen.findByText(LEAD);
    fireEvent.click(button("Withdraw the confirmation"));
    expect(document.activeElement).toBe(button("Keep it"));
  });

  it("3: Keep it closes the ask and the focus returns to Withdraw the confirmation", async () => {
    const calls = confirmedPage();
    await screen.findByText(LEAD);
    fireEvent.click(button("Withdraw the confirmation"));
    fireEvent.click(button("Keep it"));
    expect(document.activeElement).toBe(button("Withdraw the confirmation"));
    expect(calls.filter((c) => c.url === CONFIRM)).toEqual([]);
  });

  it("3: Escape closes the ask and the focus returns to Withdraw the confirmation", async () => {
    const calls = confirmedPage();
    await screen.findByText(LEAD);
    fireEvent.click(button("Withdraw the confirmation"));
    fireEvent.keyDown(button("Keep it"), { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Withdraw your confirmation?" })).toBeNull();
    expect(document.activeElement).toBe(button("Withdraw the confirmation"));
    expect(calls.filter((c) => c.url === CONFIRM)).toEqual([]);
  });

  it("C7 S1, rule 5: Keep it while the withdrawal is out does nothing; one POST only", async () => {
    // No answer queued: the withdrawal stays unanswered, its outcome unknown.
    const calls = confirmedPage();
    await screen.findByText(LEAD);
    fireEvent.click(button("Withdraw the confirmation"));
    fireEvent.click(screen.getByRole("button", { name: /^Withdraw$/ }));
    fireEvent.click(button("Keep it"));
    expect(screen.getByRole("group", { name: "Withdraw your confirmation?" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Withdraw the confirmation/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Withdraw$/ }));
    expect(calls.filter((c) => c.url === CONFIRM)).toHaveLength(1);
  });

  it("C7 nit: Escape while the withdrawal is out does not close the ask", async () => {
    const calls = confirmedPage();
    await screen.findByText(LEAD);
    fireEvent.click(button("Withdraw the confirmation"));
    fireEvent.click(screen.getByRole("button", { name: /^Withdraw$/ }));
    fireEvent.keyDown(button("Keep it"), { key: "Escape" });
    expect(screen.getByRole("group", { name: "Withdraw your confirmation?" })).toBeTruthy();
    expect(calls.filter((c) => c.url === CONFIRM)).toHaveLength(1);
  });

  it("3: after the answer, the result's status slot holds the focus", async () => {
    confirmedPage([
      () => json(200, { as: "client", withdrawn: true, confirmed_at: "2026-12-25T10:00:00.000Z" }),
    ]);
    await screen.findByText(LEAD);
    fireEvent.click(button("Withdraw the confirmation"));
    fireEvent.click(screen.getByRole("button", { name: /^Withdraw$/ }));
    const done = await screen.findByRole("status");
    await waitFor(() => {
      expect(done.textContent).toBe(
        "Withdrawn. The agency sees it on the receipt. You can close this page.",
      );
    });
    expect(document.activeElement).toBe(done.parentElement);
  });

  it("4 (nit): the ask's Withdraw carries its opener's x icon; Keep it has none", async () => {
    confirmedPage();
    await screen.findByText(LEAD);
    const x = [...button("Withdraw the confirmation").querySelectorAll("svg path")].map((e) =>
      e.getAttribute("d"),
    );
    expect(x).toEqual(["M18 6 6 18", "m6 6 12 12"]);
    fireEvent.click(button("Withdraw the confirmation"));
    const withdraw = screen.getByRole("button", { name: /^Withdraw$/ });
    expect([...withdraw.querySelectorAll("svg path")].map((e) => e.getAttribute("d"))).toEqual(x);
    expect(button("Keep it").querySelector("svg")).toBeNull();
  });
});
