import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { VerificationPage } from "../src/VerificationPage.js";
import { readVerification, type VerificationApi } from "../src/verification.js";
import {
  isVerificationPublication,
  type VerificationPublication,
  type VerificationPublicationApi,
} from "../src/verification-publication.js";
import {
  PUBLISH_CONFIRM,
  VerificationPublicLink,
  WITHDRAW_CONFIRM,
} from "../src/VerificationPublicLink.js";

/**
 * "Make a public link" and "Withdraw" on the owner's page of a verification, `/v/<id>`, behind
 * `VITE_PUBLIC_VERIFICATIONS` while `POST /v1/verifications/{id}/publication` is planned. Off, the
 * route is never asked and nothing new is shown. On, only a finished, signed `VERIFIED` check
 * offers it; each change asks first; one press sends one request with `{ public }` and nothing
 * else; the link is shown only from a readable 200. Two workspaces: each publishes only its own
 * verification and never sees the other's public id.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/approvals");
  document.title = "Levyrail";
});

const ID_A = "01940000-0000-7000-8000-0000000000a1";
const ID_B = "01940000-0000-7000-8000-0000000000b1";
const PUB_A = "AbCdEfGhIjKlMnOpQrStUg";
const PUB_A2 = "QwErTyUiOpAsDfGhJkLzXw";
const PUB_B = "ZyXwVuTsRqPoNmLkJiHgFA";
const AT = "2026-12-25T10:00:00.000Z";
const NOW = Date.parse("2026-12-25T12:00:00.000Z");

const done = (id: string, over: Record<string, unknown> = {}) => ({
  verification_id: id,
  state: "done",
  type: "notion.update_page",
  provider: "notion",
  object_id: "1f2e3d4c5b6a",
  since: "2026-12-23T09:00:00.000Z",
  tier: "lite",
  verdict: "VERIFIED",
  code: null,
  failed: null,
  counts: { properties_checked: 3 },
  matched_by: "reported",
  duplicate_of: null,
  rechecks_of: null,
  signature: { kid: "lr-2026-12", jws: "aGVhZA.cGF5bG9hZA.c2ln" },
  created_at: "2026-12-23T11:59:00.000Z",
  decided_at: "2026-12-23T11:59:02.000Z",
  ...over,
});
const answer = (id: string, publicId: string | null): VerificationPublication => ({
  verification_id: id,
  public: publicId !== null,
  public_id: publicId,
  occurred_at: AT,
});

const SESSIONS = {
  a: {
    user: { id: "00000000-0000-4000-8000-0000000000aa", display_name: "Ann", email: "a@a.example" },
    org: { id: "00000000-0000-4000-8000-0000000000a1", name: "Workspace A" },
    expires_at: "2030-01-01T00:00:00Z",
  },
  b: {
    user: { id: "00000000-0000-4000-8000-0000000000bb", display_name: "Bo", email: "b@b.example" },
    org: { id: "00000000-0000-4000-8000-0000000000b1", name: "Workspace B" },
    expires_at: "2030-01-01T00:00:00Z",
  },
} as const;
/** The server's own scope: each workspace's verification, by the session, never by the path. */
const OWN = { a: ID_A, b: ID_B } as const;
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );
const problem = (status: number, code: string) =>
  json(status, { type: "about:blank", title: code, status, code });

interface Sent {
  readonly key: string;
  readonly body: string | undefined;
  readonly csrf: string | undefined;
}
type Publish = (isPublic: boolean, n: number) => Promise<Response>;

/** The app signed in as `account`, at `path`; `publish` answers the publication route. */
function open(path: string, account: "a" | "b", publish?: Publish, timeoutMs?: number) {
  window.history.replaceState(null, "", path);
  const asked: string[] = [];
  const sent: Sent[] = [];
  const client = createApiClient(
    (url, init) => {
      const u = new URL(url instanceof Request ? url.url : url, "http://x");
      const key = `${init?.method ?? "GET"} ${u.pathname}`;
      asked.push(key);
      if (key === "GET /v1/session") return json(200, SESSIONS[account]);
      if (key === `GET /v1/verifications/${OWN[account]}`) return json(200, done(OWN[account]));
      if (key.startsWith("GET /v1/verifications/")) return problem(404, "not_found");
      if (key.endsWith("/publication")) {
        const body = typeof init?.body === "string" ? init.body : undefined;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        sent.push({ key, body, csrf: headers["X-CSRF-Token"] });
        if (key !== `POST /v1/verifications/${OWN[account]}/publication`)
          return problem(404, "not_found");
        if (publish === undefined) return new Promise<Response>(() => undefined);
        return publish((JSON.parse(body ?? "{}") as { public: boolean }).public, sent.length);
      }
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
    timeoutMs === undefined ? {} : { timeoutMs },
  );
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return { asked, sent };
}
/** Presses the button once it is there (the app reads the session and the record first). */
const click = async (name: string | RegExp) => {
  const button = await screen.findByRole("button", { name });
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
  });
};
const region = () => screen.getByRole("region", { name: "Public link" });
const status = () => within(region()).getByRole("status");

