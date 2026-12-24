import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

const PUBLIC = {
  schema: "levyrail.public_receipt.v1",
  action_id: "00000000-0000-4000-8000-000000000a01",
  type: "cms.publish_post",
  snapshot: { hash: "a".repeat(64) },
  target: { host: "blog.example" },
  verification: {
    checks: [
      { check: "public_url", result: "pass", checked_at: "2026-12-01T00:00:01Z" },
      { check: "rest_readback", result: "pass", checked_at: "2026-12-01T00:00:02Z" },
    ],
  },
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A signed-out browser: no CSRF cookie; every request is recorded. */
function open(path: string, answers: Record<string, () => Response>) {
  window.history.replaceState(null, "", path);
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const client = createApiClient(
    (url, init) => {
      const key = url instanceof Request ? url.url : url.toString();
      calls.push({ url: key, headers: (init?.headers ?? {}) as Record<string, string> });
      const answer = answers[key];
      return answer ? Promise.resolve(answer()) : Promise.reject(new TypeError("network"));
    },
    () => "",
  );
  render(<Root client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return calls;
}

describe("public receipt (spec LEV-005 §3.1, §3.4; api-spec §6.6)", () => {
  it("a signed-out reader gets the public projection from the public route only", async () => {
    const calls = open("/r/pub_1", { "/public/receipts/pub_1": () => json(200, PUBLIC) });
    await screen.findByRole("heading", { name: "Levyrail receipt" });
    expect(calls.map((c) => c.url)).toEqual(["/public/receipts/pub_1"]);
    expect(calls[0]?.headers).toEqual({ Accept: "application/json" });
    expect(screen.getByText("blog.example")).toBeTruthy();
    expect(screen.getByText("a".repeat(64))).toBeTruthy();
    expect(
      screen.getByText(
        "Read the page at its public address and matched it to this post, 1 Dec 2026, 00:00 UTC",
      ),
    ).toBeTruthy();
    expect(screen.queryByLabelText("E-mail")).toBeNull();
  });

  it("shows only the allowlisted fields, whatever else the answer carries", async () => {
    const leaky = {
      ...PUBLIC,
      org_id: "org-secret",
      cost: { total: { amount_micros: "999" } },
      approver: { display_name: "Anna Private" },
      snapshot: { hash: PUBLIC.snapshot.hash, content: { title: "private draft text" } },
      target: { host: "blog.example", site_id: "site-secret" },
    };
    open("/r/pub_1", { "/public/receipts/pub_1": () => json(200, leaky) });
    await screen.findByRole("heading", { name: "Levyrail receipt" });
    const page = document.body.textContent;
    for (const secret of ["org-secret", "999", "Anna Private", "private draft text", "site-secret"])
      expect(page).not.toContain(secret);
  });

  it.each([
    ["an unknown id", "/r/nope"],
    // The client only sees the API's 404; which receipts the API refuses is tested on the API side.
    ["any other 404 of the API", "/r/dev_1"],
  ])("%s shows the API's one generic 404", async (_, path) => {
    const notFound = () => json(404, { code: "not_found" });
    open(path, { "/public/receipts/nope": notFound, "/public/receipts/dev_1": notFound });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Not found. This receipt does not exist or is not public.",
    );
  });

  it.each([
    [
      "a check that did not pass",
      { verification: { checks: [{ ...PUBLIC.verification.checks[0], result: "fail" }] } },
    ],
    [
      "an unknown check result",
      { verification: { checks: [{ ...PUBLIC.verification.checks[0], result: "unknown" }] } },
    ],
    ["another schema", { schema: "levyrail.receipt.v1" }],
    // api-spec §6.6: a public receipt carries at least one passing check; none is evidence missing.
    ["no check at all", { verification: { checks: [] } }],
  ])("an answer with %s is not shown as a receipt", async (_, wrong) => {
    open("/r/pub_1", { "/public/receipts/pub_1": () => json(200, { ...PUBLIC, ...wrong }) });
    expect((await screen.findByRole("alert")).textContent).toBe("Could not load the receipt.");
    expect(screen.queryByRole("heading", { name: "Levyrail receipt" })).toBeNull();
  });

  it("no target row when the receipt names no host", async () => {
    for (const target of [undefined, {}]) {
      open("/r/pub_1", { "/public/receipts/pub_1": () => json(200, { ...PUBLIC, target }) });
      await screen.findByRole("heading", { name: "Levyrail receipt" });
      expect(screen.queryByText("Target")).toBeNull();
      cleanup();
    }
  });

  it.each(["/r/%E0%A4%A", "/r", "/r/", "/r/a/b", "/r/a/"])(
    "%s is the same generic 404, with no request and no sign-in form",
    (path) => {
      const calls = open(path, {});
      expect(screen.getByRole("alert").textContent).toBe(
        "Not found. This receipt does not exist or is not public.",
      );
      expect(calls).toEqual([]);
      expect(screen.queryByLabelText("E-mail")).toBeNull();
    },
  );

  it("a late answer for an earlier id does not replace the receipt of the current one", async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<Response>((resolve) => {
      release = () => {
        resolve(json(200, { ...PUBLIC, type: "old.type" }));
      };
    });
    open("/r/old", {
      "/public/receipts/old": () => slow as unknown as Response,
      "/public/receipts/new": () => json(200, { ...PUBLIC, type: "new.type" }),
    });
    window.history.pushState(null, "", "/r/new");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await screen.findByText("new.type");
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByText("new.type")).toBeTruthy();
    expect(screen.queryByText("old.type")).toBeNull();
  });

  it("without a client of its own the public page asks without credentials", async () => {
    window.history.replaceState(null, "", "/r/pub_1");
    const seen: (RequestCredentials | undefined)[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (_, init) => {
      seen.push(init?.credentials);
      return Promise.resolve(json(200, PUBLIC));
    };
    try {
      render(<Root />);
      await screen.findByRole("heading", { name: "Levyrail receipt" });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen).toEqual(["omit"]);
  });

  it("an answer that is not a public receipt is an error, not a half-filled page", async () => {
    open("/r/pub_1", { "/public/receipts/pub_1": () => json(200, { action_id: 7 }) });
    expect((await screen.findByRole("alert")).textContent).toBe("Could not load the receipt.");
  });

  it("the id stays inside its path segment", async () => {
    const calls = open("/r/..%2F..%2Fv1%2Fsession", {});
    await screen.findByRole("alert");
    expect(calls.map((c) => c.url)).toEqual(["/public/receipts/..%2F..%2Fv1%2Fsession"]);
  });

  it("every other path is the signed-in app, which asks for the session", async () => {
    const calls = open("/", { "/v1/session": () => json(401, { code: "unauthorized" }) });
    await screen.findByLabelText("E-mail");
    // Besides the session, the sign-in screen reads which provider buttons to show (ADR-011 §2.6).
    expect(calls.map((c) => c.url).filter((u) => u !== "/v1/auth/providers")).toEqual([
      "/v1/session",
    ]);
  });
});
