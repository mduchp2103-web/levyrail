import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { ApiProblem, createApiClient } from "../src/api.js";
import { VerificationPage } from "../src/VerificationPage.js";
import { Icon, type IconName } from "../src/ui/Icon.js";
import {
  readVerification,
  verificationIdOf,
  type Verification,
  type VerificationApi,
} from "../src/verification.js";

/**
 * The owner's page of a verification, `/v/<id>` (ADR-032 §3.6, §8 item 8): private, read from the
 * session, behind `VITE_VERIFICATIONS` while `GET /v1/verifications/{id}` is `planned`. Two
 * workspaces: each reads only its own verifications; another's id is "not found".
 */
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/approvals");
  document.title = "Levyrail";
});

const ID_A = "01940000-0000-7000-8000-0000000000a1";
const ID_B = "01940000-0000-7000-8000-0000000000b1";
const NOW = Date.parse("2026-12-23T12:00:00.000Z");

const done = (over: Partial<Record<keyof Verification, unknown>> = {}) => ({
  verification_id: ID_A,
  state: "done",
  type: "notion.update_page",
  provider: "notion",
  account: "01940000-0000-7000-8000-00000000ac01",
  object_id: "1f2e3d4c5b6a",
  since: "2026-12-23T09:00:00.000Z",
  since_by: "caller",
  tier: "lite",
  verdict: "VERIFIED",
  code: null,
  failed: null,
  counts: { properties_checked: 3 },
  matched_by: "reported",
  duplicate_of: null,
  rechecks_of: null,
  external: null,
  cost: { state: "known", amount_micros: "0" },
  signature: { kid: "lr-2026-12", jws: "aGVhZA.cGF5bG9hZA.c2ln" },
  created_at: "2026-12-23T11:59:00.000Z",
  decided_at: "2026-12-23T11:59:02.000Z",
  ...over,
});
const reading = () =>
  done({ state: "reading", verdict: null, decided_at: null, signature: null, counts: {} });

const stub = (...answers: (() => Promise<unknown>)[]): VerificationApi & { calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    getVerification: (id) => {
      calls.push(id);
      const next = answers.shift();
      if (next === undefined) return new Promise(() => undefined);
      return next().then((x) => readVerification(x, id));
    },
  };
};
const drawing = (name: IconName): string => {
  const { container, unmount } = render(<Icon name={name} />);
  const html = container.querySelector("svg")?.innerHTML ?? "";
  unmount();
  return html;
};
const show = (api: VerificationApi, id = ID_A) =>
  render(<VerificationPage api={api} id={id} now={NOW} />);

describe("readVerification: the answer as VerificationV1 gives it, or nothing", () => {
  it("takes a done and a reading verification", () => {
    expect(readVerification(done(), ID_A).verdict).toBe("VERIFIED");
    expect(readVerification(reading(), ID_A).state).toBe("reading");
  });

  it.each([
    ["another id than asked", done({ verification_id: ID_B })],
    ["a verdict not in the closed list", done({ verdict: "PASSED" })],
    ["reading with a verdict", done({ state: "reading" })],
    ["done with no verdict", done({ verdict: null })],
    ["done with no decision time", done({ decided_at: null })],
    ["done with no signature state", done({ signature: null })],
    ["VERIFIED with a code", done({ code: "title" })],
    ["VERIFIED with a failed check", done({ failed: "title" })],
    ["a done verdict that is not a pass, with no code", done({ verdict: "NOT_FOUND" })],
    [
      "a MISMATCH whose failed check is not its code",
      done({ verdict: "MISMATCH", code: "title", failed: "text" }),
    ],
    ["a MISMATCH with no failed check", done({ verdict: "MISMATCH", code: "title" })],
    [
      "a failed check on a NOT_FOUND",
      done({ verdict: "NOT_FOUND", code: "page_not_found", failed: "page_not_found" }),
    ],
    [
      "reading with a code",
      done({ state: "reading", verdict: null, decided_at: null, signature: null, code: "title" }),
    ],
    ["a count that is not a whole number", done({ counts: { properties_checked: 1.5 } })],
    ["a time with an offset", done({ since: "2026-12-23T10:00:00.000+01:00" })],
    ["a malformed signature", done({ signature: { kid: "k", jws: "not a jws" } })],
    ["no object", null],
  ])("refuses %s", (_, x) => {
    expect(() => readVerification(x, ID_A)).toThrow(ApiProblem);
  });

  it("the path's id, decoded; a malformed escape or another path is no verification", () => {
    expect(verificationIdOf(`/v/${ID_A}`)).toBe(ID_A);
    expect(verificationIdOf("/v/%E0%A4%A")).toBeUndefined();
    expect(verificationIdOf(`/v/${ID_A}/x`)).toBeUndefined();
    expect(verificationIdOf("/verify")).toBeUndefined();
  });
});

