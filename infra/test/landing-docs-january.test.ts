import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Two docs pages for the January features (ops #4 8052287578, C6's list): verify-only receipts
// (ADR-032) and confirmations with the evidence pack (ADR-034). They are reachable from every docs
// page, listed in the sitemap, and promise no re-check at 7 or 30 days, which comes after the debut
// (ops #4 8047962311).
const dir = resolve(__dirname, "../landing/public");
const read = (f: string) => readFileSync(resolve(dir, f), "utf8");
const text = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

const NEW = ["docs-verify-only", "docs-evidence-pack"];
const DOCS = [
  "docs",
  "docs-quickstart",
  "docs-mcp",
  "docs-python",
  "docs-api",
  "docs-receipts",
  ...NEW,
];

describe("docs pages for verify-only receipts, confirmations and the evidence pack", () => {
  it.each(NEW)("%s: one h1, its own canonical, in the sitemap", (page) => {
    const html = read(`${page}.html`);
    expect(html.match(/<h1[\s>]/g)?.length).toBe(1);
    expect(html).toContain(`<link rel="canonical" href="https://levyrail.com/${page}" />`);
    expect(read("sitemap.xml")).toContain(`<loc>https://levyrail.com/${page}</loc>`);
  });

  it.each(DOCS)("%s: the docs list and the phone menu both link the two new pages", (page) => {
    const nav =
      /<nav class="docs-nav"[^>]*>([\s\S]*?)<\/nav>/.exec(read(`${page}.html`))?.[1] ?? "";
    const list = /<ul class="docs-nav-list">([\s\S]*?)<\/ul>/.exec(nav)?.[1] ?? "";
    const menu = /<details class="docs-menu">([\s\S]*?)<\/details>/.exec(nav)?.[1] ?? "";
    for (const p of NEW) {
      expect(list, `${page} list`).toContain(`href="/${p}"`);
      expect(menu, `${page} menu`).toContain(`href="/${p}"`);
    }
  });

  it.each(NEW)("%s: no re-check at 7 or 30 days, and no word the site may not use", (page) => {
    const t = text(read(`${page}.html`));
    // "seven days" is fine (how far back `since` may go, how long a link works); a re-check is not.
    expect(t).not.toMatch(/re-?check|\b(30|thirty) days\b|\b(7|seven) and (30|thirty)\b/i);
    expect(t).not.toMatch(/\b(certified|compliant|legally binding|qualified|official|partner)\b/i);
  });
});

// The pack part of /docs-evidence-pack against the routes on main (ADR-034 §4.1).
describe("/docs-evidence-pack: the pack as the API serves it", () => {
  const root = resolve(__dirname, "../..");
  const src = (p: string) => readFileSync(resolve(root, p), "utf8");
  const t = text(read("docs-evidence-pack.html"));

  it("names the file, the 25 MiB bound and its 413, as the route does", () => {
    expect(t).toContain("The file is called levyrail-evidence-&lt;id&gt;.zip .");
    expect(t).toContain(
      "A pack is at most 25 MiB; a larger one is refused with 413 pack_too_large and is never built in part.",
    );
    const route = src("apps/api/src/routes/evidence-pack.ts");
    expect(route).toContain("`levyrail-evidence-${id}.zip`");
    expect(route).toContain('"pack_too_large"');
    expect(src("packages/evidence-pack/src/list.ts")).toContain(
      "export const MAX_PACK_BYTES = 25 * 1024 * 1024;",
    );
  });

  it("says who gets snapshot/ files: a signed-in approver or above, never a key", () => {
    expect(t).toContain(
      "Any API key, and any lower role, gets these files listed as withheld. Not in a public pack.",
    );
    expect(t).not.toContain("What the action sent");
    expect(src("apps/api/src/routes/evidence-pack.ts")).toMatch(
      /key\.keyId === null && roleAtLeast\(await credentialRole\(deps, key\), "approver"\)/,
    );
  });

  it("says every confirmation call is available now, as the spec marks it", () => {
    expect(t).toContain(
      "The evidence pack and every confirmation call on this page are available now: the agency's confirmation, the list, the client's address, the request for a client link and the client's link page.",
    );
    expect(t).not.toContain("planned");
    const spec = JSON.parse(src("apps/api/openapi.json")) as {
      paths: Record<string, Record<string, { "x-levyrail-status"?: string }>>;
    };
    const live: [string, string][] = [
      ["/v1/actions/{id}/evidence-pack", "get"],
      ["/v1/verifications/{id}/evidence-pack", "get"],
      ["/v1/actions/{id}/confirmations", "post"],
      ["/v1/verifications/{id}/confirmations", "post"],
      ["/v1/actions/{id}/confirmation-requests", "post"],
      ["/v1/verifications/{id}/confirmation-requests", "post"],
      ["/v1/client-org/confirmation-email", "put"],
      ["/v1/client-org/confirmation-email/check", "post"],
    ];
    for (const [p, m] of live)
      expect(spec.paths[p]?.[m]?.["x-levyrail-status"], p).toBe("implemented");
  });

  it("says who asks for a client link, the address code and the limits, as the routes do", () => {
    expect(t).toContain(
      "Asking for a link needs a signed-in person of the agency with the approver role or above for that client; an API key cannot ask.",
    );
    expect(t).toContain(
      "Levyrail sends at most 5 codes for one client, and 3 to one address, in an hour;",
    );
    expect(t).toContain("An organization can ask for 20 links in an hour");
    const problems = src("packages/contracts/src/problem.ts");
    for (const code of [
      "code_invalid",
      "confirmation_email_unchecked",
      "confirmation_request_open",
    ]) {
      expect(t, code).toContain(code);
      expect(problems, code).toContain(`${code}: {`);
    }
    const email = src("apps/api/src/routes/confirmation-email.ts");
    expect(email).toContain('requireRole(c, state.session.role, "admin")');
    expect(email).toContain("5 code mails per client org and the 3 per");
    expect(src("apps/api/src/routes/confirmation-requests.ts")).toContain(
      "The database counts 20 requests per org in a sliding hour",
    );
  });

  it("says an admin can publish a check's receipt, as the route does", () => {
    const v = text(read("docs-verify-only.html"));
    expect(v).toContain(
      "An admin of the workspace can make a check's receipt public with POST /v1/verifications/{id}/publication",
    );
    expect(v).not.toContain("A public page for a verify-only receipt");
    expect(v).toContain(
      "Like an action's receipt, a check's receipt takes its place in the daily fingerprint",
    );
    expect(v).not.toContain("comes later");
    expect(src("apps/worker/src/anchor-tree.ts")).toContain("receipt and verification signatures");
    expect(src("apps/api/src/routes/verification-publication.ts")).toContain(
      'requireRole(c, state.session.role, "admin")',
    );
  });

  it("says who confirms for the agency and the codes, as the route does", () => {
    expect(t).toContain(
      "A signed-in person with a place in the agency's account and the approver role or above for that client confirms from the receipt page:",
    );
    expect(t).toContain("An API key cannot confirm.");
    expect(t).toContain(
      "The client confirms through a link e-mailed to it, without signing in to Levyrail.",
    );
    expect(t).not.toMatch(/no account|no sign-up/i);
    const route = src("apps/api/src/routes/confirmations.ts");
    expect(route).toContain('requireRole(c, session.role, "approver")');
    expect(src("apps/api/src/routes/signed-in.ts")).toContain('"wrong_principal_kind"');
    const problems = src("packages/contracts/src/problem.ts");
    for (const code of [
      "not_confirmable",
      "already_confirmed",
      "not_withdrawable",
      "not_agency_member",
    ]) {
      expect(t, code).toContain(code);
      expect(problems, code).toContain(code);
    }
  });
});
