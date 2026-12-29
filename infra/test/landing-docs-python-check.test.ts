// /docs-python's example asks for no check, so its comment says the receipt stays self_reported
// and how to ask for a read. The http.request adapter plans a read only when the payload carries a
// `verification` of check `http_check`. Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const page = read("infra/landing/public/docs-python.html")
  .replace(/<[^>]+>/g, "")
  .replace(/&quot;/g, '"')
  .replace(/&#x27;/g, "'");

describe("the Python page's receipt comment", () => {
  it("says the example asks for no check and how to ask for one", () => {
    expect(page).toContain(
      '# self_reported: this payload asks for no check. Add a "verification" (http_check) to have Levyrail read the result.',
    );
    expect(page).not.toContain("until Levyrail's own read passes");
  });

  it("matches the adapter: a read is planned only for a verification with check http_check", () => {
    const adapter = read("packages/actions-core/src/adapters/http-request.ts");
    expect(adapter).toContain("const v = snapshot.payload.verification;");
    expect(adapter).toContain(
      "if (!isObj(v) || v.check !== HTTP_CHECK || httpCheckIneligible(snapshot) !== null) return [];",
    );
    const example = page.slice(
      page.indexOf("client.actions.propose("),
      page.indexOf("except LevyrailError"),
    );
    expect(example).toContain('"type": "http.request"');
    expect(example).not.toContain('"verification"');
  });
});
