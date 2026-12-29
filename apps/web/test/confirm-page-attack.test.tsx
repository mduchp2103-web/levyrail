import { inspect } from "node:util";
import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../src/api.js";
import { createConfirmLinkApi, readDone, readView, takeToken } from "../src/confirm-link.js";
import { ConfirmPage, ConfirmRoute } from "../src/ConfirmPage.js";

const UNUSABLE =
  "This link has been used or is no longer valid. Your agency can show you the receipt, or send a new link.";

/**
 * Attack file for the client's link page (ADR-034 §3.2): the token in the
 * fragment must reach the server only in a POST body, in every mounting (React's StrictMode runs
 * initialisers and effects twice); it must be in no place the page can write (the address, the
 * history, the tab title, the text, storage, the console); a double press sends one confirm; and a
 * view of any shape but the exact one is never shown, whatever the agency's name holds.
 */
const TOKEN = "k9Qz-_Ab3xT0mN7pR2sVwY";
const OTHER = "Zp0_-Hq8LdE5cGuJ1fXnMa";
const VIEW = "/public/confirmations/view";
const CONFIRM = "/public/confirmations/confirm";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  document.title = "Levyrail";
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

const goodView = (over: Record<string, unknown> = {}) => ({
  type: "cms.publish_post",
  verdict: "VERIFIED",
  checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-20T10:00:00.000Z" }],
  signature_status: "signed",
  agency_display_name: "North Agency",
  client_confirmed_version: null,
  ...over,
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

interface Call {
  method: string;
  url: string;
  body: unknown;
  credentials: RequestCredentials | undefined;
  headers: string;
}
function client(answers: Record<string, (() => Response)[]>, calls: Call[]) {
  return createApiClient(
    (url, init) => {
      const u = url instanceof Request ? url.url : url.toString();
      calls.push({
        method: init?.method ?? "GET",
        url: u,
        body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
        credentials: init?.credentials,
        headers: JSON.stringify(init?.headers ?? {}),
      });
      const next = answers[u]?.shift();
      return next ? Promise.resolve(next()) : new Promise<Response>(() => undefined);
    },
    () => "",
  );
}

/** Spies on every console method; each call is kept as the text `util.inspect` makes of its arguments. */
function spyConsole(): string[] {
  const logs: string[] = [];
  for (const k of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, k).mockImplementation(
      (...a: unknown[]) => void logs.push(a.map((x) => inspect(x, { depth: 6 })).join(" ")),
    );
  return logs;
}

/** Everywhere the page could have written the token. */
function sinks(): string[] {
  const out = [
    window.location.href,
    document.title,
    document.body.innerHTML,
    JSON.stringify(window.history.state),
    JSON.stringify(Object.entries(window.localStorage)),
    JSON.stringify(Object.entries(window.sessionStorage)),
    document.cookie,
    document.referrer,
  ];
  return out;
}

describe("the token in every mounting", () => {
  it("StrictMode (the real entry point mounts it): the view is asked with the token, the address is clean", async () => {
    window.history.replaceState(null, "", `/confirm#${TOKEN}`);
    const calls: Call[] = [];
    render(
      <StrictMode>
        <ConfirmRoute
          client={client(
            { [VIEW]: [() => json(200, goodView()), () => json(200, goodView())] },
            calls,
          )}
        />
      </StrictMode>,
    );
    await screen.findByText("North Agency asks you to confirm this receipt.");
    expect(window.location.hash).toBe("");
    expect(calls.length).toBeGreaterThanOrEqual(1);
    for (const c of calls) {
      expect(c).toMatchObject({ method: "POST", url: VIEW, body: { token: TOKEN } });
    }
    // opening never confirms, however often the effect ran
    expect(calls.some((c) => c.url === CONFIRM)).toBe(false);
  });

  it("a second mount after the fragment was taken has no token: the one unusable line, nothing asked", async () => {
    window.history.replaceState(null, "", `/confirm#${TOKEN}`);
    expect(takeToken()).toBe(TOKEN);
    const calls: Call[] = [];
    render(<ConfirmRoute client={client({}, calls)} />);
    await screen.findByText(UNUSABLE);
    expect(calls).toEqual([]);
  });

  it("the fragment is removed whatever follows the token, and the path and the query stay", () => {
    for (const hash of [`#${TOKEN}`, `#${TOKEN}&x=1`, `#token=${TOKEN}`, `#${TOKEN}/`, "#"]) {
      window.history.replaceState(null, "", `/confirm?lang=en${hash}`);
      const before = window.history.length;
      takeToken();
      expect(window.location.hash, hash).toBe("");
      expect(window.location.pathname + window.location.search, hash).toBe("/confirm?lang=en");
      expect(window.history.length, "no new history entry").toBe(before);
    }
  });

  it("only the exact token is taken: look-alikes are no token", () => {
    const BAD = [
      `${TOKEN}A`,
      TOKEN.slice(1),
      `${TOKEN.slice(0, 21)}=`,
      `${TOKEN.slice(0, 21)}+`,
      `${TOKEN.slice(0, 21)}/`,
      `${TOKEN.slice(0, 21)}\u00e9`,
      `${TOKEN.slice(0, 21)}\uff21`,
      `${TOKEN.slice(0, 21)}%20`,
      `%41${TOKEN.slice(1)}`,
      `${TOKEN} x`,
      "",
    ];
    for (const raw of BAD) {
      window.history.replaceState(null, "", `/confirm#${raw}`);
      expect(takeToken(), JSON.stringify(raw)).toBeNull();
    }
  });
});

describe("the token never lands where the page can write", () => {
  it("through a full view and confirm, it is in no address, header, text, title, storage or console line", async () => {
    window.history.replaceState(null, "", `/confirm#${TOKEN}`);
    const logs = spyConsole();
    const calls: Call[] = [];
    render(
      <ConfirmRoute
        client={client(
          {
            [VIEW]: [() => json(200, goodView())],
            [CONFIRM]: [
              () =>
                json(200, {
                  as: "client",
                  withdrawn: false,
                  confirmed_at: "2026-12-25T10:00:00.000Z",
                }),
            ],
          },
          calls,
        )}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /Confirm as the client/ }));
    await screen.findByText(/Confirmed\. The agency sees it/);
    for (const s of sinks()) expect(s).not.toContain(TOKEN);
    expect(logs.join("\n")).not.toContain(TOKEN);
    for (const c of calls) {
      expect(c.method).toBe("POST");
      expect(c.url).not.toContain(TOKEN);
      expect(c.headers).not.toContain(TOKEN);
      expect(c.body).toEqual({ token: TOKEN });
    }
    expect(calls.map((c) => c.url)).toEqual([VIEW, CONFIRM]);
  });

  it("an error answer that echoes the token is not shown and not logged", async () => {
    const logs = spyConsole();
    const problem = new Response(
      JSON.stringify({
        type: "about:blank",
        title: `bad token ${TOKEN}`,
        status: 404,
        code: "not_found",
        detail: TOKEN,
      }),
      { status: 404, headers: { "Content-Type": "application/problem+json" } },
    );
    render(
      <ConfirmPage
        api={createConfirmLinkApi(client({ [VIEW]: [() => problem] }, []))}
        token={TOKEN}
      />,
    );
    await screen.findByText(UNUSABLE);
    for (const s of sinks()) expect(s).not.toContain(TOKEN);
    expect(logs.join("\n")).not.toContain(TOKEN);
  });
});

