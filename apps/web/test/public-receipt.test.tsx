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
      { check: "rest_readback", result: "fail", checked_at: "2026-12-01T00:00:02Z" },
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
    expect(screen.getByText("public_url at 2026-12-01T00:00:01Z")).toBeTruthy();
    expect(screen.queryByLabelText("E-mail")).toBeNull();
  });

  it("shows only the allowlisted fields, whatever else the answer carries; only passing checks", async () => {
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
    expect(page).not.toContain("rest_readback"); // the failing check is not listed
  });

  it.each([
    ["an unknown id", "/r/nope"],
    [
      "a receipt that is not public (dev-allowed evidence, withdrawn, another tenant's)",
      "/r/dev_1",
    ],
  ])("%s shows the API's one generic 404", async (_, path) => {
    const notFound = () => json(404, { code: "not_found" });
    open(path, { "/public/receipts/nope": notFound, "/public/receipts/dev_1": notFound });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Not found. This receipt does not exist or is not public.",
    );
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
    expect(calls.map((c) => c.url)).toEqual(["/v1/session"]);
  });
});
