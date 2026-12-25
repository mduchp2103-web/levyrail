// The six-digit code of the sign-in e-mail (ADR-005b step 4; C2's OK and conditions, ops #5
// 8069500760; words C9 8069563050). The field is drawn only in a build with the flag on; it posts
// the address the person typed and the code to POST /v1/auth/sign-in-code/verify through the page's
// own client; a session goes the way the link's does; each answer has its own words, and an answer
// whose outcome is not known never says "wrong code". Two people in two workspaces.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem, RequestTimeout, type ApiClient } from "../src/api.js";
import type { SignedIn } from "../src/Callback.js";
import { CODE_WORDS, SignIn } from "../src/SignIn.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const PEOPLE = [
  { email: "anna@a.example", code: "123456", org: "00000000-0000-4000-8000-00000000000a" },
  { email: "ben@b.example", code: "654321", org: "00000000-0000-4000-8000-00000000000b" },
] as const;

const session = (p: (typeof PEOPLE)[number]): SignedIn => ({
  user: { id: `${p.org}-user`, display_name: null, email: p.email },
  org: { id: p.org, name: `Org of ${p.email}` },
  expires_at: "2026-12-25T23:00:00.000Z",
});

type Verify = (body: { email: string; code: string }) => Promise<unknown>;

/** The page's client: the link's request answers `sent`; the code's verify answers as asked. */
function client(verify: Verify) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const api: ApiClient = {
    resetScope() {},
    request: <T,>(method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      if (path === "/v1/auth/magic-link") return Promise.resolve({ status: "sent" } as T);
      if (path === "/v1/auth/sign-in-code/verify")
        return verify(body as { email: string; code: string }) as Promise<T>;
      return Promise.reject(new Error(`unexpected ${path}`));
    },
  };
  return { api, calls };
}

async function sent(
  api: ApiClient,
  email: string,
  opts: { codeEnabled?: boolean; onSignedIn?: (s: SignedIn) => void } = {},
) {
  render(
    <SignIn
      api={api}
      humanCheck={() => Promise.resolve("t")}
      codeEnabled={opts.codeEnabled ?? true}
      {...(opts.onSignedIn === undefined
        ? { onSignedIn: () => undefined }
        : { onSignedIn: opts.onSignedIn })}
    />,
  );
  fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: email } });
  fireEvent.click(screen.getByRole("button", { name: "Send sign-in link" }));
  await screen.findByText(/Check your e-mail/);
}

const field = () => screen.queryByLabelText("Or type the six-digit code from the e-mail");