describe("one press, one confirm; an unknown outcome is never sent again", () => {
  it("five presses in a row send one confirm, and the single-use answer is shown once", async () => {
    const calls: Call[] = [];
    render(
      <ConfirmPage
        api={createConfirmLinkApi(
          client(
            {
              [VIEW]: [() => json(200, goodView())],
              [CONFIRM]: [
                () =>
                  json(200, {
                    as: "client",
                    withdrawn: false,
                    confirmed_at: "2026-12-25T10:00:00.000Z",
                  }),
              ],
            },
            calls,
          ),
        )}
        token={TOKEN}
      />,
    );
    const b = await screen.findByRole("button", { name: /Confirm as the client/ });
    for (let i = 0; i < 5; i++) fireEvent.click(b);
    await screen.findByText(/Confirmed\. The agency sees it/);
    expect(screen.getAllByText(/Confirmed\. The agency sees it/)).toHaveLength(1);
    expect(calls.filter((c) => c.url === CONFIRM)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /Confirm as the client/ })).toBeNull();
  });

  it("a confirm that never answers keeps the button busy and sends nothing more", async () => {
    const calls: Call[] = [];
    render(
      <ConfirmPage
        api={createConfirmLinkApi(client({ [VIEW]: [() => json(200, goodView())] }, calls))}
        token={TOKEN}
      />,
    );
    const b = await screen.findByRole("button", { name: /Confirm as the client/ });
    fireEvent.click(b);
    fireEvent.click(b);
    fireEvent.click(b);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Confirm as the client/ })).toHaveProperty(
        "ariaBusy",
        "true",
      );
    });
    // Time to spare for a second send that a faulty page would make after a retry or an effect.
    await new Promise((r) => setTimeout(r, 300));
    expect(calls.filter((c) => c.url === CONFIRM)).toHaveLength(1);
    expect(calls.filter((c) => c.url === VIEW)).toHaveLength(1);
  });

  it.each<[string, () => Promise<Response> | Response]>([
    ["a 503", () => json(503, { code: "service_unavailable" })],
    ["a 500", () => json(500, {})],
    ["a dropped connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["a 200 of the wrong shape", () => json(200, { as: "agency", withdrawn: false })],
  ])("%s: the outcome is unknown, one confirm is sent and never another", async (_n, answer) => {
    const calls: Call[] = [];
    render(
      <ConfirmPage
        api={createConfirmLinkApi(
          createApiClient(
            (url, init) => {
              const u = url instanceof Request ? url.url : url.toString();
              calls.push({
                method: init?.method ?? "GET",
                url: u,
                body: undefined,
                credentials: init?.credentials,
                headers: "",
              });
              return u === VIEW
                ? Promise.resolve(json(200, goodView()))
                : Promise.resolve(answer());
            },
            () => "",
          ),
        )}
        token={TOKEN}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /Confirm as the client/ }));
    await screen.findByText(/Levyrail could not tell whether your confirmation was recorded/);
    await new Promise((r) => setTimeout(r, 300));
    expect(calls.filter((c) => c.url === CONFIRM)).toHaveLength(1);
    // The one way on is reading the view again, never a second confirm.
    expect(screen.queryByRole("button", { name: /Confirm as the client/ })).toBeNull();
  });

  it("a view answered with 5xx is read again; a confirm answered 404 is the unusable-link line, not a confirmation", async () => {
    const calls: Call[] = [];
    render(
      <ConfirmPage
        api={createConfirmLinkApi(
          client(
            {
              [VIEW]: [() => json(503, { code: "x" }), () => json(200, goodView())],
              [CONFIRM]: [() => json(404, { code: "not_found" })],
            },
            calls,
          ),
        )}
        token={TOKEN}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    fireEvent.click(await screen.findByRole("button", { name: /Confirm as the client/ }));
    await screen.findByText(UNUSABLE);
    expect(screen.queryByText(/Confirmed\./)).toBeNull();
    expect(calls.filter((c) => c.url === CONFIRM)).toHaveLength(1);
  });
});

