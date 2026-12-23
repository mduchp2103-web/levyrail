// Spec §4.20 (ADR-032 R1, the route of #1975): the idempotency key of POST /v1/verifications has no
// space, and a key without actions:read creates a verification but reads it only by a replay.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const spec = readFileSync(new URL("../../docs/api-spec-v1.md", import.meta.url), "utf8");
const section = spec.slice(
  spec.indexOf("### 4.20 "),
  spec.indexOf("\n### ", spec.indexOf("### 4.20 ") + 1),
);
const doc = JSON.parse(
  readFileSync(new URL("../../apps/api/openapi.json", import.meta.url), "utf8"),
) as {
  paths: Record<string, Record<string, { parameters?: { name: string; description?: string }[] }>>;
};

describe("POST /v1/verifications: the idempotency key and the read (spec §4.20)", () => {
  it("says the key is printable ASCII from ! to ~, a space being 400, in the spec and the document", () => {
    expect(section.replace(/\s+/g, " ")).toContain(
      "printable ASCII from `!` to `~`: a space is `400 validation_failed`",
    );
    const header = doc.paths["/v1/verifications"]?.post?.parameters?.find(
      (p) => p.name === "Idempotency-Key",
    );
    expect(header?.description).toContain(
      "On `POST /v1/verifications`, the unquoted key is printable ASCII from `!` to `~`, no space",
    );
  });

  it("says a key without actions:read creates but reads only by sending the same POST again", () => {
    expect(section).toContain("`GET` is `403 forbidden_scope`");
    expect(section).toContain("by sending the same `POST` again");
    expect(section).not.toContain("which every key holds,");
  });
});
