// ADR-041 (draft #2853, Proposed), coordinator 8178195422 item 4: the screens of customers'
// two-step sign-in, against a fake of the planned routes. Two people, each with their own secret,
// codes and ticket: nothing of one shows for the other.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import { qrModules } from "../src/ReceiptQr.js";
import { SecondStepCard, SecondStepPrompt, TICKET_DEAD, WRONG_CODE } from "../src/SecondStep.js";
import {
  inFours,
  readCode,
  type SecondStepApi,
  type SecondStepSignInApi,
} from "../src/second-step.js";

afterEach(cleanup);

/** A recovery code as the page shows it: the contract's dashes become spaces. */
const shown = (c: string) => inFours(c.replace(/-/g, ""));

const PEOPLE = [
  {
    name: "Anna",
    secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
    url: "otpauth://totp/Levyrail:anna%40north.example?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Levyrail",
    codes: ["AAAA-BBBB-CCCC", "DDDD-EEEE-FFFF", "GGGG-HHHH-JJJJ"],
    ticket: "t-anna",
  },
  {
    name: "Ben",
    secret: "KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU",
    url: "otpauth://totp/Levyrail:ben%40south.example?secret=KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU&issuer=Levyrail",
    codes: ["KKKK-MMMM-NNNN", "PPPP-QQQQ-RRRR"],
    ticket: "t-ben",
  },
] as const;

function fakeApi(p: (typeof PEOPLE)[number]) {
  let enabled = false;
  let left = 0;
  const confirm = vi.fn((code: string) =>
    code === "123456"
      ? Promise.resolve().then(() => {
          enabled = true;
          left = p.codes.length;
          return { recovery_codes: p.codes };
        })
      : Promise.reject(new ApiProblem({ status: 400, code: "invalid_second_step" })),
  );
  const api: SecondStepApi = {
    status: vi.fn(() => Promise.resolve({ enabled, recovery_codes_left: left })),
    setup: vi.fn(() => Promise.resolve({ secret: p.secret, otpauth_url: p.url })),
    confirm,
    disable: vi.fn(() => {
      enabled = false;
      return Promise.resolve();
    }),
    newRecoveryCodes: vi.fn(() => Promise.resolve({ recovery_codes: p.codes })),
  };
  return { api, confirm };
}

describe("readCode", () => {
  it.each([
    ["123456", { kind: "app", code: "123456" }],
    [" 123 456 ", { kind: "app", code: "123456" }],
    ["aaaa-bbbb-cccc", { kind: "recovery", code: "AAAABBBBCCCC" }],
    ["AAAA BBBB CCCC", { kind: "recovery", code: "AAAABBBBCCCC" }],
    ["12345", null],
    ["AAAABBBBCCC1", { kind: "recovery", code: "AAAABBBBCCCI" }],
    ["ab0d-efgh-2381", { kind: "recovery", code: "ABODEFGH23BI" }],
    ["AAAABBBBCCC9", null],
    ["AAAABBBBCCCCD", null],
  ])("%j", (raw, want) => {
    expect(readCode(raw)).toEqual(want);
  });
});

