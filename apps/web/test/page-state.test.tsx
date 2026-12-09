import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi, type FakeAccountApi } from "../src/fake-account.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const busy = () => new ApiProblem({ status: 503, code: "time_budget" });

/** An account API whose `name` read fails once with a 503, then answers. */
function failingOnce(name: "listApiKeys" | "getUsage", org = ORG_A): FakeAccountApi {
  const fake = createFakeAccountApi(twoAccounts());
  fake.signInAs(org);
  let failed = false;
  const once =
    <T,>(real: () => Promise<T>) =>
    (): Promise<T> => {
      if (failed) return real();
      failed = true;
      return Promise.reject(busy());
    };
  return name === "listApiKeys"
    ? { ...fake, listApiKeys: (...a) => once(() => fake.listApiKeys(...a))() }
    : { ...fake, getUsage: () => once(() => fake.getUsage())() };
}

// A read changes nothing, so a page whose read failed (a 503 from the time budget included) offers
// to read again, and says what is not known in the meantime (UX pass, 9/12).
describe("a failed read offers to read again", () => {
  it("API keys", async () => {
    render(<ApiKeys api={failingOnce("listApiKeys", ORG_B)} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Could not load the keys. Try again");
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await screen.findByText("lr_test_bbbbbbbb…");
    expect(screen.queryByText("Could not load the keys.")).toBeNull();
  });

  it("usage", async () => {
    render(<UsageAndSwitch api={failingOnce("getUsage")} />);
    const usage = within(screen.getByRole("region", { name: "Usage" }));
    const alert = await usage.findByRole("alert");
    expect(alert.textContent).toBe("Could not load the usage. Try again");
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await usage.findByText(/^3 of 100 actions used/);
    expect(usage.queryByRole("alert")).toBeNull();
  });

  it("the keys of the kill switch", async () => {
    render(<UsageAndSwitch api={failingOnce("listApiKeys", ORG_B)} />);
    const alert = await screen.findByText(/^Could not list the keys/);
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await screen.findByRole("combobox");
    expect(screen.queryByText(/^Could not list the keys/)).toBeNull();
  });
});

const SRC = join(import.meta.dirname, "..", "src");
const screens = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((f) => f.endsWith(".tsx") && f !== "PageState.tsx")
  .map((f) => [f, readFileSync(join(SRC, f), "utf8")] as const);

describe("every page shows loading and a failed read the same way", () => {
  it("the scan sees other elements and attributes", () => {
    const hit = (t: string) =>
      /<\w+\b[^>]*\brole="status"[^>]*>\s*(?:Loading|Reading)\b/.test(t) ||
      /<\w+\b[^>]*\brole="alert"[^>]*>\s*Could not (?:load|read|list|fetch|get)\b/.test(t);
    expect(hit('<div role="status" id="x">\n  Loading the keys…')).toBe(true);
    expect(hit('<p className="a" role="alert">Could not fetch the keys.')).toBe(true);
    expect(hit('<p role="alert">Could not save the keys.')).toBe(false);
  });

  it("no page writes its own loading line or failed-read alert", () => {
    const own = screens.flatMap(([f, s]) =>
      [
        // Any element, any other attributes, text on the next line: <div role="status" id=…>Loading
        ...s.matchAll(/<\w+\b[^>]*\brole="status"[^>]*>\s*(?:Loading|Reading)\b/g),
        ...s.matchAll(
          /<\w+\b[^>]*\brole="alert"[^>]*>\s*Could not (?:load|read|list|fetch|get)\b/g,
        ),
      ].map((m) => `${f}: ${m[0]}`),
    );
    expect(own).toEqual([]);
  });
});