/** The page alone, with stubbed reads and an optional publication API. */
function show(v: Record<string, unknown>, publication?: VerificationPublicationApi, id = ID_A) {
  const api: VerificationApi = {
    getVerification: (asked) => Promise.resolve(readVerification(v, asked)),
  };
  render(<VerificationPage api={api} id={id} now={NOW} signWaits={[]} publication={publication} />);
}

describe("the build flag", () => {
  it.each([undefined, "", "0", "true"])(
    "VITE_PUBLIC_VERIFICATIONS=%s: no public link and no publication request",
    async (flag) => {
      if (flag !== undefined) vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", flag);
      const { asked, sent } = open(`/v/${ID_A}`, "a", () => json(200, answer(ID_A, PUB_A)));
      await screen.findByText("Verified.");
      expect(screen.queryByRole("region", { name: "Public link" })).toBeNull();
      expect(screen.queryByRole("button", { name: /public/i })).toBeNull();
      expect(asked.filter((k) => k.includes("publication"))).toEqual([]);
      expect(sent).toEqual([]);
    },
  );

  it('"1": the signed, verified page offers it, and nothing is sent before a press', async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    const { sent } = open(`/v/${ID_A}`, "a");
    await screen.findByRole("button", { name: "Make a public link" });
    expect(sent).toEqual([]);
  });
});

describe("only a finished, signed check that passed offers a public link", () => {
  const never: VerificationPublicationApi = {
    setVerificationPublication: () => new Promise(() => undefined),
  };
  it.each([
    ["a mismatch", { verdict: "MISMATCH", code: "title", failed: "title" }],
    ["not found", { verdict: "NOT_FOUND", code: "page_not_found" }],
    ["unverifiable", { verdict: "UNVERIFIABLE", code: "provider_unavailable" }],
    ["a pending signature", { signature: "pending" }],
  ])("%s: no button", async (_, over) => {
    show(done(ID_A, over), never);
    await screen.findByRole("heading", { name: "Verification", level: 1 });
    await screen.findByText(/^(Mismatch|Not found|Cannot be verified|Verified)\.$/);
    expect(screen.queryByRole("region", { name: "Public link" })).toBeNull();
    expect(screen.queryByRole("button", { name: /public/i })).toBeNull();
  });

  it("a check still reading: no button", async () => {
    show(done(ID_A, { state: "reading", verdict: null, decided_at: null, signature: null }), never);
    await screen.findByText("Reading the source.");
    expect(screen.queryByRole("region", { name: "Public link" })).toBeNull();
  });

  it("no publication API given (flag off): no button, even when eligible", async () => {
    show(done(ID_A));
    await screen.findByText("Verified.");
    expect(screen.queryByRole("region", { name: "Public link" })).toBeNull();
  });
});

