// Third round of reads on the two-step screens (C14 8178952785, C9 8178886046, C12 8178954219),
// each case red on `28f55dac`: a session too old to change the step, the enrolment never losing
// its codes to a new api object, a new phone without a code after a recovery sign-in, a lost
// answer at sign-in, late answers on the card, a new ticket on the same mount, and C9's words.
// Two people throughout.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import {
  SETUP_FAILED,
  SIGN_IN_AGAIN,
  SIGN_IN_LOST,
  SecondStepCard,
  SecondStepEnrol,
  SecondStepPrompt,
  TICKET_DEAD,
  waitLine,
} from "../src/SecondStep.js";
import type { SecondStepApi, SecondStepEnrolApi, SecondStepSignInApi } from "../src/second-step.js";

afterEach(cleanup);

const PEOPLE = [
  {
    name: "Anna",
    ticket: "t-anna",
    secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
    url: "otpauth://totp/Levyrail:anna%40north.example?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
    codes: ["AAAA-BBBB-CCCC"],
  },
  {
    name: "Ben",
    ticket: "t-ben",
    secret: "KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU",
    url: "otpauth://totp/Levyrail:ben%40south.example?secret=KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU",
    codes: ["KKKK-MMMM-NNNN"],
  },
] as const;

function cardApi(p: (typeof PEOPLE)[number], over: Partial<SecondStepApi> = {}): SecondStepApi {
  return {
    status: () => Promise.resolve({ enabled: true, recovery_codes_left: 2 }),
    setup: () => Promise.resolve({ secret: p.secret, otpauth_url: p.url }),
    confirm: () => Promise.resolve({ recovery_codes: p.codes }),
    disable: () => Promise.resolve(),
    newRecoveryCodes: () => Promise.resolve({ recovery_codes: p.codes }),
    ...over,
  };
}

const QR = { name: "QR code to add Levyrail to your authenticator app" };

describe("C9's words", () => {
  it.each([
    [undefined, "Too many tries. Wait a few minutes, then try again."],
    [30, "Too many tries. Wait 1 minute, then try again."],
    [60, "Too many tries. Wait 1 minute, then try again."],
    [61, "Too many tries. Wait 2 minutes, then try again."],
  ])("a wait of %s s", (s, line) => {
    expect(waitLine(s)).toBe(line);
  });

  it("the dead ticket and the failed setup", () => {
    expect(TICKET_DEAD).toBe("This sign-in has expired. Sign in again.");
    expect(SETUP_FAILED).toBe("Could not start the setup. Nothing was changed. Try again.");
  });
});