describe.each(PEOPLE)("$name turns two-step sign-in on", (p) => {
  it("sees the QR drawn in the page, the key in fours, then the codes once", async () => {
    const { api, confirm } = fakeApi(p);
    const { container } = render(<SecondStepCard api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));

    const qr = await screen.findByRole("img", {
      name: "QR code to add Levyrail to your authenticator app",
    });
    // Drawn here: an inline SVG of the encoder's own modules, no <img>, no outside host.
    expect(qr.tagName.toLowerCase()).toBe("svg");
    expect(container.querySelector("img")).toBeNull();
    const dark = qrModules(p.url).dark.flat().filter(Boolean).length;
    expect(qr.querySelector("path")?.getAttribute("d")?.split("z").length).toBe(dark + 1);
    // The address holds the secret: it is in no attribute of the page.
    expect(container.innerHTML).not.toContain("otpauth://");
    expect(screen.getByText(inFours(p.secret))).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Code from your authenticator app"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    const codes = await screen.findByRole("region", { name: "Your recovery codes" });
    expect(
      within(codes)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(p.codes.map(shown));
    expect(confirm).toHaveBeenCalledWith("123456");

    fireEvent.click(screen.getByRole("button", { name: "I have kept them" }));
    await screen.findByText(`${String(p.codes.length)} of 10`);
    // Shown once: gone from the page, and the secret too.
    for (const c of p.codes) expect(container.textContent).not.toContain(shown(c));
    expect(container.textContent).not.toContain(inFours(p.secret));
  });

  it("a wrong code says so, turns nothing on, and clears the field", async () => {
    const { api } = fakeApi(p);
    render(<SecondStepCard api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    const field = await screen.findByLabelText("Code from your authenticator app");
    fireEvent.change(field, { target: { value: "000000" } });
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    expect((await screen.findByRole("alert")).textContent).toBe(WRONG_CODE);
    expect((field as HTMLInputElement).value).toBe("");
    expect(screen.queryByRole("region", { name: "Your recovery codes" })).toBeNull();
  });

  it("setup takes the app's code only, never a recovery code, and sends nothing", async () => {
    const { api, confirm } = fakeApi(p);
    render(<SecondStepCard api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    fireEvent.change(await screen.findByLabelText("Code from your authenticator app"), {
      target: { value: p.codes[0].replace(/-/g, "") },
    });
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Enter the 6 digits from your app.",
    );
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe.each(PEOPLE)("$name's code step at sign-in", (p) => {
  function prompt(verify: SecondStepSignInApi["verify"]) {
    const onSignedIn = vi.fn();
    render(
      <SecondStepPrompt
        api={{ verify }}
        ticket={p.ticket}
        onSignedIn={onSignedIn}
        onRestart={vi.fn()}
      />,
    );
    return onSignedIn;
  }
  const field = () => screen.getByLabelText("Code from your authenticator app");

  it("an app code signs in with this person's ticket", async () => {
    const verify = vi.fn(() => Promise.resolve());
    const onSignedIn = prompt(verify);
    fireEvent.change(field(), { target: { value: "654 321" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(onSignedIn).toHaveBeenCalledTimes(1);
    });
    expect(verify).toHaveBeenCalledWith(p.ticket, "654321");
  });

  it("a recovery code goes in the same field, as the API wants it", async () => {
    const verify = vi.fn(() => Promise.resolve());
    prompt(verify);
    fireEvent.click(screen.getByRole("button", { name: "Use a recovery code instead" }));
    fireEvent.change(screen.getByLabelText("Recovery code"), {
      target: { value: shown(p.codes[0]).toLowerCase() },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(verify).toHaveBeenCalledWith(p.ticket, p.codes[0].replace(/-/g, ""));
    });
  });

  const refuse = () => Promise.reject(new ApiProblem({ status: 400, code: "invalid_second_step" }));

  it("a wrong code says try again; the fifth ends the ticket and the field goes", async () => {
    const verify = vi.fn<SecondStepSignInApi["verify"]>(refuse);
    const onSignedIn = prompt(verify);
    for (let i = 1; i <= 4; i += 1) {
      fireEvent.change(field(), { target: { value: "111111" } });
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      await waitFor(() => {
        expect(verify).toHaveBeenCalledTimes(i);
      });
      expect((await screen.findByRole("alert")).textContent).toBe(WRONG_CODE);
    }
    fireEvent.change(field(), { target: { value: "111111" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(TICKET_DEAD);
    });
    expect(screen.queryByLabelText("Code from your authenticator app")).toBeNull();
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it("a refusal after the ticket's five minutes says to start again", async () => {
    let t = 1_000_000;
    const verify = vi.fn<SecondStepSignInApi["verify"]>(refuse);
    render(
      <SecondStepPrompt
        api={{ verify }}
        ticket={p.ticket}
        onSignedIn={vi.fn()}
        onRestart={vi.fn()}
        now={() => t}
      />,
    );
    t += 5 * 60_000;
    fireEvent.change(field(), { target: { value: "222222" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(TICKET_DEAD);
    });
    expect(verify).toHaveBeenCalledWith(p.ticket, "222222");
  });

  it("too many tries for now says to wait, and the ticket lives on", async () => {
    const verify = vi
      .fn<SecondStepSignInApi["verify"]>()
      .mockRejectedValue(new ApiProblem({ status: 429, code: "rate_limited" }));
    prompt(verify);
    fireEvent.change(field(), { target: { value: "333333" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Too many tries with app codes. Wait a few minutes, or use a recovery code now.",
    );
    expect(field()).toBeTruthy();
  });

  it("a code of the wrong shape is refused before any request", async () => {
    const verify = vi.fn(() => Promise.resolve());
    prompt(verify);
    fireEvent.change(field(), { target: { value: "12345" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Enter the 6 digits from your app.",
    );
    expect(verify).not.toHaveBeenCalled();
  });
});