describe("publishing and withdrawing, in the app", () => {
  it("asks first, then sends one POST with exactly { public: true } and shows /rv/<public_id>", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    const { sent } = open(`/v/${ID_A}`, "a", () => json(200, answer(ID_A, PUB_A)));
    await click("Make a public link");
    expect(screen.getByText(PUBLISH_CONFIRM)).toBeTruthy();
    // The confirm is inline (no dialog), and focus is on its safe choice.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Keep it private" }));
    expect(sent).toEqual([]);
    await click("Make public");
    const link = await within(status()).findByRole("link");
    expect(sent).toEqual([
      { key: `POST /v1/verifications/${ID_A}/publication`, body: '{"public":true}', csrf: "csrf" },
    ]);
    expect(link.getAttribute("href")).toBe(`/rv/${PUB_A}`);
    expect(link.textContent).toBe(`${window.location.origin}/rv/${PUB_A}`);
    expect(screen.queryByText(PUBLISH_CONFIRM)).toBeNull();
    // Focus lands on the next action, not on the page body.
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Withdraw the public link" }),
    );
  });

  it("Keep it private sends nothing and returns focus to the button", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    const { sent } = open(`/v/${ID_A}`, "a", () => json(200, answer(ID_A, PUB_A)));
    await click("Make a public link");
    await click("Keep it private");
    expect(screen.queryByText(PUBLISH_CONFIRM)).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Make a public link" }));
    expect(sent).toEqual([]);
  });

  it("withdraws after its own confirm: { public: false }, the link is gone", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    const { sent } = open(`/v/${ID_A}`, "a", (on) => json(200, answer(ID_A, on ? PUB_A : null)));
    await click("Make a public link");
    await click("Make public");
    await within(status()).findByRole("link");
    await click("Withdraw the public link");
    expect(screen.getByText(WITHDRAW_CONFIRM)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Keep it public" }));
    // "Keep it public" changes nothing: the link stays.
    await click("Keep it public");
    expect(within(status()).getByRole("link").getAttribute("href")).toBe(`/rv/${PUB_A}`);
    expect(sent).toHaveLength(1);
    await click("Withdraw the public link");
    await click("Withdraw");
    await within(status()).findByText(/The public link is withdrawn/);
    expect(sent.map((s) => s.body)).toEqual(['{"public":true}', '{"public":false}']);
    expect(sent[1]?.key).toBe(`POST /v1/verifications/${ID_A}/publication`);
    expect(within(region()).queryByRole("link")).toBeNull();
    expect(document.body.textContent).not.toContain(PUB_A);
    expect(screen.getByRole("button", { name: "Make a public link" })).toBeTruthy();
  });

  it("publishing again after a withdrawal shows the new public id only", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    open(`/v/${ID_A}`, "a", (on, n) =>
      json(200, answer(ID_A, on ? (n === 1 ? PUB_A : PUB_A2) : null)),
    );
    await click("Make a public link");
    await click("Make public");
    await within(status()).findByRole("link");
    await click("Withdraw the public link");
    await click("Withdraw");
    await within(status()).findByText(/withdrawn/);
    await click("Make a public link");
    await click("Make public");
    const link = await within(status()).findByRole("link");
    expect(link.getAttribute("href")).toBe(`/rv/${PUB_A2}`);
    expect(document.body.textContent).not.toContain(PUB_A);
  });
});

describe("the card (C12, 8053038178)", () => {
  const icon = (name: string) =>
    screen.getByRole("button", { name }).querySelector(".lr-btn-icon svg");

  it("sits in the receipt's card frame, with a status line that holds its height while empty", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    open(`/v/${ID_A}`, "a", () => json(200, answer(ID_A, PUB_A)));
    await screen.findByRole("button", { name: "Make a public link" });
    expect(region().classList.contains("lr-card")).toBe(true);
    expect(region().classList.contains("receipt-card")).toBe(true);
    expect(status().textContent).toBe("");
    expect(status().classList.contains("verification-public-status")).toBe(true);
  });

  it("each control has its icon, the safe choice none, and Make public is not the page's primary", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    open(`/v/${ID_A}`, "a", (on) => json(200, answer(ID_A, on ? PUB_A : null)));
    await screen.findByRole("button", { name: "Make a public link" });
    expect(icon("Make a public link")).not.toBeNull();
    await click("Make a public link");
    expect(icon("Make public")).not.toBeNull();
    expect(icon("Keep it private")).toBeNull();
    const make = screen.getByRole("button", { name: "Make public" });
    expect(make.className).toContain("lr-btn--secondary");
    expect(make.className).not.toContain("lr-btn--primary");
    await click("Make public");
    const link = await within(status()).findByRole("link");
    expect(link.classList.contains("verification-public-url")).toBe(true);
    expect(icon("Copy the public link")).not.toBeNull();
    expect(icon("Withdraw the public link")).not.toBeNull();
    await click("Withdraw the public link");
    expect(icon("Withdraw")).not.toBeNull();
    expect(icon("Keep it public")).toBeNull();
  });

  it("a refusal shows under the buttons, so it moves nothing above them", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    open(`/v/${ID_A}`, "a", () => problem(409, "not_publishable"));
    await click("Make a public link");
    await click("Make public");
    const alert = await within(region()).findByRole("alert");
    const button = screen.getByRole("button", { name: "Make a public link" });
    expect(button.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("while a withdrawal is sent, the line says so", async () => {
    let settle: (p: VerificationPublication) => void = () => undefined;
    let calls = 0;
    const set = vi.fn<VerificationPublicationApi["setVerificationPublication"]>((_id, on) => {
      calls += 1;
      if (calls === 1) return Promise.resolve(answer(ID_A, on ? PUB_A : null));
      return new Promise((resolve) => {
        settle = resolve;
      });
    });
    show(done(ID_A), { setVerificationPublication: set });
    await click("Make a public link");
    await click("Make public");
    await within(status()).findByRole("link");
    await click("Withdraw the public link");
    await click("Withdraw");
    expect(within(status()).getByText("Withdrawing…")).toBeTruthy();
    await act(async () => {
      settle(answer(ID_A, null));
      await Promise.resolve();
    });
  });
});

