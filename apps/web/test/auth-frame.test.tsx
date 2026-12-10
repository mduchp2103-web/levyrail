// The signed-out pages wear the landing's frame (Điều phối 7556206049): the mark and the name,
// one card that is the page's one <main>, the way back to levyrail.com in a <footer>, and the
// provider buttons with their marks. Tenant data: N/A (nobody is signed in on these pages).
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const noHumanCheck = () => Promise.reject(new Error("not used"));

function open(answers: Record<string, () => Response>) {
  const client = createApiClient(
    (url, init) => {
      const key = `${init?.method ?? "GET"} ${url instanceof Request ? url.url : url.toString()}`;
      const answer = answers[key];
      return answer ? Promise.resolve(answer()) : Promise.reject(new TypeError("network"));
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  render(<Root client={client} humanCheck={noHumanCheck} />);
}

const signedOut = {
  "GET /v1/session": () => json(401, { code: "unauthorized" }),
  "GET /v1/auth/providers": () => json(200, { providers: ["google", "github"] }),
};

describe("the sign-in page wears the landing's frame", () => {
  it("names Levyrail with its mark, says the one line, and keeps one heading in one main", async () => {
    open(signedOut);
    await screen.findByRole("button", { name: "Continue with GitHub" });
    const main = within(screen.getByRole("main"));
    expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual([
      "Sign in to Levyrail",
    ]);
    const brand = main.getByText("Levyrail", { selector: ".auth-brand > span" });
    // The mark is decoration: the name next to it is the text.
    const mark = brand.parentElement?.querySelector("svg");
    expect(mark?.getAttribute("aria-hidden")).toBe("true");
    main.getByText("Trust your agents. Verify their work.");
    main.getByRole("textbox", { name: "E-mail" });
  });

  it("leads back to levyrail.com, the privacy notice and the terms, outside the card", async () => {
    open(signedOut);
    await screen.findByRole("button", { name: "Send sign-in link" });
    const foot = within(screen.getByRole("contentinfo"));
    expect(foot.getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["levyrail.com", "https://levyrail.com"],
      ["Privacy", "https://levyrail.com/privacy"],
      ["Terms", "https://levyrail.com/terms"],
    ]);
    expect(screen.getByRole("main").contains(screen.getByRole("contentinfo"))).toBe(false);
  });

  it("gives each provider button its mark, hidden from the name", async () => {
    open(signedOut);
    for (const name of ["Continue with Google", "Continue with GitHub"]) {
      const button = await screen.findByRole("button", { name });
      const icon = button.querySelector("svg");
      expect(icon?.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("a locked account shows the mark without saying Levyrail twice", async () => {
    open({ "GET /v1/session": () => json(403, { code: "account_locked" }) });
    await screen.findByRole("alert");
    const main = screen.getByRole("main");
    expect(main.querySelector(".auth-brand svg")).not.toBeNull();
    expect(main.querySelector(".auth-brand > span")).toBeNull();
    expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual([
      "Levyrail",
    ]);
  });
});
