// The verified rate (ADR-016, api-spec §4.18): each agent's finished actions confirmed by an
// independent read, on the private dashboard only.
// - The answer is read as §4.18 gives it; a shape, a total or a rate that does not hold is
//   `invalid_response` and nothing is shown from it.
// - The rate is always words with its denominator and window, never a bare percentage, a score or
//   a rating, and the page says it is no guarantee (§2.6, rule 10).
// - Loading, failed (with "Try again"), empty, a period change, a stale answer, a session change.
// Two tenants (rule 16): org A and org B, each with its own agents.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { rateLine, VerifiedRate } from "../src/VerifiedRate.js";
import {
  createVerifiedRateApi,
  verifiedRateOn,
  type AgentRate,
  type RateWindow,
  type VerifiedRateApi,
  type VerifiedRates,
} from "../src/verified-rate.js";
import { focused, press } from "./keyboard-helpers.js";

afterEach(cleanup);

const A1 = "01900000-0000-7000-8000-0000000000a1";
const A2 = "01900000-0000-7000-8000-0000000000a2";
const B1 = "01900000-0000-7000-8000-0000000000b1";
const NOW = new Date("2026-12-16T10:00:00.000Z");
const WINDOW = { since: "2026-11-16T10:00:00Z", until: "2026-12-16T10:00:00Z" };

/** A row of §4.18 whose totals and rate hold. */
function agent(
  agent_id: string,
  agent_name: string,
  c: Partial<Record<Exclude<keyof AgentRate, "agent_id" | "agent_name">, number>> = {},
): AgentRate {
  const z = {
    denied_by_policy: 0,
    rejected: 0,
    invalidated: 0,
    lapsed: 0,
    pending: 0,
    execution_failed: 0,
    unknown: 0,
    verification_failed: 0,
    verified: 0,
    not_checked: 0,
    sandbox: 0,
    ...c,
  };
  const finished =
    z.verified + z.verification_failed + z.execution_failed + z.unknown + z.not_checked;
  const proposed =
    finished + z.denied_by_policy + z.rejected + z.invalidated + z.lapsed + z.pending;
  return {
    agent_id,
    agent_name,
    ...z,
    proposed,
    finished,
    verified_rate_bp: finished < 5 ? null : Math.floor((10000 * z.verified) / finished),
  };
}
const CONTENT_A = agent(A1, "Content agent A", {
  verified: 42,
  verification_failed: 1,
  execution_failed: 1,
  unknown: 1,
  denied_by_policy: 2,
  rejected: 1,
  lapsed: 1,
  pending: 2,
  sandbox: 7,
});
const NEW_A = agent(A2, "New agent A", { verified: 2, pending: 1 });
const SHOP_B = agent(B1, "Shop agent B", { verified: 9, not_checked: 1 });
const orgA = (): VerifiedRates => ({ window: WINDOW, agents: [CONTENT_A, NEW_A] });
const orgB = (): VerifiedRates => ({ window: WINDOW, agents: [SHOP_B] });

