// The owner's service totals, part 2 (ops #5 8137919352, 8137951338; look C12 8138145385; access
// C2's ADR-005 §18): the page. The code step, the drawing of the figures, the rule of 20 in words,
// the step's end, and the dashboard's own code never naming the page or its route. The reading
// and the figures are part 1 (owner-totals-read.test.tsx). The figures are made up.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OwnerPage } from "../src/owner/OwnerPage.js";
import { sample } from "./owner-sample.js";

afterEach(cleanup);

function api(totals: unknown, opts: { owner?: boolean } = {}) {
  let stepped = opts.owner === true;
  const calls: string[] = [];
  const fetcher = vi.fn((url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url === "/v1/owner/step-up") {
      const ok = init?.body === JSON.stringify({ code: "123456" });
      stepped ||= ok;
      return Promise.resolve(new Response(null, { status: ok ? 204 : 404 }));
    }
    if (url === "/v1/owner/totals" && stepped)
      return Promise.resolve(Response.json(totals, { status: 200 }));
    return Promise.resolve(new Response('{"error":"not_found"}', { status: 404 }));
  });
  return { fetcher, calls };
}

describe("the page", () => {
  it("without the owner's step shows only the code field, no figure", async () => {
    render(<OwnerPage fetcher={api(sample()).fetcher} />);
    await screen.findByLabelText("Code from your authenticator app");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Service totals");
    expect(screen.queryByRole("group", { name: "Accounts" })).toBeNull();
  });

  it("a wrong code says so and shows nothing more", async () => {
    render(<OwnerPage fetcher={api(sample()).fetcher} />);
    fireEvent.change(await screen.findByLabelText("Code from your authenticator app"), {
      target: { value: "000000" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The code was not accepted.");
    expect(screen.queryByRole("group", { name: "Accounts" })).toBeNull();
  });

  it("the right code reads the totals once and draws them, with the step's end", async () => {
    const { fetcher, calls } = api(sample());
    render(<OwnerPage fetcher={fetcher} now={() => Date.parse("2026-12-28T04:52:00Z")} />);
    fireEvent.change(await screen.findByLabelText("Code from your authenticator app"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await screen.findByRole("group", { name: "Accounts" });
    expect(calls).toEqual([
      "GET /v1/owner/totals",
      "POST /v1/owner/step-up",
      "GET /v1/owner/totals",
    ]);
    expect(screen.getByText("Code checked · ends 05:02 UTC")).toBeTruthy();
    const accounts = screen.getByRole("group", { name: "Accounts" });
    expect(within(accounts).getByText("189")).toBeTruthy();
    expect(within(accounts).getByText("+7 in 7 days")).toBeTruthy();
    expect(screen.getByText(/28 wait for the next anchor/)).toBeTruthy();
  });

  it("the range changes the figures without a new read", async () => {
    const { fetcher, calls } = api(sample(), { owner: true });
    render(<OwnerPage fetcher={fetcher} />);
    await screen.findByRole("group", { name: "Accounts" });
    const checks = () => screen.getByRole("group", { name: "Checks" });
    expect(within(checks()).getByText("390")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "90 days" }));
    expect(within(checks()).getByText("1,170")).toBeTruthy();
    expect(screen.getByRole("button", { name: "90 days" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(calls).toEqual(["GET /v1/owner/totals"]);
  });

  it("with few accounts: whole numbers, no shares, the rule in words, no errors in words", async () => {
    const t = sample(90, 1);
    t.funnel = { accounts: 3, first_check: 2, first_signed_receipt: 1, made_public: 0 };
    t.sources = [{ source: "notion", checks_7d: 4, checks_30d: 5, checks_90d: 5 }];
    render(<OwnerPage fetcher={api(t, { owner: true }).fetcher} />);
    await screen.findByRole("group", { name: "Accounts" });
    expect(screen.queryByText(/%/)).toBeNull();
    expect(screen.getByText("Shares show from 20 accounts.")).toBeTruthy();
    expect(screen.getByText("Shares show from 20 checks.")).toBeTruthy();
    expect(screen.getByText("No errors yet")).toBeTruthy();
  });

  it("from a base of 20, the funnel shows shares", async () => {
    render(<OwnerPage fetcher={api(sample(), { owner: true }).fetcher} />);
    await screen.findByRole("group", { name: "Accounts" });
    expect(screen.getByText("42%")).toBeTruthy();
    expect(screen.queryByText("Shares show from 20 accounts.")).toBeNull();
  });

  it("an answer of another shape draws no figure", async () => {
    render(<OwnerPage fetcher={api({ accounts: 3 }, { owner: true }).fetcher} />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not read the totals. Try again",
    );
  });
});

describe("the dashboard never names the owner's page", () => {
  const src = join(__dirname, "../src");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      if (p === join(src, "owner")) return [];
      return statSync(p).isDirectory() ? files(p) : [p];
    });
  it("no file outside src/owner holds its route or imports it", () => {
    const hits = files(src).filter((p) =>
      /\/v1\/owner|owner\/|owner\.html/.test(readFileSync(p, "utf8")),
    );
    expect(hits).toEqual([]);
    expect(readFileSync(join(__dirname, "../index.html"), "utf8")).not.toMatch(/owner/);
  });
});

describe("the accounts line, a running total", () => {
  it("is drawn from its first value, with both end values under it", async () => {
    render(<OwnerPage fetcher={api(sample(), { owner: true }).fetcher} />);
    await screen.findByRole("group", { name: "Accounts" });
    const fig = screen.getByRole("figure", { name: "All accounts, end of each day" });
    expect(fig.querySelector(".v3-chart-ends")?.textContent).toBe("29 Nov · 160" + "28 Dec · 189");
    // The first day sits on the bottom edge (y = height − pad), not part-way up from 0.
    expect(fig.querySelector("path")?.getAttribute("d")).toMatch(/^M0\.0 118\.0 /);
  });
  it("the funnel's base row shows its count only", async () => {
    render(<OwnerPage fetcher={api(sample(), { owner: true }).fetcher} />);
    await screen.findByRole("group", { name: "Accounts" });
    expect(screen.queryByText("100%")).toBeNull();
  });
});

describe("the end of the owner's step (C14 8138567459)", () => {
  it("after the 10 minutes the figures leave the page, and the code field is back", async () => {
    const t0 = Date.parse("2026-12-28T04:52:00Z");
    // The first read and the step's start, then every later look at the clock is 11 minutes on.
    const now = vi
      .fn()
      .mockReturnValueOnce(t0)
      .mockReturnValueOnce(t0)
      .mockReturnValue(t0 + 11 * 60 * 1000);
    const { fetcher, calls } = api(sample());
    render(<OwnerPage fetcher={fetcher} now={now} />);
    fireEvent.change(await screen.findByLabelText("Code from your authenticator app"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await waitFor(() => {
      expect(calls).toHaveLength(3);
    });
    await waitFor(() => {
      expect(screen.queryByRole("group", { name: "Accounts" })).toBeNull();
    });
    screen.getByLabelText("Code from your authenticator app");
    expect(screen.queryByText("189")).toBeNull();
  });

  it("the Check button stays pressable while a code is sent, and marks itself busy", async () => {
    let answer: (r: Response) => void = () => undefined;
    const fetcher = vi.fn((url: string) =>
      url === "/v1/owner/step-up"
        ? new Promise<Response>((r) => {
            answer = r;
          })
        : Promise.resolve(new Response("{}", { status: 404 })),
    );
    render(<OwnerPage fetcher={fetcher} />);
    fireEvent.change(await screen.findByLabelText("Code from your authenticator app"), {
      target: { value: "123456" },
    });
    const button = screen.getByRole("button", { name: "Check" });
    fireEvent.click(button);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    expect(fetcher.mock.calls.filter(([u]) => u === "/v1/owner/step-up")).toHaveLength(1);
    answer(new Response(null, { status: 404 }));
    await screen.findByRole("alert");
  });

  it("the funnel says it counts since the start, whatever the range", async () => {
    render(<OwnerPage fetcher={api(sample(), { owner: true }).fetcher} />);
    await screen.findByRole("group", { name: "Accounts" });
    expect(screen.getByText("Since the start")).toBeTruthy();
  });
});

describe("anyone but the owner (C14 8138567459)", () => {
  it("no session and another user's session draw the same screen", async () => {
    const screenFor = async (cookie: string) => {
      const fetcher = vi.fn(() =>
        Promise.resolve(new Response('{"error":"not_found"}', { status: 404 })),
      );
      document.cookie = cookie;
      const { container, unmount } = render(<OwnerPage fetcher={fetcher} />);
      await screen.findByLabelText("Code from your authenticator app");
      const html = container.innerHTML;
      unmount();
      return html;
    };
    const none = await screenFor("__Host-levyrail_csrf=; max-age=0");
    const other = await screenFor("__Host-levyrail_csrf=another-user");
    expect(other).toBe(none);
    expect(none).not.toMatch(/Accounts|Checks|\d{2,}/);
  });
});

describe("the page as built, with no fetcher given (C12 8138858970)", () => {
  it("reads the totals once, on the code step and after a wrong code", async () => {
    const real = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      calls.push(typeof input === "string" ? input : "not a string");
      return Promise.resolve(new Response('{"error":"not_found"}', { status: 404 }));
    });
    try {
      render(<OwnerPage />);
      fireEvent.change(await screen.findByLabelText("Code from your authenticator app"), {
        target: { value: "000000" },
      });
      await new Promise((r) => setTimeout(r, 100));
      fireEvent.click(screen.getByRole("button", { name: "Check" }));
      await screen.findByRole("alert");
      await new Promise((r) => setTimeout(r, 100));
      expect(calls).toEqual(["/v1/owner/totals", "/v1/owner/step-up"]);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("the code step's other answers (C2's route, #2691)", () => {
  const stepAnswering = (res: () => Response) =>
    vi.fn((url: string) =>
      Promise.resolve(
        url === "/v1/owner/step-up"
          ? res()
          : new Response('{"error":"not_found"}', { status: 404 }),
      ),
    );
  const sendCode = async () => {
    fireEvent.change(await screen.findByLabelText("Code from your authenticator app"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    return (await screen.findByRole("alert")).textContent;
  };

  it("429: too many tries, with the wait in whole minutes from Retry-After", async () => {
    render(
      <OwnerPage
        fetcher={stepAnswering(
          () => new Response("{}", { status: 429, headers: { "Retry-After": "610" } }),
        )}
      />,
    );
    expect(await sendCode()).toBe("Too many tries. Try again in 11 min.");
  });

  it("429 without Retry-After: too many tries, try again later", async () => {
    render(<OwnerPage fetcher={stepAnswering(() => new Response("{}", { status: 429 }))} />);
    expect(await sendCode()).toBe("Too many tries. Try again later.");
  });

  it("503: the code could not be checked, which is not a refusal", async () => {
    render(<OwnerPage fetcher={stepAnswering(() => new Response("{}", { status: 503 }))} />);
    expect(await sendCode()).toBe("Could not check the code. Try again in a minute.");
  });
});

describe("the end after a reload, and after sleep (C14 on part 2)", () => {
  const t0 = Date.parse("2026-12-28T04:52:00Z");

  it("a page opened with a good step ends 10 minutes from its read", async () => {
    // The page's first read, then every later look at the clock is 11 minutes on.
    const now = vi
      .fn()
      .mockReturnValueOnce(t0)
      .mockReturnValue(t0 + 11 * 60 * 1000);
    const { fetcher, calls } = api(sample(), { owner: true });
    render(<OwnerPage fetcher={fetcher} now={now} />);
    await screen.findByLabelText("Code from your authenticator app");
    expect(screen.queryByRole("group", { name: "Accounts" })).toBeNull();
    expect(calls).toEqual(["GET /v1/owner/totals"]);
  });

  it("before then, it says when the step ends", async () => {
    const { fetcher } = api(sample(), { owner: true });
    render(<OwnerPage fetcher={fetcher} now={() => t0} />);
    await screen.findByText("Code checked · ends 05:02 UTC");
  });

  it.each(["visibilitychange", "pageshow"])(
    "a page that comes back into sight after the end (%s) shows the code field",
    async (event) => {
      let clock = t0;
      const { fetcher } = api(sample(), { owner: true });
      render(<OwnerPage fetcher={fetcher} now={() => clock} />);
      await screen.findByRole("group", { name: "Accounts" });
      clock = t0 + 11 * 60 * 1000; // the laptop slept; the timer did not run
      (event === "pageshow" ? window : document).dispatchEvent(new Event(event));
      await screen.findByLabelText("Code from your authenticator app");
      expect(screen.queryByRole("group", { name: "Accounts" })).toBeNull();
    },
  );

  it("back into sight before the end, the figures stay", async () => {
    let clock = t0;
    const { fetcher } = api(sample(), { owner: true });
    render(<OwnerPage fetcher={fetcher} now={() => clock} />);
    await screen.findByRole("group", { name: "Accounts" });
    clock = t0 + 9 * 60 * 1000;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(screen.getByRole("group", { name: "Accounts" })).toBeTruthy();
  });
});

describe("a day that is not on the calendar (C7 on #2719)", () => {
  it("is refused even when it would follow the day before it", async () => {
    const { readTotals } = await import("../src/owner/totals.js");
    const d0 = sample().days[0];
    const days = ["2026-02-27", "2026-02-28", "2026-02-29"].map((day) => ({ ...d0, day }));
    expect(readTotals({ ...sample(), days: days.slice(0, 2) })).not.toBeNull();
    expect(readTotals({ ...sample(), days })).toBeNull();
  });
});
