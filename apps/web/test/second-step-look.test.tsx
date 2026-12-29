// The look of the two-step screens (C12 8178833481 and 8178757213, C7 8178882978 point 7):
// a number pad by default, codes without numbers, copy and download, "Turn off" never primary,
// focus back in the field, the error tied to its field, the wait of a 429, and the codes dropped
// when the page is left. Two people throughout.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import {
  codesText,
  RecoveryCodesOnce,
  SecondStepCard,
  SecondStepPrompt,
} from "../src/SecondStep.js";
import type { SecondStepApi, SecondStepSignInApi } from "../src/second-step.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const PEOPLE = [
  { name: "Anna", ticket: "t-anna", codes: ["AAAA-BBBB-CCCC", "DDDD-EEEE-FFFF"] },
  { name: "Ben", ticket: "t-ben", codes: ["KKKK-MMMM-NNNN"] },
] as const;

const css = readFileSync(join(import.meta.dirname, "..", "src", "second-step.css"), "utf8");

function onApi(p: (typeof PEOPLE)[number]): SecondStepApi {
  return {
    status: () => Promise.resolve({ enabled: true, recovery_codes_left: 3 }),
    setup: () => Promise.reject(new Error("unused")),
    confirm: () => Promise.reject(new Error("unused")),
    disable: () => Promise.resolve(),
    newRecoveryCodes: () => Promise.resolve({ recovery_codes: p.codes }),
  };
}

describe.each(PEOPLE)("$name", (p) => {
  it("the sign-in field opens on a number pad and switches to a recovery code", () => {
    render(
      <SecondStepPrompt
        api={{ verify: vi.fn() }}
        ticket={p.ticket}
        onSignedIn={vi.fn()}
        onRestart={vi.fn()}
      />,
    );
    const app = screen.getByLabelText("Code from your authenticator app");
    expect(app.getAttribute("inputmode")).toBe("numeric");
    expect(app.getAttribute("maxlength")).toBe("7");
    fireEvent.click(screen.getByRole("button", { name: "Use a recovery code instead" }));
    const rc = screen.getByLabelText("Recovery code");
    expect(rc.getAttribute("inputmode")).toBe("text");
    expect(document.activeElement).toBe(rc);
  });

  it("a wrong code puts focus back in the field, tied to its error", async () => {
    const verify = vi.fn<SecondStepSignInApi["verify"]>(() =>
      Promise.reject(new ApiProblem({ status: 400, code: "invalid_second_step" })),
    );
    render(
      <SecondStepPrompt
        api={{ verify }}
        ticket={p.ticket}
        onSignedIn={vi.fn()}
        onRestart={vi.fn()}
      />,
    );
    const field = screen.getByLabelText("Code from your authenticator app");
    fireEvent.change(field, { target: { value: "111111" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    const alert = await screen.findByRole("alert");
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute("aria-describedby")).toBe(alert.id);
  });

  it("on the card, a 429 holds the button until Retry-After has passed", async () => {
    const disable = vi
      .fn<SecondStepApi["disable"]>()
      .mockRejectedValueOnce(
        new ApiProblem({ status: 429, code: "rate_limited", retryAfterSeconds: 30 }),
      )
      .mockResolvedValue(undefined);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<SecondStepCard api={{ ...onApi(p), disable }} />);
    await screen.findByText("3 of 10");
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    const field = screen.getByLabelText("Code to turn two-step sign-in off");
    fireEvent.change(field, { target: { value: "111111" } });
    const name = { name: "Turn off two-step sign-in" };
    fireEvent.click(screen.getByRole("button", name));
    await screen.findByRole("alert");
    expect(screen.getByRole<HTMLButtonElement>("button", name).disabled).toBe(true);
    fireEvent.change(field, { target: { value: "222222" } });
    fireEvent.click(screen.getByRole("button", name));
    expect(disable).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30_000);
    await waitFor(() => {
      expect(screen.getByRole<HTMLButtonElement>("button", name).disabled).toBe(false);
    });
  });

  it("the codes are a list without numbers, and can be copied or downloaded", async () => {
    const copy = vi.fn(() => Promise.resolve());
    const save = vi.fn();
    render(<RecoveryCodesOnce codes={p.codes} onKept={vi.fn()} copy={copy} save={save} />);
    expect(screen.getByRole("list").tagName).toBe("UL");
    expect(css).toMatch(/\.second-step-code-list \{[^}]*list-style: none;/);
    expect(css).toMatch(/\.second-step-code-list \{[^}]*margin: 0 0 var\(--lr-space-4\);/);
    fireEvent.click(screen.getByRole("button", { name: "Copy all" }));
    expect(copy).toHaveBeenCalledWith(codesText(p.codes));
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "Copied.");
    fireEvent.click(screen.getByRole("button", { name: "Download as text" }));
    expect(save).toHaveBeenCalledWith(codesText(p.codes));
    for (const c of p.codes) expect(codesText(p.codes)).toContain(c);
  });

  it("the 'on' card: a status, three plain buttons, and Turn off is never primary", async () => {
    render(<SecondStepCard api={onApi(p)} />);
    await screen.findByText("3 of 10");
    for (const name of ["Move to a new phone", "New recovery codes", "Turn off"]) {
      const b = screen.getByRole("button", { name });
      expect(b.className).not.toContain("lr-btn--primary");
      expect(b.getAttribute("aria-expanded")).toBe("false");
    }
    // No code field until an action is opened.
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(screen.getByLabelText("Code to turn two-step sign-in off")).toBeTruthy();
  });

  it("leaving the page drops the codes from memory", async () => {
    render(<SecondStepCard api={onApi(p)} />);
    await screen.findByText("3 of 10");
    fireEvent.click(screen.getByRole("button", { name: "New recovery codes" }));
    fireEvent.change(screen.getByLabelText("Code to make new recovery codes"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Make new codes" }));
    await screen.findByRole("region", { name: "Your recovery codes" });
    window.dispatchEvent(new Event("pagehide"));
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "Your recovery codes" })).toBeNull();
    });
    expect(document.body.textContent).not.toContain(p.codes[0].slice(0, 4) + " ");
  });
});