interface Fake extends VerifiedRateApi {
  asked: RateWindow[];
}
function fake(answer: () => Promise<VerifiedRates>): Fake {
  const api: Fake = {
    asked: [],
    verifiedRates: (w) => {
      api.asked.push(w);
      return answer();
    },
  };
  return api;
}
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const rowOf = (name: string) => {
  const tr = screen.getByText(name, { selector: "td" }).closest("tr");
  if (tr === null) throw new Error(`no row for ${name}`);
  return tr;
};
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("the verified rate screen", () => {
  it("shows each agent's rate in words, with its denominator and window", async () => {
    render(<VerifiedRate api={fake(() => Promise.resolve(orgA()))} now={() => NOW} />);
    expect(screen.getByRole("status").textContent).toContain("Loading");
    await settle();
    expect(
      within(rowOf("Content agent A")).getByText(
        "42 of 45 finished actions verified · last 30 days",
      ),
    ).toBeTruthy();
    expect(
      within(rowOf("New agent A")).getByText(
        "Not enough data · 2 finished actions in the last 30 days; the rate needs at least 5",
      ),
    ).toBeTruthy();
    // Org B's agent is not in org A's answer.
    expect(screen.queryByText("Shop agent B")).toBeNull();
  });

  it("never shows a percentage, a score or a rating, and says it is no guarantee", async () => {
    render(<VerifiedRate api={fake(() => Promise.resolve(orgA()))} now={() => NOW} />);
    await settle();
    const text = document.body.textContent;
    expect(text).not.toMatch(/%/);
    expect(text).not.toMatch(/\bscore\b|\brating\b|certified|\bsafe\b|trust/i);
    expect(
      screen.getByText("This is not a guarantee, a certification or a compliance claim."),
    ).toBeTruthy();
  });

  it("lists every class and the sandbox count in the breakdown", async () => {
    render(<VerifiedRate api={fake(() => Promise.resolve(orgA()))} now={() => NOW} />);
    await settle();
    const row = within(rowOf("Content agent A"));
    const summary = row.getByText("51 actions proposed");
    expect(summary.getAttribute("aria-label")).toBe("51 actions proposed by Content agent A");
    const dd = (label: string) => row.getByText(label, { selector: "dt" }).nextElementSibling;
    expect(dd("Verified")?.textContent).toBe("42");
    expect(dd("Verification failed")?.textContent).toBe("1");
    expect(dd("Execution failed")?.textContent).toBe("1");
    expect(dd("Outcome unknown")?.textContent).toBe("1");
    expect(dd("Not checked")?.textContent).toBe("0");
    expect(dd("Still in progress")?.textContent).toBe("2");
    expect(dd("Denied by policy")?.textContent).toBe("2");
    expect(dd("Rejected by a person")?.textContent).toBe("1");
    expect(dd("Invalidated before dispatch")?.textContent).toBe("0");
    expect(dd("Lapsed without a decision")?.textContent).toBe("1");
    expect(dd("Sandbox (not counted)")?.textContent).toBe("7");
  });

  it("asks for the last 30 days first, and the chosen period after a change", async () => {
    const api = fake(() => Promise.resolve(orgA()));
    render(<VerifiedRate api={api} now={() => NOW} />);
    await settle();
    expect(api.asked).toEqual([{ since: new Date("2026-11-16T10:00:00.000Z"), until: NOW }]);
    fireEvent.change(screen.getByRole("combobox", { name: "Period" }), {
      target: { value: "7" },
    });
    await settle();
    expect(api.asked[1]).toEqual({ since: new Date("2026-12-09T10:00:00.000Z"), until: NOW });
    expect(
      within(rowOf("Content agent A")).getByText(
        "42 of 45 finished actions verified · last 7 days",
      ),
    ).toBeTruthy();
  });

  it("drops a slower answer for an earlier period", async () => {
    const first = deferred<VerifiedRates>();
    const answers = [first.promise, Promise.resolve(orgA())];
    const api = fake(() => answers.shift() ?? Promise.reject(new Error("no more")));
    render(<VerifiedRate api={api} now={() => NOW} />);
    fireEvent.change(screen.getByRole("combobox", { name: "Period" }), {
      target: { value: "90" },
    });
    await settle();
    expect(screen.getByText("42 of 45 finished actions verified · last 90 days")).toBeTruthy();
    // The 30-day answer arrives late: it must not replace the 90-day one.
    first.resolve({ window: WINDOW, agents: [SHOP_B] });
    await settle();
    expect(screen.queryByText("Shop agent B")).toBeNull();
    expect(screen.getByText("42 of 45 finished actions verified · last 90 days")).toBeTruthy();
  });

  it("shows an empty state when the org has no agents", async () => {
    render(
      <VerifiedRate
        api={fake(() => Promise.resolve({ window: WINDOW, agents: [] }))}
        now={() => NOW}
      />,
    );
    await settle();
    expect(screen.getByText("This organization has no agents yet.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("says a failed read and reads again on Try again, with the focus kept on the page", async () => {
    let fail = true;
    const api = fake(() =>
      fail
        ? Promise.reject(new ApiProblem({ status: 503, code: "service_unavailable" }))
        : Promise.resolve(orgA()),
    );
    render(<VerifiedRate api={api} now={() => NOW} />);
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("Could not load the verified rates.");
    fail = false;
    const again = screen.getByRole("button", { name: "Try again" });
    again.focus();
    press(again);
    await settle();
    expect(rowOf("Content agent A")).toBeTruthy();
    expect(api.asked).toHaveLength(2);
    expect(focused()).toBe(screen.getByRole("heading", { name: "Verified rate" }));
  });

  it("shows nothing of org A once the session is org B's, even if A's answer comes late", async () => {
    const lateA = deferred<VerifiedRates>();
    const a = fake(() => lateA.promise);
    const { rerender } = render(<VerifiedRate api={a} now={() => NOW} />);
    const b = fake(() => Promise.resolve(orgB()));
    rerender(<VerifiedRate api={b} now={() => NOW} />);
    await settle();
    expect(rowOf("Shop agent B")).toBeTruthy();
    lateA.resolve(orgA());
    await settle();
    expect(screen.queryByText("Content agent A")).toBeNull();
    expect(rowOf("Shop agent B")).toBeTruthy();
  });
});

describe("rateLine", () => {
  it("speaks of one finished action in the singular", () => {
    expect(rateLine(agent(A1, "x", { unknown: 1 }), 30)).toBe(
      "Not enough data · 1 finished action in the last 30 days; the rate needs at least 5",
    );
  });
});

describe("reading the answer (§4.18)", () => {
  /** A client that answers `body` and records the path asked. */
  function client(body: unknown) {
    const paths: string[] = [];
    const c: ApiClient = {
      request: <T,>(_m: string, path: string) => {
        paths.push(path);
        return Promise.resolve(body as T);
      },
      resetScope: () => undefined,
    };
    return { c, paths };
  }
  const w = { since: new Date("2026-11-16T10:00:00.000Z"), until: NOW };
  const read = (body: unknown) => createVerifiedRateApi(client(body).c).verifiedRates(w);
  /** The code of the refusal, or what came instead of one. */
  const refusal = (body: unknown) =>
    read(body).then(
      () => "read",
      (e: unknown) => (e instanceof ApiProblem ? e.problem.code : e),
    );

  it("sends the window as RFC 3339 instants and no org", async () => {
    const { c, paths } = client(orgA());
    await createVerifiedRateApi(c).verifiedRates(w);
    expect(paths).toEqual([
      "/v1/agents/verified-rate?since=2026-11-16T10%3A00%3A00.000Z&until=2026-12-16T10%3A00%3A00.000Z",
    ]);
  });

  it("reads a well-formed answer, ignoring a field it does not know", async () => {
    const body = { ...orgA(), extra: 1, agents: [{ ...CONTENT_A, later_field: "x" }] };
    await expect(read(body)).resolves.toMatchObject({ agents: [{ agent_id: A1 }] });
  });

  it.each([
    ["no window", { agents: [] }],
    [
      "a window that ends before it starts",
      { window: { since: WINDOW.until, until: WINDOW.since }, agents: [] },
    ],
    [
      "a window that is not RFC 3339",
      { window: { since: "yesterday", until: WINDOW.until }, agents: [] },
    ],
    ["agents not a list", { window: WINDOW, agents: {} }],
    [
      "a count that is not an integer",
      { window: WINDOW, agents: [{ ...CONTENT_A, verified: 41.5 }] },
    ],
    ["a negative count", { window: WINDOW, agents: [{ ...CONTENT_A, sandbox: -1 }] }],
    ["a count as a string", { window: WINDOW, agents: [{ ...CONTENT_A, pending: "2" }] }],
    [
      "proposed not the total of the classes",
      { window: WINDOW, agents: [{ ...CONTENT_A, proposed: 53 }] },
    ],
    [
      "finished not the total of its classes",
      { window: WINDOW, agents: [{ ...CONTENT_A, finished: 46, verified_rate_bp: 9130 }] },
    ],
    [
      "a rate that does not match the counts",
      { window: WINDOW, agents: [{ ...CONTENT_A, verified_rate_bp: 10000 }] },
    ],
    [
      "a rate below 5 finished actions",
      { window: WINDOW, agents: [{ ...NEW_A, verified_rate_bp: 10000 }] },
    ],
    [
      "no rate at 5 finished actions or more",
      { window: WINDOW, agents: [{ ...CONTENT_A, verified_rate_bp: null }] },
    ],
    ["an agent without a name", { window: WINDOW, agents: [{ ...CONTENT_A, agent_name: null }] }],
    ["an agent twice", { window: WINDOW, agents: [CONTENT_A, CONTENT_A] }],
  ])("refuses %s", async (_why, body) => {
    expect(await refusal(body)).toBe("invalid_response");
  });

  it("is off unless the build flag is 1", () => {
    expect(verifiedRateOn()).toBe(false);
  });
});
