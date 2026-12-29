// C9 8179337720 (C14 8178952785 point 5): at sign-in, a 429 on app codes says a recovery code
// still works, and holds no button, while the ticket can take a code; once the ticket's minutes
// are over, the dead-ticket line alone. Two people. Red on `ef5bd75c`.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import { appCodesWaitLine, SecondStepPrompt, TICKET_DEAD } from "../src/SecondStep.js";
import type { SecondStepSignInApi } from "../src/second-step.js";

afterEach(cleanup);

const limited = (s?: number) =>
  new ApiProblem({
    status: 429,
    code: "rate_limited",
    ...(s === undefined ? {} : { retryAfterSeconds: s }),
  });

describe("C9's line", () => {
  it.each([
    [undefined, "Too many tries with app codes. Wait a few minutes, or use a recovery code now."],
    [45, "Too many tries with app codes. Wait 1 minute, or use a recovery code now."],
    [600, "Too many tries with app codes. Wait 10 minutes, or use a recovery code now."],
  ])("%s s", (s, line) => {
    expect(appCodesWaitLine(s)).toBe(line);
  });
});

describe.each(["t-anna", "t-ben"])("ticket %s", (ticket) => {
  it("while the ticket lives: the line, and a recovery code goes at once", async () => {
    const verify = vi
      .fn<SecondStepSignInApi["verify"]>()
      .mockRejectedValueOnce(limited(600))
      .mockResolvedValue(undefined);
    const onSignedIn = vi.fn();
    render(
      <SecondStepPrompt
        api={{ verify }}
        ticket={ticket}
        onSignedIn={onSignedIn}
        onRestart={vi.fn()}
        now={() => 0}
      />,
    );
    fireEvent.change(screen.getByLabelText("Code from your authenticator app"), {
      target: { value: "111111" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe(appCodesWaitLine(600));
    fireEvent.click(screen.getByRole("button", { name: "Use a recovery code instead" }));
    fireEvent.change(screen.getByLabelText("Recovery code"), {
      target: { value: "AAAA-BBBB-CCCC" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(onSignedIn).toHaveBeenCalledTimes(1);
    });
    expect(verify).toHaveBeenLastCalledWith(ticket, "AAAABBBBCCCC");
  });

  it("when the ticket's minutes are over: the dead line alone", async () => {
    let t = 0;
    const verify = vi.fn<SecondStepSignInApi["verify"]>(() => Promise.reject(limited(600)));
    render(
      <SecondStepPrompt
        api={{ verify }}
        ticket={ticket}
        onSignedIn={vi.fn()}
        onRestart={vi.fn()}
        now={() => t}
      />,
    );
    t = 5 * 60_000;
    fireEvent.change(screen.getByLabelText("Code from your authenticator app"), {
      target: { value: "111111" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(TICKET_DEAD);
    });
    expect(document.body.textContent).not.toContain("recovery code now");
  });
});