describe("one press, one request", () => {
  it("a double click on Make public sends one request", async () => {
    let settle: (p: VerificationPublication) => void = () => undefined;
    const set = vi.fn<VerificationPublicationApi["setVerificationPublication"]>(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    show(done(ID_A), { setVerificationPublication: set });
    await screen.findByRole("button", { name: "Make a public link" });
    await click("Make a public link");
    const press = screen.getByRole("button", { name: "Make public" });
    await act(async () => {
      fireEvent.click(press);
      fireEvent.click(press);
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(press);
      await Promise.resolve();
    });
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith(ID_A, true);
    expect(within(status()).getByText("Making it public…")).toBeTruthy();
    expect(press.getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      settle(answer(ID_A, PUB_A));
      await Promise.resolve();
    });
    expect(within(status()).getByRole("link").getAttribute("href")).toBe(`/rv/${PUB_A}`);
    expect(set).toHaveBeenCalledTimes(1);
  });

  it("a double click on Withdraw sends one request", async () => {
    const set = vi.fn<VerificationPublicationApi["setVerificationPublication"]>((id, on) =>
      on ? Promise.resolve(answer(id, PUB_A)) : new Promise(() => undefined),
    );
    show(done(ID_A), { setVerificationPublication: set });
    await screen.findByRole("button", { name: "Make a public link" });
    await click("Make a public link");
    await click("Make public");
    await click("Withdraw the public link");
    const press = screen.getByRole("button", { name: "Withdraw" });
    await act(async () => {
      fireEvent.click(press);
      fireEvent.click(press);
      await Promise.resolve();
    });
    expect(set.mock.calls).toEqual([
      [ID_A, true],
      [ID_A, false],
    ]);
  });
});

describe("the words (C9, ops #4 8053038129)", () => {
  it("the asks say what a link shows and what withdrawing does, as literals", () => {
    expect(PUBLISH_CONFIRM).toBe(
      "Anyone with the link can see this check. A short page or post id, or a short id of your own sent with the check, can be worked out from what the page shows. Another organisation's public check of the same object can be matched to this one, and an earlier check of yours on the same object may show.",
    );
    expect(WITHDRAW_CONFIRM).toBe(
      "Withdraw the public link? The page stops working at once. Copies someone already saved stay as they are.",
    );
  });
});

describe("refusals keep what stood", () => {
  it("409 on publish: a line says why, no link, and the button stays", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    const { sent } = open(`/v/${ID_A}`, "a", () => problem(409, "not_publishable"));
    await click("Make a public link");
    await click("Make public");
    const alert = await within(region()).findByRole("alert");
    expect(alert.textContent).toBe(
      "This check cannot be made public: only a finished check that was verified and is signed can be.",
    );
    expect(within(region()).queryByRole("link")).toBeNull();
    expect(screen.getByRole("button", { name: "Make a public link" })).toBeTruthy();
    expect(sent).toHaveLength(1);
  });

  it("403 on withdraw: a line says why and the link still stands", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    open(`/v/${ID_A}`, "a", (on) =>
      on ? json(200, answer(ID_A, PUB_A)) : problem(403, "insufficient_role"),
    );
    await click("Make a public link");
    await click("Make public");
    await within(status()).findByRole("link");
    await click("Withdraw the public link");
    await click("Withdraw");
    const alert = await within(region()).findByRole("alert");
    expect(alert.textContent).toMatch(/Your role/);
    expect(within(status()).getByRole("link").getAttribute("href")).toBe(`/rv/${PUB_A}`);
    expect(screen.getByRole("button", { name: "Withdraw the public link" })).toBeTruthy();
  });

  it("403 on publish: a line, and nothing is public", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    open(`/v/${ID_A}`, "a", () => problem(403, "insufficient_role"));
    await click("Make a public link");
    await click("Make public");
    expect((await within(region()).findByRole("alert")).textContent).toMatch(/Your role/);
    expect(within(region()).queryByRole("link")).toBeNull();
    expect(screen.getByRole("button", { name: "Make a public link" })).toBeTruthy();
  });
});

