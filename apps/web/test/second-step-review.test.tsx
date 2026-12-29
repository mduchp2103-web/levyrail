// The reads of the two-step screens (ops #6: C14 8178745740, C6 8178774819), each case red on
// `7332049c` and green after: the client's real ApiProblem, the 429 wait, "nothing was changed"
// only for a definite refusal, a way back from a dead ticket, the codes guarded until kept, one
// set-up per press, a late answer that signs nobody in, a new phone, and a pasted "123 456".
// Two people throughout.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import { SecondStepCard, SecondStepPrompt, TICKET_DEAD } from "../src/SecondStep.js";
import type { SecondStepApi, SecondStepSignInApi } from "../src/second-step.js";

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
    status: () => Promise.resolve({ enabled: true, recovery_codes_left: 7 }),
    setup: () => Promise.resolve({ secret: p.secret, otpauth_url: p.url }),
    confirm: () => Promise.resolve({ recovery_codes: p.codes }),
    disable: () => Promise.resolve(),
    newRecoveryCodes: () => Promise.resolve({ recovery_codes: p.codes }),
    ...over,
  };
}

/** Opens one action of the "on" card by its button. */
const open = (name: string) => {
  fireEvent.click(screen.getByRole("button", { name }));
};

const press = (label: string, value: string, button: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: button }));
};

describe.each(PEOPLE)("$name, the settings card", (p) => {
  it("a lost answer to new codes says the old ones may be void, never 'nothing changed'", async () => {
    render(
      <SecondStepCard
        api={cardApi(p, { newRecoveryCodes: () => Promise.reject(new TypeError("fetch")) })}
      />,
    );
    await screen.findByText("7 of 10");
    open("New recovery codes");
    press("Code to make new recovery codes", "123456", "Make new codes");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Your old codes may no longer work");
    expect(alert.textContent).not.toContain("Nothing was changed");
  });

  it("a definite refusal says nothing was changed", async () => {
    render(
      <SecondStepCard
        api={cardApi(p, {
          newRecoveryCodes: () => Promise.reject(new ApiProblem({ status: 409, code: "conflict" })),
        })}
      />,
    );
    await screen.findByText("7 of 10");
    open("New recovery codes");
    press("Code to make new recovery codes", "123456", "Make new codes");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That did not work. Nothing was changed. Try again.",
    );
  });

  it("a 429 says how long to wait, from Retry-After", async () => {
    render(
      <SecondStepCard
        api={cardApi(p, {
          disable: () =>
            Promise.reject(
              new ApiProblem({ status: 429, code: "rate_limited", retryAfterSeconds: 600 }),
            ),
        })}
      />,
    );
    await screen.findByText("7 of 10");
    open("Turn off");
    press("Code to turn two-step sign-in off", "123456", "Turn off two-step sign-in");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Too many tries. Wait 10 minutes, then try again.",
    );
  });

  it("an account that requires the step says so when turning off is refused", async () => {
    render(
      <SecondStepCard
        api={cardApi(p, {
          disable: () =>
            Promise.reject(new ApiProblem({ status: 403, code: "second_step_required" })),
        })}
      />,
    );
    await screen.findByText("7 of 10");
    open("Turn off");
    press("Code to turn two-step sign-in off", "123456", "Turn off two-step sign-in");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Your account requires two-step sign-in, so it cannot be turned off.",
    );
  });

  it("'Move to a new phone' takes a current code, a recovery code too, and shows the new QR", async () => {
    // Without a code first; the API says a code is needed, so the field opens.
    const setup = vi
      .fn<SecondStepApi["setup"]>()
      .mockRejectedValueOnce(new ApiProblem({ status: 403, code: "second_step_code_required" }))
      .mockResolvedValue({ secret: p.secret, otpauth_url: p.url });
    render(<SecondStepCard api={cardApi(p, { setup })} />);
    await screen.findByText("7 of 10");
    open("Move to a new phone");
    fireEvent.click(await screen.findByRole("button", { name: "Use a recovery code instead" }));
    press("Recovery code", p.codes[0], "Continue");
    await screen.findByRole("img", { name: "QR code to add Levyrail to your authenticator app" });
    expect(setup).toHaveBeenCalledWith(p.codes[0].replace(/-/g, ""));
  });

  it("a double press on Turn on starts one set-up", async () => {
    const setup = vi.fn(() => new Promise<never>(() => undefined));
    render(
      <SecondStepCard
        api={cardApi(p, {
          status: () => Promise.resolve({ enabled: false, recovery_codes_left: 0 }),
          setup,
        })}
      />,
    );
    const on = await screen.findByRole("button", { name: "Turn on" });
    fireEvent.click(on);
    fireEvent.click(on);
    expect(setup).toHaveBeenCalledTimes(1);
  });

  it("the codes stay until kept: leaving asks first, and a late status read does not hide them", async () => {
    let answer: (s: { enabled: boolean; recovery_codes_left: number }) => void = () => undefined;
    let reads = 0;
    const api = cardApi(p, {
      status: () => {
        reads += 1;
        return reads === 1
          ? Promise.resolve({ enabled: false, recovery_codes_left: 0 })
          : new Promise((r) => {
              answer = r;
            });
      },
    });
    const { rerender } = render(<SecondStepCard api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    await screen.findByLabelText("Code from your authenticator app");
    press("Code from your authenticator app", "123456", "Turn on");
    await screen.findByRole("region", { name: "Your recovery codes" });
    // A new api object reads again; its answer must not replace the codes.
    rerender(<SecondStepCard api={{ ...api }} />);
    act(() => {
      answer({ enabled: true, recovery_codes_left: 1 });
    });
    await Promise.resolve();
    expect(screen.getByRole("region", { name: "Your recovery codes" })).toBeTruthy();
    const leave = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);
  });
});