describe("a view of any shape but the exact one is not shown", () => {
  const BAD: [string, unknown][] = [
    ["an extra key", { ...goodView(), org_id: "o" }],
    [
      "a missing key",
      (() => {
        const v: Record<string, unknown> = goodView();
        delete v["client_confirmed_version"];
        return v;
      })(),
    ],
    ["verdict MISMATCH", goodView({ verdict: "MISMATCH" })],
    ["verdict lower case", goodView({ verdict: "verified" })],
    ["unsigned", goodView({ signature_status: "unsigned" })],
    ["pending signature", goodView({ signature_status: "pending" })],
    ["version 0", goodView({ client_confirmed_version: 0 })],
    ["version 1.5", goodView({ client_confirmed_version: 1.5 })],
    ["version as a string", goodView({ client_confirmed_version: "2" })],
    ["version over 2^53", goodView({ client_confirmed_version: 2 ** 53 })],
    ["no checks", goodView({ checks: [] })],
    ["65 checks", goodView({ checks: Array.from({ length: 65 }, () => goodView().checks[0]) })],
    ["a check with an extra key", goodView({ checks: [{ ...goodView().checks[0], detail: "x" }] })],
    ["a result PASS", goodView({ checks: [{ ...goodView().checks[0], result: "PASS" }] })],
    [
      "a result constructor",
      goodView({ checks: [{ ...goodView().checks[0], result: "constructor" }] }),
    ],
    [
      "a check name with a space",
      goodView({ checks: [{ ...goodView().checks[0], check: "public url" }] }),
    ],
    [
      "checked_at without Z",
      goodView({ checks: [{ ...goodView().checks[0], checked_at: "2026-12-20T10:00:00" }] }),
    ],
    ["a type with an upper case", goodView({ type: "Cms.publish_post" })],
    ["a type with markup", goodView({ type: "<b>x</b>.y" })],
    ["a name of 201 characters", goodView({ agency_display_name: "N".repeat(201) })],
    ["a blank name", goodView({ agency_display_name: "   " })],
    ["a name that is a number", goodView({ agency_display_name: 5 })],
    ["an array", [goodView()]],
    ["null", null],
    ["a string", "VERIFIED"],
  ];
  it.each(BAD)("%s", (_n, body) => {
    expect(readView(JSON.parse(JSON.stringify(body)))).toBeNull();
  });

  it("an own __proto__ key is an extra key", () => {
    const text =
      '{"__proto__":{"x":1},"type":"cms.publish_post","verdict":"VERIFIED","checks":[{"check":"a","result":"pass","checked_at":"2026-12-20T10:00:00.000Z"}],"signature_status":"signed","agency_display_name":"A","client_confirmed_version":null}';
    expect(readView(JSON.parse(text))).toBeNull();
  });

  it("a bad view on the page is the 'could not be reached' line with the link still working, never the view", async () => {
    render(
      <ConfirmPage
        api={createConfirmLinkApi(
          client({ [VIEW]: [() => json(200, goodView({ verdict: "MISMATCH" }))] }, []),
        )}
        token={TOKEN}
      />,
    );
    await screen.findByText(/Levyrail could not be reached\. Your link may still work\./);
    expect(screen.queryByRole("button", { name: /Confirm as the client/ })).toBeNull();
    expect(screen.queryByText("Verified")).toBeNull();
  });

  it("the confirm answer must be exact: another party, an extra key or a wrong time is not a confirmation", () => {
    const ok = { as: "client", withdrawn: false, confirmed_at: "2026-12-25T10:00:00.000Z" };
    expect(readDone(ok)).not.toBeNull();
    for (const bad of [
      { ...ok, as: "agency" },
      { ...ok, withdrawn: "false" },
      { ...ok, withdrawn: 0 },
      { ...ok, id: "x" },
      { ...ok, confirmed_at: "2026-12-25" },
      { as: "client", withdrawn: false },
      [],
      null,
    ])
      expect(readDone(bad)).toBeNull();
  });

  it("an agency's name with markup, a bidi override or a long run is shown as text, never as markup", async () => {
    const NAMES = [
      "<img src=x onerror=alert(1)>",
      "<script>window.pwned=1</script>",
      "A\u202eB",
      "x".repeat(200),
      "&lt;b&gt; &amp;",
    ];
    for (const name of NAMES) {
      cleanup();
      render(
        <ConfirmPage
          api={createConfirmLinkApi(
            client({ [VIEW]: [() => json(200, goodView({ agency_display_name: name }))] }, []),
          )}
          token={TOKEN}
        />,
      );
      await screen.findByText(`${name} asks you to confirm this receipt.`);
      expect(document.querySelectorAll("main img").length).toBe(1); // the mark only
      expect(document.querySelector("main script")).toBeNull();
      expect((window as unknown as Record<string, unknown>)["pwned"]).toBeUndefined();
    }
  });
});

