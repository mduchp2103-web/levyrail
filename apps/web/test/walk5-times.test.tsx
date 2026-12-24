// Times as people read them (walk 5 #3, C7 S1 on #2074): the Budget period and the Telegram code
// expiry show "1 Dec 2026, 00:00 UTC" and never the raw ISO string; `utcText` returns a value that
// is no RFC 3339 instant as given, never as a confident wrong date.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Budget } from "../src/Budget.js";
import type { BudgetStatus } from "../src/budget.js";
import { ChatAccounts } from "../src/ChatAccounts.js";
import type { ChatApi } from "../src/notifications.js";
import { utcText } from "../src/ui/Time.js";

afterEach(cleanup);

const budget = (id: string, currency: string, start: string, end: string): BudgetStatus => ({
  budget_id: id,
  currency,
  period: { start, end },
  limit_micros: "50000000",
  spent_micros: "1234567",
  held_micros: "250000",
  available_micros: "48515433",
  blocked: false,
  blocked_reason: null,
});

describe("utcText", () => {
  it("writes an RFC 3339 instant as UTC text", () => {
    expect(utcText("2026-12-01T00:00:00Z")).toBe("1 Dec 2026, 00:00 UTC");
    expect(utcText("2026-12-24T07:12:00.000Z")).toBe("24 Dec 2026, 07:12 UTC");
  });

  it("returns a value that is no RFC 3339 instant exactly as given", () => {
    for (const odd of ["2026-12-01", "soon", "", "2026-13-45T99:00:00Z"]) {
      expect(utcText(odd)).toBe(odd);
    }
  });
});

describe("the Budget period", () => {
  it("is read as UTC text for each organization, never as the raw string", async () => {
    const a = budget(
      "00000000-0000-4000-8000-0000000000a1",
      "USD",
      "2026-12-01T00:00:00Z",
      "2027-01-01T00:00:00Z",
    );
    const b = budget(
      "00000000-0000-4000-8000-0000000000b1",
      "EUR",
      "2026-11-01T00:00:00.000Z",
      "2026-12-01T00:00:00.000Z",
    );
    render(<Budget api={{ getBudget: () => Promise.resolve(a) }} />);
    await screen.findByText(
      /Period 1 Dec 2026, 00:00 UTC to 1 Jan 2027, 00:00 UTC, currency USD\./,
    );
    expect(document.body.textContent).not.toContain("2026-12-01T");
    cleanup();
    render(<Budget api={{ getBudget: () => Promise.resolve(b) }} />);
    await screen.findByText(
      /Period 1 Nov 2026, 00:00 UTC to 1 Dec 2026, 00:00 UTC, currency EUR\./,
    );
    expect(document.body.textContent).not.toContain("2026-11-01T");
  });
});

describe("the Telegram code expiry", () => {
  it("is read as UTC text for each person, never as the raw string", async () => {
    for (const [expires, text] of [
      ["2026-12-24T07:12:00.000Z", "24 Dec 2026, 07:12 UTC"],
      ["2026-12-08T10:10:00Z", "8 Dec 2026, 10:10 UTC"],
    ] as const) {
      const api = {
        createChatLink: () => Promise.resolve({ code: "7K3M9QX2RB", expires_at: expires }),
        listChatIdentities: () => Promise.resolve({ identities: [] }),
      } as unknown as ChatApi;
      render(<ChatAccounts api={api} />);
      fireEvent.click(await screen.findByRole("button", { name: "Link a Telegram account" }));
      await screen.findByTestId("chat-code");
      expect(document.body.textContent).toContain(`(until ${text})`);
      expect(document.body.textContent).not.toContain(expires);
      cleanup();
    }
  });
});
