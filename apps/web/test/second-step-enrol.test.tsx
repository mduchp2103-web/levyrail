// ADR-041 §2.7 (draft #2853): an account requires the step and the person has none. The setup
// ticket is the credential for `setup` and `confirm`; the session exists only after `confirm`, and
// the person keeps the recovery codes before going on. Two people, two accounts.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import { SecondStepEnrol, TICKET_DEAD } from "../src/SecondStep.js";
import { inFours, type SecondStepEnrolApi } from "../src/second-step.js";

afterEach(cleanup);

const PEOPLE = [
  {
    name: "Anna",
    ticket: "setup-anna",
    secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
    url: "otpauth://totp/Levyrail:anna%40north.example?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
    codes: ["AAAA-BBBB-CCCC", "DDDD-EEEE-FFFF"],
  },
  {
    name: "Ben",
    ticket: "setup-ben",
    secret: "KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU",
    url: "otpauth://totp/Levyrail:ben%40south.example?secret=KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU",
    codes: ["KKKK-MMMM-NNNN"],
  },
] as const;

// The API says the same `invalid_second_step` for a dead ticket as for a wrong code.
const refused = () => Promise.reject(new ApiProblem({ status: 400, code: "invalid_second_step" }));
const shown = (c: string) => inFours(c.replace(/-/g, ""));

describe.each(PEOPLE)("$name must set up the step to sign in", (p) => {
  it("scans, confirms with this ticket, keeps the codes, and only then is signed in", async () => {
    const setup = vi.fn(() => Promise.resolve({ secret: p.secret, otpauth_url: p.url }));
    const confirm = vi.fn(() => Promise.resolve({ recovery_codes: p.codes }));
    const api: SecondStepEnrolApi = { setup, confirm };
    const onSignedIn = vi.fn();
    const { container } = render(
      <SecondStepEnrol api={api} ticket={p.ticket} onSignedIn={onSignedIn} onRestart={vi.fn()} />,
    );

    await screen.findByRole("img", {
      name: "QR code to add Levyrail to your authenticator app",
    });
    expect(setup).toHaveBeenCalledWith(p.ticket);
    expect(container.innerHTML).not.toContain("otpauth://");
    expect(screen.getByText(inFours(p.secret))).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Code from your authenticator app"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Turn on and sign in" }));
    const codes = await screen.findByRole("region", { name: "Your recovery codes" });
    expect(confirm).toHaveBeenCalledWith(p.ticket, "123456");
    expect(
      within(codes)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(p.codes.map(shown));
    // Not before the codes are kept.
    expect(onSignedIn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "I have kept them" }));
    expect(onSignedIn).toHaveBeenCalledTimes(1);
  });

  it("a ticket refused at the start says to sign in again and shows no field", async () => {
    const api: SecondStepEnrolApi = { setup: vi.fn(refused), confirm: vi.fn() };
    render(
      <SecondStepEnrol api={api} ticket={p.ticket} onSignedIn={vi.fn()} onRestart={vi.fn()} />,
    );
    expect((await screen.findByRole("alert")).textContent).toBe(TICKET_DEAD);
    expect(screen.queryByLabelText("Code from your authenticator app")).toBeNull();
  });

  it("a refusal after the setup ticket's fifteen minutes ends it; nobody is signed in", async () => {
    let t = 5_000_000;
    const api: SecondStepEnrolApi = {
      setup: vi.fn(() => Promise.resolve({ secret: p.secret, otpauth_url: p.url })),
      confirm: vi.fn(refused),
    };
    const onSignedIn = vi.fn();
    render(
      <SecondStepEnrol
        api={api}
        ticket={p.ticket}
        onSignedIn={onSignedIn}
        onRestart={vi.fn()}
        now={() => t}
      />,
    );
    const code = await screen.findByLabelText("Code from your authenticator app");
    t += 15 * 60_000;
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Turn on and sign in" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(TICKET_DEAD);
    });
    expect(onSignedIn).not.toHaveBeenCalled();
  });
});
