// C14's third read (8179191871), points 3, 5, 6 and 8, red on `f992826f`: "Sign in again" as a
// button on the card, at sign-in and at enrolment; Back reads the card again; a 429 at the start of
// the setup gives the wait; copying without a clipboard says so; a pasted " 123 456" fits; focus
// goes to the dead-ticket line. Two people.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import {
  RecoveryCodesOnce,
  SecondStepCard,
  SecondStepEnrol,
  SecondStepPrompt,
  TICKET_DEAD,
  waitLine,
} from "../src/SecondStep.js";
import type { SecondStepApi, SecondStepSignInApi } from "../src/second-step.js";

afterEach(cleanup);

const PEOPLE = [
  { name: "Anna", ticket: "t-anna", codes: ["AAAA-BBBB-CCCC"] },
  { name: "Ben", ticket: "t-ben", codes: ["KKKK-MMMM-NNNN"] },
] as const;

function offApi(over: Partial<SecondStepApi> = {}): SecondStepApi {
  return {
    status: () => Promise.resolve({ enabled: false, recovery_codes_left: 0 }),
    setup: () => Promise.reject(new Error("unused")),
    confirm: () => Promise.reject(new Error("unused")),
    disable: () => Promise.resolve(),
    newRecoveryCodes: () => Promise.reject(new Error("unused")),
    ...over,
  };
}

describe.each(PEOPLE)("$name", (p) => {
  it("a session too old to turn it on gets a 'Sign in again' button on the card", async () => {
    const onSignInAgain = vi.fn();
    render(
      <SecondStepCard
        api={offApi({
          setup: () => Promise.reject(new ApiProblem({ status: 403, code: "sign_in_again" })),
        })}
        onSignInAgain={onSignInAgain}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    fireEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
    expect(onSignInAgain).toHaveBeenCalledTimes(1);
  });

  it("a 429 at the start of the setup gives the wait", async () => {
    render(
      <SecondStepCard
        api={offApi({
          setup: () =>
            Promise.reject(
              new ApiProblem({ status: 429, code: "rate_limited", retryAfterSeconds: 120 }),
            ),
        })}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    expect((await screen.findByRole("alert")).textContent).toBe(waitLine(120));
  });

  it("Back from the back-forward cache reads the card again", async () => {
    const status = vi.fn(() => Promise.resolve({ enabled: false, recovery_codes_left: 0 }));
    render(<SecondStepCard api={offApi({ status })} />);
    await screen.findByRole("button", { name: "Turn on" });
    const back = new Event("pageshow") as PageTransitionEvent;
    Object.defineProperty(back, "persisted", { value: true });
    window.dispatchEvent(back);
    await waitFor(() => {
      expect(status).toHaveBeenCalledTimes(2);
    });
  });

  it("a lost answer at sign-in offers 'Sign in again' as a button", async () => {
    const onRestart = vi.fn();
    const verify = vi.fn<SecondStepSignInApi["verify"]>(() =>
      Promise.reject(new TypeError("fetch")),
    );
    render(
      <SecondStepPrompt
        api={{ verify }}
        ticket={p.ticket}
        onSignedIn={vi.fn()}
        onRestart={onRestart}
      />,
    );
    fireEvent.change(screen.getByLabelText("Code from your authenticator app"), {
      target: { value: " 123 456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    fireEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
    expect(onRestart).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledWith(p.ticket, "123456");
    expect(
      screen.getByLabelText("Code from your authenticator app").getAttribute("maxlength"),
    ).toBe("8");
  });

  it("a lost answer at enrolment offers 'Sign in again' as a button", async () => {
    const onRestart = vi.fn();
    render(
      <SecondStepEnrol
        api={{
          setup: () =>
            Promise.resolve({
              secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
              otpauth_url: "otpauth://totp/Levyrail:x?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
            }),
          confirm: () => Promise.reject(new TypeError("fetch")),
        }}
        ticket={p.ticket}
        onSignedIn={vi.fn()}
        onRestart={onRestart}
      />,
    );
    fireEvent.change(await screen.findByLabelText("Code from your authenticator app"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Turn on and sign in" }));
    fireEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
    expect(onRestart).toHaveBeenCalledTimes(1);
  });

  it("focus goes to the dead-ticket line", async () => {
    let t = 0;
    const verify = vi.fn<SecondStepSignInApi["verify"]>(() =>
      Promise.reject(new ApiProblem({ status: 400, code: "invalid_second_step" })),
    );
    render(
      <SecondStepPrompt
        api={{ verify }}
        ticket={p.ticket}
        onSignedIn={vi.fn()}
        onRestart={vi.fn()}
        now={() => t}
      />,
    );
    t = 5 * 60_000;
    fireEvent.change(screen.getByLabelText("Code from your authenticator app"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(document.activeElement?.textContent).toBe(TICKET_DEAD);
    });
  });

  it("copying without a clipboard says so, and does not throw", async () => {
    const saved = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    try {
      render(<RecoveryCodesOnce codes={p.codes} onKept={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "Copy all" }));
      expect((await screen.findByRole("status")).textContent).toBe(
        "Could not copy. Download them instead.",
      );
    } finally {
      if (saved) Object.defineProperty(navigator, "clipboard", saved);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });
});