describe.each(PEOPLE)("$name", (p) => {
  it("a session too old to turn the step on says to sign in again", async () => {
    render(
      <SecondStepCard
        api={cardApi(p, {
          status: () => Promise.resolve({ enabled: false, recovery_codes_left: 0 }),
          setup: () => Promise.reject(new ApiProblem({ status: 403, code: "sign_in_again" })),
        })}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    expect((await screen.findByRole("alert")).textContent).toBe(SIGN_IN_AGAIN);
  });

  it("the card names every first step and the six digits", async () => {
    render(
      <SecondStepCard
        api={cardApi(p, {
          status: () => Promise.resolve({ enabled: false, recovery_codes_left: 0 }),
        })}
      />,
    );
    expect(
      await screen.findByText(
        "After you sign in, with an email link or code, Google or GitHub, Levyrail also asks for a six-digit code from an authenticator app on your phone.",
      ),
    ).toBeTruthy();
  });

  it("after a recovery sign-in, a new phone needs no code for its 15 minutes", async () => {
    const setup = vi.fn(() => Promise.resolve({ secret: p.secret, otpauth_url: p.url }));
    render(
      <SecondStepCard
        api={cardApi(p, { setup })}
        replaceWithoutCodeUntil={2_000}
        now={() => 1_000}
      />,
    );
    await screen.findByText("2 of 10");
    fireEvent.click(screen.getByRole("button", { name: "Move to a new phone" }));
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Set up the new phone" }));
    await screen.findByRole("img", QR);
    expect(setup).toHaveBeenCalledWith();
  });

  it("after the 15 minutes, a new phone needs a code again", async () => {
    render(<SecondStepCard api={cardApi(p)} replaceWithoutCodeUntil={2_000} now={() => 2_000} />);
    await screen.findByText("2 of 10");
    fireEvent.click(screen.getByRole("button", { name: "Move to a new phone" }));
    expect(screen.getByLabelText("Code from your current app")).toBeTruthy();
  });

  it("a late set-up answer does not replace new codes on the screen", async () => {
    let late: (v: { secret: string; otpauth_url: string }) => void = () => undefined;
    const setup = vi.fn(
      () =>
        new Promise<{ secret: string; otpauth_url: string }>((r) => {
          late = r;
        }),
    );
    render(<SecondStepCard api={cardApi(p, { setup })} />);
    await screen.findByText("2 of 10");
    fireEvent.click(screen.getByRole("button", { name: "Move to a new phone" }));
    fireEvent.change(screen.getByLabelText("Code from your current app"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "New recovery codes" }));
    fireEvent.change(screen.getByLabelText("Code to make new recovery codes"), {
      target: { value: "654321" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Make new codes" }));
    await screen.findByRole("region", { name: "Your recovery codes" });
    late({ secret: p.secret, otpauth_url: p.url });
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getByRole("region", { name: "Your recovery codes" })).toBeTruthy();
    expect(screen.queryByRole("img", QR)).toBeNull();
  });

  it("a lost answer at sign-in says to sign in again, not to retry", async () => {
    const verify = vi.fn<SecondStepSignInApi["verify"]>(() =>
      Promise.reject(new TypeError("fetch")),
    );
    render(
      <SecondStepPrompt
        api={{ verify }}
        ticket={p.ticket}
        onSignedIn={vi.fn()}
        onRestart={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Code from your authenticator app"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe(SIGN_IN_LOST);
  });

  it("a new ticket on the same mount is a new sign-in; the old one's late answer signs nobody in", async () => {
    let pass: () => void = () => undefined;
    const verify = vi.fn<SecondStepSignInApi["verify"]>().mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          pass = r;
        }),
    );
    const onSignedIn = vi.fn();
    const { rerender } = render(
      <SecondStepPrompt
        api={{ verify }}
        ticket={p.ticket}
        onSignedIn={onSignedIn}
        onRestart={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Code from your authenticator app"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    rerender(
      <SecondStepPrompt
        api={{ verify }}
        ticket={`${p.ticket}-2`}
        onSignedIn={onSignedIn}
        onRestart={vi.fn()}
      />,
    );
    pass();
    await Promise.resolve();
    await Promise.resolve();
    expect(onSignedIn).not.toHaveBeenCalled();
    // The new sign-in has a live field, not a busy one.
    expect(screen.getByRole("button", { name: "Sign in" }).getAttribute("aria-busy")).toBeNull();
  });

  it("the enrolment keeps its codes when a new api object arrives", async () => {
    const setup = vi.fn(() => Promise.resolve({ secret: p.secret, otpauth_url: p.url }));
    const api: SecondStepEnrolApi = {
      setup,
      confirm: () => Promise.resolve({ recovery_codes: p.codes }),
    };
    const { rerender } = render(
      <SecondStepEnrol api={api} ticket={p.ticket} onSignedIn={vi.fn()} onRestart={vi.fn()} />,
    );
    fireEvent.change(await screen.findByLabelText("Code from your authenticator app"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Turn on and sign in" }));
    await screen.findByRole("region", { name: "Your recovery codes" });
    rerender(
      <SecondStepEnrol
        api={{ ...api }}
        ticket={p.ticket}
        onSignedIn={vi.fn()}
        onRestart={vi.fn()}
      />,
    );
    await Promise.resolve();
    expect(setup).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("region", { name: "Your recovery codes" })).toBeTruthy();
  });

  it("a failed enrolment start that is not the ticket's says so and retries the same ticket", async () => {
    const setup = vi
      .fn<SecondStepEnrolApi["setup"]>()
      .mockRejectedValueOnce(new ApiProblem({ status: 503, code: "unavailable" }))
      .mockResolvedValue({ secret: p.secret, otpauth_url: p.url });
    render(
      <SecondStepEnrol
        api={{ setup, confirm: vi.fn() }}
        ticket={p.ticket}
        onSignedIn={vi.fn()}
        onRestart={vi.fn()}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toContain(SETUP_FAILED);
    fireEvent.click(screen.getByRole("button", { name: /try again|retry/i }));
    await screen.findByRole("img", QR);
    expect(setup).toHaveBeenLastCalledWith(p.ticket);
    await waitFor(() => {
      expect(setup).toHaveBeenCalledTimes(2);
    });
  });
});
