import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem, RequestTimeout } from "../src/api.js";
import { SecondStepCard, SecondStepEnrol, SecondStepPrompt } from "../src/SecondStep.js";
import { inFours, type SecondStepApi } from "../src/second-step.js";
afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const S1 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  S2 = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const mk = (s: string) => ({ secret: s, otpauth_url: `otpauth://totp/L:a?secret=${s}` });
const CODES = ["AAAA-BBBB-CCCC"];
const base = (o: Partial<SecondStepApi> = {}): SecondStepApi => ({
  status: () => Promise.resolve({ enabled: false, recovery_codes_left: 0 }),
  setup: () => Promise.resolve(mk(S1)),
  confirm: () => Promise.resolve({ recovery_codes: CODES }),
  disable: () => Promise.resolve(),
  newRecoveryCodes: () => Promise.resolve({ recovery_codes: CODES }),
  ...o,
});
const problem = (status: number, code: string, ra?: number) =>
  new ApiProblem({ status, code, ...(ra ? { retryAfterSeconds: ra } : {}) });
const submit = (label: string, v: string, btn: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value: v } });
  fireEvent.click(screen.getByRole("button", { name: btn }));
};
const P = "Code from your app, or a recovery code";
const A = "Code from your authenticator app";

describe("probe", () => {
  it.each([
    [400, "invalid_second_step"],
    [429, "rate_limited"],
  ])("real ApiProblem %s %s words", async (st, c) => {
    render(
      <SecondStepPrompt
        api={{ verify: () => Promise.reject(problem(st as number, c as string, 600)) }}
        ticket="t"
        onSignedIn={() => {}}
      />,
    );
    submit(P, "123456", "Sign in");
    console.log(c, "=>", (await screen.findByRole("alert")).textContent);
  });
  it("429 field stays enabled, second press sends", async () => {
    const verify = vi.fn(() =>
      Promise.reject(Object.assign(new Error(), { code: "rate_limited", retryAfterSeconds: 600 })),
    );
    render(<SecondStepPrompt api={{ verify }} ticket="t" onSignedIn={() => {}} />);
    submit(P, "123456", "Sign in");
    await screen.findByRole("alert");
    console.log(
      "429 input disabled:",
      (screen.getByLabelText(P) as HTMLInputElement).disabled,
      screen.getByRole("alert").textContent,
    );
    submit(P, "123456", "Sign in");
    await waitFor(() => expect(verify).toHaveBeenCalledTimes(2));
  });
  it("lost confirm answer claims nothing changed", async () => {
    render(<SecondStepCard api={base({ confirm: () => Promise.reject(new RequestTimeout()) })} />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    await screen.findByLabelText(A);
    submit(A, "123456", "Turn on");
    console.log("timeout =>", (await screen.findByRole("alert")).textContent);
  });
  it("enrol setup 503 shows dead ticket", async () => {
    render(
      <SecondStepEnrol
        api={{ setup: () => Promise.reject(problem(503, "unavailable")), confirm: vi.fn() }}
        ticket="t"
        onSignedIn={() => {}}
      />,
    );
    console.log(
      "enrol 503 =>",
      (await screen.findByRole("alert")).textContent,
      "| buttons",
      screen.queryAllByRole("button").length,
    );
  });
  it("card setup 429 words", async () => {
    render(
      <SecondStepCard api={base({ setup: () => Promise.reject(problem(429, "rate_limited")) })} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    console.log("setup 429 =>", (await screen.findByRole("alert")).textContent);
  });
  it("double press of Turn on: two setups, stale secret may win", async () => {
    const res: ((v: ReturnType<typeof mk>) => void)[] = [];
    const setup = vi.fn(() => new Promise<ReturnType<typeof mk>>((r) => res.push(r)));
    render(<SecondStepCard api={base({ setup })} />);
    const b = await screen.findByRole("button", { name: "Turn on" });
    fireEvent.click(b);
    fireEvent.click(b);
    console.log("setup calls:", setup.mock.calls.length);
    await act(async () => {
      res[1]!(mk(S2));
    });
    await act(async () => {
      res[0]!(mk(S1));
    });
    console.log("server pending = S2; page shows S1:", !!screen.queryByText(inFours(S1)));
  });
  it("StrictMode enrol setup count", async () => {
    const setup = vi.fn(() => Promise.resolve(mk(S1)));
    render(
      <StrictMode>
        <SecondStepEnrol api={{ setup, confirm: vi.fn() }} ticket="t" onSignedIn={() => {}} />
      </StrictMode>,
    );
    await screen.findByLabelText(A);
    console.log("strict setup calls:", setup.mock.calls.length);
  });
  it("new api object wipes enrol recovery codes", async () => {
    let dead = false;
    const make = () => ({
      setup: () =>
        dead ? Promise.reject(problem(400, "invalid_second_step")) : Promise.resolve(mk(S1)),
      confirm: () => {
        dead = true;
        return Promise.resolve({ recovery_codes: CODES });
      },
    });
    const r = render(<SecondStepEnrol api={make()} ticket="t" onSignedIn={() => {}} />);
    await screen.findByLabelText(A);
    submit(A, "123456", "Turn on and sign in");
    await screen.findByRole("region", { name: "Your recovery codes" });
    await act(async () => {
      r.rerender(<SecondStepEnrol api={make()} ticket="t" onSignedIn={() => {}} />);
    });
    console.log("after rerender:", r.container.textContent);
  });
  it("enabled card has no way to replace the app", async () => {
    render(
      <SecondStepCard
        api={base({ status: () => Promise.resolve({ enabled: true, recovery_codes_left: 9 }) })}
      />,
    );
    await screen.findByText(/^On\./);
    console.log(
      "buttons:",
      screen.getAllByRole("button").map((b) => b.textContent),
    );
  });
  it("focus after success and death", async () => {
    render(<SecondStepCard api={base()} />);
    const t = await screen.findByRole("button", { name: "Turn on" });
    t.focus();
    fireEvent.click(t);
    await screen.findByLabelText(A);
    console.log("focus after Turn on is body:", document.activeElement === document.body);
    screen.getByLabelText(A).focus();
    submit(A, "123456", "Turn on");
    await screen.findByRole("region", { name: "Your recovery codes" });
    console.log("focus on codes is body:", document.activeElement === document.body);
  });
  it("error is not tied to the field", async () => {
    render(<SecondStepPrompt api={{ verify: vi.fn() }} ticket="t" onSignedIn={() => {}} />);
    submit(P, "1", "Sign in");
    await screen.findByRole("alert");
    console.log(
      "describedby:",
      screen.getByLabelText(P).getAttribute("aria-describedby"),
      "active is field:",
      document.activeElement === screen.getByLabelText(P),
    );
  });
  it("paste with a space into the 6-digit field", async () => {
    render(<SecondStepCard api={base()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    console.log("maxLength:", ((await screen.findByLabelText(A)) as HTMLInputElement).maxLength);
  });
  it("no ticket/secret in storage, url, cookie, DOM", async () => {
    const r = render(
      <SecondStepEnrol
        api={{
          setup: () => Promise.resolve(mk(S1)),
          confirm: () => Promise.resolve({ recovery_codes: CODES }),
        }}
        ticket="TICKETXYZ"
        onSignedIn={() => {}}
      />,
    );
    await screen.findByLabelText(A);
    console.log(
      "leaks:",
      [
        JSON.stringify(localStorage),
        JSON.stringify(sessionStorage),
        document.cookie,
        location.href,
        r.container.innerHTML,
      ].map((s) => s.includes("TICKETXYZ") || s.includes("otpauth") || s.includes(S1)),
    );
  });
  it("sync double submit of verify", async () => {
    const verify = vi.fn(() => new Promise<void>(() => {}));
    const r = render(<SecondStepPrompt api={{ verify }} ticket="t" onSignedIn={() => {}} />);
    submit(P, "123456", "Sign in");
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    fireEvent.submit(r.container.querySelector("form")!);
    console.log("verify calls:", verify.mock.calls.length);
  });
});
