// The code field reads as a code, not as a text box (C12 on #2408): the input carries
// `sign-in-code`, and the rule gives it mono, tabular digits, spacing and a width for six digits
// or a pasted "123 456". jsdom does no layout, so the rule is read from styles.css.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ApiClient } from "../src/api.js";
import { SignIn } from "../src/SignIn.js";

afterEach(cleanup);

const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8").replace(
  /\/\*[^]*?\*\//g,
  "",
);
const rule = (selector: string) =>
  css
    .split("}")
    .find((b) => (b.split("{")[0] ?? "").trim() === selector)
    ?.split("{")[1] ?? "";

it("the code input carries the class, and the rule sizes it for six digits in mono", async () => {
  const api: ApiClient = {
    resetScope() {},
    request: <T,>() => Promise.resolve({ status: "sent" } as T),
  };
  render(
    <SignIn
      api={api}
      humanCheck={() => Promise.resolve("t")}
      codeEnabled
      onSignedIn={() => undefined}
    />,
  );
  fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "anna@a.example" } });
  fireEvent.click(screen.getByRole("button", { name: "Send sign-in link" }));
  const field = await screen.findByLabelText("Or type the six-digit code from the e-mail");
  expect(field.classList.contains("sign-in-code")).toBe(true);
  const r = rule(".sign-in-code");
  expect(r).toMatch(/font-family:\s*var\(--lr-font-mono\)/);
  expect(r).toMatch(/font-variant-numeric:\s*tabular-nums/);
  expect(r).toMatch(/letter-spacing:\s*0\.1em/);
  expect(r).toMatch(/inline-size:\s*calc\(10ch \+ 2 \* var\(--lr-space-3\)\)/);
});