function typeCode(code: string) {
  const f = field();
  if (f === null) throw new Error("no code field");
  fireEvent.change(f, { target: { value: code } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("the sign-in code field", () => {
  it("is not drawn with the build flag off, and the sent state is as before", async () => {
    const { api } = client(() => Promise.reject(new Error("never")));
    await sent(api, PEOPLE[0].email, { codeEnabled: false });
    expect(field()).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });

  it("is drawn with the flag on, after the link was asked for, as a one-time-code field", async () => {
    const { api } = client(() => Promise.reject(new Error("never")));
    await sent(api, PEOPLE[0].email);
    const f = field();
    expect(f?.getAttribute("autocomplete")).toBe("one-time-code");
    expect(f?.getAttribute("inputmode")).toBe("numeric");
  });

  it.each(PEOPLE)(
    "$email: the code goes with this person's own address, and the session goes on",
    async (p) => {
      const signedIn = vi.fn<(s: SignedIn) => void>();
      const { api, calls } = client(({ email, code }) => {
        const who = PEOPLE.find((x) => x.email === email && x.code === code);
        return who === undefined
          ? Promise.reject(new ApiProblem({ status: 400, code: "invalid_code" }))
          : Promise.resolve(session(who));
      });
      await sent(api, p.email, { onSignedIn: signedIn });
      typeCode(`${p.code.slice(0, 3)} ${p.code.slice(3)}`); // pasted with a space
      await waitFor(() => {
        expect(signedIn).toHaveBeenCalledTimes(1);
      });
      expect(signedIn.mock.calls[0]?.[0].org.id).toBe(p.org);
      const verify = calls.filter((c) => c.path === "/v1/auth/sign-in-code/verify");
      expect(verify).toEqual([
        {
          method: "POST",
          path: "/v1/auth/sign-in-code/verify",
          body: { email: p.email, code: p.code },
        },
      ]);
      expect(localStorage.length).toBe(0);
      expect(window.location.href).not.toContain(p.code);
    },
  );

  it("the other person's code with this address is refused, and nothing signs in", async () => {
    const signedIn = vi.fn<(s: SignedIn) => void>();
    const { api } = client(({ email, code }) =>
      PEOPLE.some((x) => x.email === email && x.code === code)
        ? Promise.resolve(session(PEOPLE[0]))
        : Promise.reject(new ApiProblem({ status: 400, code: "invalid_code" })),
    );
    await sent(api, PEOPLE[0].email, { onSignedIn: signedIn });
    typeCode(PEOPLE[1].code);
    expect((await screen.findByRole("alert")).textContent).toBe(CODE_WORDS.invalid);
    expect(signedIn).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(document.activeElement).toBe(field());
    });
  });

  it('a code pasted as "12 34 56" fits the field and is sent as six digits (C7 N2)', async () => {
    const { api, calls } = client(() =>
      Promise.reject(new ApiProblem({ status: 400, code: "invalid_code" })),
    );
    await sent(api, PEOPLE[0].email);
    expect(Number(field()?.getAttribute("maxlength"))).toBeGreaterThanOrEqual("12 34 56".length);
    typeCode("12 34 56");
    await screen.findByRole("alert");
    expect(calls.find((c) => c.path === "/v1/auth/sign-in-code/verify")?.body).toEqual({
      email: PEOPLE[0].email,
      code: "123456",
    });
  });

  it("six digits are asked for before anything is sent", async () => {
    const { api, calls } = client(() => Promise.reject(new Error("never")));
    await sent(api, PEOPLE[0].email);
    typeCode("12a45");
    expect((await screen.findByRole("alert")).textContent).toBe(CODE_WORDS.malformed);
    expect(calls.some((c) => c.path === "/v1/auth/sign-in-code/verify")).toBe(false);
  });

  it.each([
    [
      "400 validation_failed",
      new ApiProblem({ status: 400, code: "validation_failed" }),
      CODE_WORDS.malformed,
    ],
    [
      "403 account_locked",
      new ApiProblem({ status: 403, code: "account_locked" }),
      CODE_WORDS.locked,
    ],
    ["429", new ApiProblem({ status: 429, code: "rate_limited" }), CODE_WORDS.limited],
    ["503", new ApiProblem({ status: 503, code: "service_unavailable" }), CODE_WORDS.unknown],
    ["no network", new TypeError("Failed to fetch"), CODE_WORDS.unknown],
    ["no answer in time", new RequestTimeout(), CODE_WORDS.unknown],
  ])("%s has its own words, and the field stays", async (_name, err, words) => {
    const { api } = client(() => Promise.reject(err));
    await sent(api, PEOPLE[1].email);
    typeCode(PEOPLE[1].code);
    expect((await screen.findByRole("alert")).textContent).toBe(words);
    expect(field()).not.toBeNull();
  });

  it("an answer whose outcome is not known never says the code is wrong", () => {
    expect(CODE_WORDS.unknown).not.toMatch(/did not work|wrong|invalid/i);
  });

  it("a 404 (flag on, server switch off) says to use the link and takes the field away", async () => {
    const { api } = client(() =>
      Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
    );
    await sent(api, PEOPLE[0].email);
    typeCode(PEOPLE[0].code);
    const note = await screen.findByText(CODE_WORDS.off);
    expect(field()).toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(note);
    });
    expect(document.body.textContent).not.toMatch(/did not work/);
  });
});