describe.each(PEOPLE)("$name, the code step", (p) => {
  it("a dead ticket offers the way back to the first step", async () => {
    const onRestart = vi.fn();
    const verify = vi.fn<SecondStepSignInApi["verify"]>(() =>
      Promise.reject(new ApiProblem({ status: 400, code: "invalid_second_step" })),
    );
    let t = 0;
    render(
      <SecondStepPrompt
        api={{ verify }}
        ticket={p.ticket}
        onSignedIn={vi.fn()}
        onRestart={onRestart}
        now={() => t}
      />,
    );
    t = 5 * 60_000;
    press("Code from your authenticator app", "123456", "Sign in");
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(TICKET_DEAD);
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));
    expect(onRestart).toHaveBeenCalledTimes(1);
  });

  it("a pasted '123 456' reaches the API whole", async () => {
    const verify = vi.fn<SecondStepSignInApi["verify"]>(() => Promise.resolve());
    render(
      <SecondStepPrompt
        api={{ verify }}
        ticket={p.ticket}
        onSignedIn={vi.fn()}
        onRestart={vi.fn()}
      />,
    );
    press("Code from your authenticator app", "123 456", "Sign in");
    await waitFor(() => {
      expect(verify).toHaveBeenCalledWith(p.ticket, "123456");
    });
  });

  it("an answer after the person left signs nobody in", async () => {
    let pass: () => void = () => undefined;
    const verify = vi.fn<SecondStepSignInApi["verify"]>(
      () =>
        new Promise<void>((r) => {
          pass = r;
        }),
    );
    const onSignedIn = vi.fn();
    const { unmount } = render(
      <SecondStepPrompt
        api={{ verify }}
        ticket={p.ticket}
        onSignedIn={onSignedIn}
        onRestart={vi.fn()}
      />,
    );
    press("Code from your authenticator app", "123456", "Sign in");
    unmount();
    pass();
    await Promise.resolve();
    await Promise.resolve();
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it("after a code that worked, a second press sends nothing", async () => {
    const verify = vi.fn<SecondStepSignInApi["verify"]>(() => Promise.resolve());
    render(
      <SecondStepPrompt
        api={{ verify }}
        ticket={p.ticket}
        onSignedIn={vi.fn()}
        onRestart={vi.fn()}
      />,
    );
    press("Code from your authenticator app", "123456", "Sign in");
    await waitFor(() => {
      expect(verify).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await Promise.resolve();
    expect(verify).toHaveBeenCalledTimes(1);
  });
});