describe("the page", () => {
  it.each([
    ["VERIFIED", "Verified.", null, null],
    ["MISMATCH", "Mismatch.", "title", "What differed: the title."],
    ["NOT_FOUND", "Not found.", "page_not_found", "Why: the page was not found."],
    ["PENDING", "Pending.", "pending", "Why: the provider still reports it as pending."],
    [
      "UNVERIFIABLE",
      "Cannot be verified.",
      "object_older_than_token",
      "Why: the object is older than the start time.",
    ],
  ])(
    "%s: its words, and a reason in words only when it is not a pass",
    async (verdict, label, code, why) => {
      const failed = verdict === "MISMATCH" || code === "object_older_than_token" ? code : null;
      show(stub(() => Promise.resolve(done({ verdict, code, failed }))));
      const box = (await screen.findByText(label)).closest(".verification-verdict");
      expect(box?.getAttribute("data-verdict")).toBe(verdict);
      if (why === null) expect(box?.querySelectorAll("p")).toHaveLength(1);
      else screen.getByText(why);
      // Only VERIFIED draws the pass mark (rule 6); PENDING draws none.
      const mark = box?.querySelector(".verification-mark svg")?.innerHTML;
      if (verdict === "VERIFIED") expect(mark).toBe(drawing("verified"));
      else if (verdict === "PENDING") expect(mark).toBeUndefined();
      else expect(mark).toBe(drawing("triangle-alert"));
      if (verdict !== "VERIFIED") expect(document.body.textContent).not.toMatch(/\bVerified\b/);
      screen.getByText("Checked by Levyrail. Not run or approved by Levyrail.");
    },
  );

  it("a code with no words yet is shown as it is", async () => {
    show(stub(() => Promise.resolve(done({ verdict: "UNVERIFIABLE", code: "read_truncated" }))));
    await screen.findByText("Cannot be verified.");
    expect(document.querySelector(".verification-verdict")?.textContent).toContain(
      "Code: read_truncated",
    );
  });

  it("shows the facts, the counts and the signature; never the claimed content or the cost", async () => {
    show(stub(() => Promise.resolve(done())));
    await screen.findByText("Verified.");
    const facts = document.querySelector(".verification-facts")?.textContent ?? "";
    for (const s of ["notion.update_page", "notion", "1f2e3d4c5b6a", "Lite"])
      expect(facts).toContain(s);
    expect(facts).toContain("3 properties checked");
    // The header names what was verified (C12's nit on #1912).
    screen.getByText("notion.update_page · 1f2e3d4c5b6a");
    expect(facts).toContain("Signed, key lr-2026-12");
    expect(facts).toContain("(given by the caller)");
    expect(document.body.textContent).not.toContain("amount_micros");
    expect(document.body.textContent).not.toContain("01940000-0000-7000-8000-00000000ac01");
  });

  it("a signature still pending says so", async () => {
    show(stub(() => Promise.resolve(done({ signature: "pending" }))));
    await screen.findByText("Pending: the signer runs within seconds.");
  });

  it("reading: no verdict, and 'Check again' reads once more", async () => {
    const api = stub(
      () => Promise.resolve(reading()),
      () => Promise.resolve(done()),
    );
    show(api);
    await screen.findByText("Reading the source.");
    expect(document.body.textContent).not.toContain("Verified.");
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await screen.findByText("Verified.");
    expect(api.calls).toEqual([ID_A, ID_A]);
  });

  it("404 is 'not found'; anything else can be retried; an unreadable answer shows nothing", async () => {
    show(stub(() => Promise.reject(new ApiProblem({ status: 404, code: "not_found" }))));
    await screen.findByText(/^Not found\. The verification does not exist/);
    cleanup();
    const api = stub(
      () => Promise.resolve(done({ verdict: "PASSED" })),
      () => Promise.resolve(done()),
    );
    show(api);
    await screen.findByText("Could not load the verification.");
    expect(document.body.textContent).not.toContain("notion.update_page");
    fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
    await screen.findByText("Verified.");
  });

  it("links a duplicate and a re-check to their own pages", async () => {
    show(stub(() => Promise.resolve(done({ duplicate_of: ID_B, rechecks_of: ID_B }))));
    await screen.findByText("Verified.");
    for (const link of screen.getAllByRole("link", { name: ID_B }))
      expect(link.getAttribute("href")).toBe(`/v/${ID_B}`);
  });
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

function open(path: string, account: "a" | "b") {
  window.history.replaceState(null, "", path);
  const asked: string[] = [];
  const client = createApiClient(
    (url, init) => {
      const u = new URL(url instanceof Request ? url.url : url, "http://x");
      const key = `${init?.method ?? "GET"} ${u.pathname}`;
      asked.push(`${key}${u.search}`);
      if (key === "GET /v1/session") return json(200, SESSIONS[account]);
      if (key === `GET /v1/verifications/${OWN[account]}`)
        return json(200, done({ verification_id: OWN[account], type: `notion.create_page` }));
      if (key.startsWith("GET /v1/verifications/"))
        return json(404, {
          type: "about:blank",
          title: "Not found",
          status: 404,
          code: "not_found",
        });
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return asked;
}

describe("/v/<id> in the app, behind VITE_VERIFICATIONS", () => {
  it("flag off: not found, and the route is never asked", async () => {
    const asked = open(`/v/${ID_A}`, "a");
    await screen.findByRole("heading", { name: "Page not found" });
    expect(asked.some((k) => k.includes("/v1/verifications"))).toBe(false);
  });

  it.each(["a", "b"] as const)(
    "flag on, workspace %s: its own verification, titled; the other's is not found",
    async (account) => {
      vi.stubEnv("VITE_VERIFICATIONS", "1");
      const other = account === "a" ? "b" : "a";
      const asked = open(`/v/${OWN[account]}`, account);
      await screen.findByRole("heading", { name: "Verification", level: 1 });
      await screen.findByText("Verified.");
      await waitFor(() => {
        expect(document.title).toBe("Verification · Levyrail");
      });
      // The path names the verification only: never an org, a client or a user (hard rule 2).
      expect(asked).toContain(`GET /v1/verifications/${OWN[account]}`);
      expect(asked.join(" ")).not.toContain(SESSIONS[account].org.id);
      cleanup();
      open(`/v/${OWN[other]}`, account);
      await screen.findByText(/^Not found\. The verification does not exist/);
      expect(document.body.textContent).not.toContain("notion.create_page");
    },
  );
});
