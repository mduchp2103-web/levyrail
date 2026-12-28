import { readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyVerificationReceipt } from "@levyrail/sdk";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import {
  namedVerificationId,
  PUBLIC_VERIFICATION_SCHEMA,
  PublicVerificationPage,
  type VerificationCheck,
} from "../src/PublicVerification.js";

/**
 * ADR-038 §2.5 (C3 #2809): the public view of a page check (`web.page_contains`) may carry an
 * optional, unsigned `host`. `/rv` accepts it only beside that type, and only in the contract's
 * form; it shows it as plain text, never a link, with the ADR's two fixed sentences and C9's
 * meaning line (8138203848 item 3), and it does not say "Checked since" (§2.5 "`since` here").
 * Any other answer with a `host` is not shown. Two public ids, two hosts. The verifier is the real
 * SDK one over C3's TEST vector; the signed type is then set to the page check's, as a page check's
 * own vector does not exist yet.
 */
afterEach(cleanup);

const vectors = JSON.parse(
  readFileSync(
    join(__dirname, "../../../tests/contract/fixtures/verification-receipts/jws.json"),
    "utf8",
  ),
) as { cases: { name: string; jws: string }[]; jwks: Record<string, unknown> };
const JWS = vectors.cases.find((c) => c.name === "valid: an active key")?.jws ?? "";
const JWKS = vectors.jwks["main"];
const KEYS = "/.well-known/levyrail-receipt-keys.json";

/** The real verifier, then the signed type as a page check's would be (or as it is). */
const checkAs = (type: string | null): VerificationCheck => ({
  expectedIssuer: "https://api.levyrail.com",
  verify: async (jws, jwks, opts) => {
    const v = await verifyVerificationReceipt(jws, jwks, opts);
    return type === null || !v.payload
      ? v
      : { ...v, payload: { ...v.payload, type, provider: "web" } };
  },
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const answer = (over: Record<string, unknown>) => ({
  schema: PUBLIC_VERIFICATION_SCHEMA,
  verification_id: namedVerificationId(JWS),
  type: "web.page_contains",
  provider: "web",
  verdict: "VERIFIED",
  since: "2026-12-24T12:00:00.000Z",
  checks: [{ check: "page_found", result: "pass", checked_at: "2026-12-24T12:00:03.120Z" }],
  tier: "lite",
  object_sha256: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
  signature: { kid: "k", jws: JWS },
  published_at: "2026-12-25T10:00:00.000Z",
  ...over,
});

function open(id: string, body: unknown, check: VerificationCheck) {
  const client = createApiClient(
    (url) => {
      const u = url instanceof Request ? url.url : url.toString();
      if (u === `/public/verifications/${id}`) return Promise.resolve(json(200, body));
      if (u === KEYS) return Promise.resolve(json(200, JWKS));
      return new Promise<Response>(() => undefined);
    },
    () => "",
  );
  render(<PublicVerificationPage client={client} publicId={id} check={check} />);
}

const OTHERS = "Other people may be able to publish on this host.";
const HASH =
  "The signature covers a hash of the full address. This page shows only its host; whoever has the full address can check that they belong together.";
const CLEARED =
  "The signature covers a hash of the full address. The address was removed after 90 days; whoever still has it can check that it belongs.";
const MEANS =
  "This says the page showed this text to Levyrail at that time. It does not say the text is true, or who wrote it.";

describe.each([
  ["pub_a", "blog.example.com"],
  ["pub_b", "xn--bcher-kva.example"],
])("/rv, a page check %s with its host", (id, host) => {
  it("shows the host as plain text, the fixed sentences, and no 'Checked since'", async () => {
    open(id, answer({ host }), checkAs("web.page_contains"));
    await screen.findByText(MEANS);
    const site = document.querySelector("dd code.public-host");
    expect(site?.textContent).toBe(host);
    if (site === null) return;
    expect(site.closest("a")).toBeNull();
    expect(document.querySelector("dl")?.textContent).toContain(`Site${host}`);
    expect(screen.getByText(OTHERS)).toBeTruthy();
    expect(screen.getByText(HASH)).toBeTruthy();
    expect(screen.getByText(MEANS)).toBeTruthy();
    expect(screen.queryByText(CLEARED)).toBeNull();
    expect(screen.queryByText("Checked since")).toBeNull();
    expect(document.body.textContent).not.toContain("Could not load");
  });
});

describe("/rv, a host where none may be", () => {
  it("the answer says a page check, the signed type does not: nothing is shown", async () => {
    open("pub_a", answer({ host: "a.example" }), checkAs(null));
    await screen.findByText("Could not load this verification.");
    expect(document.body.textContent).not.toContain("a.example");
  });

  // C9 8160007561: after 90 days the host is cleared, so no line may speak of "this host".
  it.each(["pub_a", "pub_b"])(
    "%s, a page check whose host was cleared: no Site row, no line of a host",
    async (id) => {
      open(id, answer({}), checkAs("web.page_contains"));
      await screen.findByText(CLEARED);
      expect(screen.getByText(MEANS)).toBeTruthy();
      expect(screen.queryByText("Site")).toBeNull();
      expect(document.body.textContent).not.toContain("this host");
      expect(document.body.textContent).not.toContain("only its host");
    },
  );

  it.each([
    ["another signed type", "a.example", null],
    ["a host not in the contract's form", "Blog.Example.com", "web.page_contains"],
    ["an IP address", "192.168.0.1", "web.page_contains"],
    ["a host with a path", "a.example/secret", "web.page_contains"],
    ["a host that is not a string", 7, "web.page_contains"],
  ] as const)("%s: nothing of it is shown", async (_name, host, type) => {
    open(
      "pub_b",
      answer({ host, ...(type === null ? { type: "notion.create_page" } : {}) }),
      checkAs(type),
    );
    await screen.findByText("Could not load this verification.");
    expect(document.body.textContent).not.toContain(String(host));
    expect(screen.queryByText("Verified")).toBeNull();
  });
});

// C12 8163103489: a long host broke after a hyphen at 320, so part of a label read as a name of its
// own. Each label now stands whole, with its dot; a line may break only after a dot.
describe("/rv, a long host breaks only after a dot", () => {
  it.each([
    [
      "pub_a",
      "a-very-long-subdomain-name-for-testing.another-long-label.example-company-store.co.uk",
    ],
    ["pub_b", "shop.xn--bcher-kva.example"],
  ])("%s", async (id, host) => {
    open(id, answer({ host }), checkAs("web.page_contains"));
    await screen.findByText(MEANS);
    const code = document.querySelector("dd code.public-host");
    expect(code?.textContent).toBe(host);
    const labels = [...(code?.querySelectorAll(":scope > span.public-host-label") ?? [])];
    const parts = host.split(".");
    expect(labels.map((l) => l.textContent)).toEqual(
      parts.map((p, i) => (i < parts.length - 1 ? `${p}.` : p)),
    );
    // A break opportunity after each dot, and nowhere else between labels.
    expect(code?.querySelectorAll(":scope > wbr").length).toBe(parts.length - 1);
  });

  it("the label is one box that breaks inside only when wider than the line", () => {
    const css = readFileSync(join(__dirname, "../src/styles.css"), "utf8");
    const at = css.indexOf("\n.public-host-label {");
    const rule = at < 0 ? "" : css.slice(at, css.indexOf("}", at));
    expect(rule).toMatch(/display: inline-block;/);
    expect(rule).toMatch(/max-width: 100%;/);
    expect(rule).toMatch(/overflow-wrap: anywhere;/);
    expect(rule).toMatch(/line-break: anywhere;/);
  });
});