describe("another token is another page", () => {
  it("two tokens in a row show their own view, and the second never carries the first's token", async () => {
    const calls: Call[] = [];
    const api = createConfirmLinkApi(
      client(
        {
          [VIEW]: [
            () => json(200, goodView({ agency_display_name: "North" })),
            () => json(200, goodView({ agency_display_name: "South" })),
          ],
        },
        calls,
      ),
    );
    const first = render(<ConfirmPage api={api} token={TOKEN} />);
    await screen.findByText("North asks you to confirm this receipt.");
    first.unmount();
    render(<ConfirmPage api={api} token={OTHER} />);
    await screen.findByText("South asks you to confirm this receipt.");
    expect(calls.map((c) => (c.body as { token: string }).token)).toEqual([TOKEN, OTHER]);
    expect(document.body.textContent).not.toContain("North");
  });

  it("a bad token string is refused before any request", async () => {
    const calls: Call[] = [];
    const api = createConfirmLinkApi(client({}, calls));
    for (const t of [
      "",
      "short",
      `${TOKEN}\n`,
      `${TOKEN}A`,
      "../../etc/passwd",
      "a".repeat(22).replace("a", "\u00e9"),
    ]) {
      expect((await api.view(t)).kind, JSON.stringify(t)).toBe("unusable");
      expect((await api.confirm(t)).kind, JSON.stringify(t)).toBe("unusable");
    }
    expect(calls).toEqual([]);
  });
});