describe("an answer that does not fit is a failure, and shows no link", () => {
  const extra = { ...answer(ID_A, PUB_A), org_id: SESSIONS.a.org.id };
  it.each([
    ["an extra key", extra],
    ["another verification's id", answer(ID_B, PUB_A)],
    ["a public id of 21 characters", answer(ID_A, PUB_A.slice(1))],
    ["a public id that is not base64url", answer(ID_A, "AbCdEfGhIjKlMnOp+rStUg")],
    ["a public id with a wrong last character", answer(ID_A, "AbCdEfGhIjKlMnOpQrStUb")],
    ["public: false with an id", { ...answer(ID_A, PUB_A), public: false }],
    ["no occurred_at", { verification_id: ID_A, public: true, public_id: PUB_A }],
    ["a bad occurred_at", { ...answer(ID_A, PUB_A), occurred_at: "yesterday" }],
    ["an array", [answer(ID_A, PUB_A)]],
  ])("%s", async (_, body) => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    open(`/v/${ID_A}`, "a", () => json(200, body));
    await click("Make a public link");
    await click("Make public");
    const alert = await within(region()).findByRole("alert");
    expect(alert.textContent).toMatch(/^The answer could not be read/);
    expect(within(region()).queryByRole("link")).toBeNull();
    expect(document.body.textContent).not.toContain("/rv/");
  });

  it("the reader takes exactly the four keys for this verification", () => {
    expect(isVerificationPublication(answer(ID_A, PUB_A), ID_A, true)).toBe(true);
    expect(isVerificationPublication(answer(ID_A, null), ID_A, false)).toBe(true);
    expect(isVerificationPublication(answer(ID_A, PUB_A), ID_A, false)).toBe(false);
    expect(isVerificationPublication(answer(ID_A, null), ID_A, true)).toBe(false);
    expect(isVerificationPublication(answer(ID_A, PUB_A), ID_B, true)).toBe(false);
  });
});

describe("two workspaces", () => {
  it("each publishes only its own; B's page never shows A's public id", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    const a = open(`/v/${ID_A}`, "a", () => json(200, answer(ID_A, PUB_A)));
    await click("Make a public link");
    await click("Make public");
    await within(status()).findByRole("link");
    expect(a.sent.map((s) => s.key)).toEqual([`POST /v1/verifications/${ID_A}/publication`]);
    cleanup();

    const b = open(`/v/${ID_B}`, "b", () => json(200, answer(ID_B, PUB_B)));
    await screen.findByRole("button", { name: "Make a public link" });
    expect(document.body.textContent).not.toContain(PUB_A);
    await click("Make a public link");
    await click("Make public");
    const link = await within(status()).findByRole("link");
    expect(link.getAttribute("href")).toBe(`/rv/${PUB_B}`);
    expect(document.body.textContent).not.toContain(PUB_A);
    // The path names the verification only; the body is `{ public }` alone (hard rule 2).
    expect(b.sent).toEqual([
      { key: `POST /v1/verifications/${ID_B}/publication`, body: '{"public":true}', csrf: "csrf" },
    ]);
    for (const s of [...a.sent, ...b.sent]) {
      expect(`${s.key} ${s.body ?? ""}`).not.toContain(SESSIONS.a.org.id);
      expect(`${s.key} ${s.body ?? ""}`).not.toContain(SESSIONS.b.org.id);
    }
    cleanup();

    // B at A's verification: not found, so no button and no request.
    const other = open(`/v/${ID_A}`, "b", () => json(200, answer(ID_A, PUB_A)));
    await screen.findByText(/^Not found\. The verification does not exist/);
    expect(screen.queryByRole("region", { name: "Public link" })).toBeNull();
    expect(other.sent).toEqual([]);
    expect(document.body.textContent).not.toContain(PUB_A);
  });

  it("a late answer for another verification is dropped when the page moves on", async () => {
    let settle: (p: VerificationPublication) => void = () => undefined;
    const set: VerificationPublicationApi["setVerificationPublication"] = () =>
      new Promise((resolve) => {
        settle = resolve;
      });
    const api: VerificationApi = {
      getVerification: (id) => Promise.resolve(readVerification(done(id), id)),
    };
    const { rerender } = render(
      <VerificationPage
        api={api}
        id={ID_A}
        now={NOW}
        signWaits={[]}
        publication={{ setVerificationPublication: set }}
      />,
    );
    await screen.findByRole("button", { name: "Make a public link" });
    await click("Make a public link");
    await click("Make public");
    rerender(
      <VerificationPage
        api={api}
        id={ID_B}
        now={NOW}
        signWaits={[]}
        publication={{ setVerificationPublication: set }}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Make a public link" })).toBeTruthy();
    });
    await act(async () => {
      settle(answer(ID_A, PUB_A));
      await Promise.resolve();
    });
    expect(document.body.textContent).not.toContain(PUB_A);
    expect(within(region()).queryByRole("link")).toBeNull();
  });
});

describe("an unknown outcome is never shown as a change or as no change (hard rule 5)", () => {
  /** Lets timers and answers run, then checks that nothing more was sent. */
  const settle = async (ms: number) => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  };

  it("a 503 on publish: no link, the button stays, and the words say it is not known", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    const { sent } = open(`/v/${ID_A}`, "a", () => problem(503, "unavailable"));
    await click("Make a public link");
    await click("Make public");
    const alert = await within(region()).findByRole("alert");
    expect(alert.textContent).toMatch(/^No usable answer arrived, so it is not known/);
    expect(within(region()).queryByRole("link")).toBeNull();
    expect(screen.getByRole("button", { name: "Make a public link" })).toBeTruthy();
    await settle(50);
    expect(sent.map((x) => x.body)).toEqual(['{"public":true}']);
  });

  it("a timeout on withdraw: no link, Withdraw stays, and the words say it is not known", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    const { sent } = open(
      `/v/${ID_A}`,
      "a",
      // The withdrawal never answers; the client gives up after its limit (RequestTimeout).
      (on) => (on ? json(200, answer(ID_A, PUB_A)) : new Promise<Response>(() => undefined)),
      200,
    );
    await click("Make a public link");
    await click("Make public");
    await within(status()).findByRole("link");
    await click("Withdraw the public link");
    await click("Withdraw");
    const alert = await within(region()).findByRole("alert", undefined, { timeout: 2000 });
    expect(alert.textContent).toMatch(/^No usable answer arrived, so it is not known/);
    expect(within(region()).queryByRole("link")).toBeNull();
    expect(document.body.textContent).not.toContain("Public at");
    expect(screen.getByRole("button", { name: "Withdraw the public link" })).toBeTruthy();
    await settle(300);
    expect(sent.map((x) => x.body)).toEqual(['{"public":true}', '{"public":false}']);
  });

  it("a malformed 200 on publish: the answer could not be read, and it is not known", async () => {
    vi.stubEnv("VITE_PUBLIC_VERIFICATIONS", "1");
    const { sent } = open(`/v/${ID_A}`, "a", () =>
      json(200, { ...answer(ID_A, PUB_A), public_id: "short" }),
    );
    await click("Make a public link");
    await click("Make public");
    const alert = await within(region()).findByRole("alert");
    expect(alert.textContent).toMatch(/^The answer could not be read, so it is not known/);
    expect(within(region()).queryByRole("link")).toBeNull();
    expect(screen.getByRole("button", { name: "Make a public link" })).toBeTruthy();
    await settle(50);
    expect(sent.map((x) => x.body)).toEqual(['{"public":true}']);
  });
});

describe("Copy", () => {
  it("a clipboard that throws at once: the person is told to copy by hand, nothing unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const copy = vi.fn(() => {
        throw new Error("no clipboard");
      });
      render(
        <VerificationPublicLink
          api={{ setVerificationPublication: (id) => Promise.resolve(answer(id, PUB_A)) }}
          verificationId={ID_A}
          copy={copy}
        />,
      );
      await click("Make a public link");
      await click("Make public");
      await within(status()).findByRole("link");
      await click("Copy the public link");
      await screen.findByText("Could not copy: select the link and copy it.");
      expect(copy).toHaveBeenCalledWith(`${window.location.origin}/rv/${PUB_A}`);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
