// #2612 (L1-2 follow-up, R7-C15-4): since #2613 the evaluator cannot compare a target path with an
// escaped control character or with escapes that are not valid UTF-8, so the plain text of a rule
// names both (ADR-025 §2.4), and a stored prefix that holds one gets the "by prefix" note.
import { describe, expect, it } from "vitest";
import { type PolicyLine, PolicyDocument, describePolicy } from "../src/api/index.js";

const show = (line: PolicyLine) =>
  line.map((p) => (p.kind === "code" ? `\`${p.value}\`` : p.value)).join("");
const notesOf = (effect: string, prefixes: string[]) => {
  const t = describePolicy(
    PolicyDocument.parse({
      schema: "levyrail.policy.v1",
      default: "REQUIRE_APPROVAL",
      rules: [
        {
          id: "p",
          effect,
          when: { action_type: ["http.request"], target: { url_prefixes: prefixes } },
        },
      ],
    }),
  );
  if (t.kind !== "policy") throw new Error("expected a policy");
  const [r] = t.rules;
  return r === undefined ? [] : [show(r.sentence), ...r.notes.map(show)];
};

const FORMS =
  "a `%` without two hex digits, an escaped control character (`%00` to `%1f`, `%7f`) or " +
  "escapes that are not valid UTF-8, or its path has `//`";

describe("#2612: the two forms #2613 added are named", () => {
  it("an ALLOW rule's note names them", () => {
    const all = notesOf("ALLOW", ["https://a.test/x"]).join("\n");
    expect(all).toContain(`Not allowed this way by a URL entry when `);
    expect(all).toContain(FORMS);
  });

  it("a DENY rule's note names them", () => {
    const all = notesOf("DENY", ["https://a.test/x"]).join("\n");
    expect(all).toContain("Also applies, on any host, when ");
    expect(all).toContain(FORMS);
  });

  it.each([
    ["https://a.test/caf%e9/", "escapes that are not valid UTF-8"],
    ["https://a.test/%c0%ae", "escapes that are not valid UTF-8"],
    ["https://a.test/a%00", "an escaped control character"],
    ["https://a.test/a%7F", "an escaped control character"],
    ["https://a.test/a%1F", "an escaped control character"],
    ["https://a.test/a%1f", "an escaped control character"],
    ["https://a.test/a;b%00", "`;` and an escaped control character"],
    ["https://a.test/a%00%e9", "an escaped control character and escapes that are not valid UTF-8"],
  ])("a stored prefix %s can match no target by prefix: %s", (prefix, form) => {
    const [sentence] = notesOf("DENY", [prefix]);
    expect(sentence).toContain(
      `; no target can match this entry by prefix: this path and every path below it have ${form}, which cannot be compared`,
    );
  });

  it("a plain prefix gets no such note", () => {
    const [sentence] = notesOf("DENY", ["https://a.test/caf%C3%A9/"]);
    expect(sentence).not.toContain("no target can match this entry by prefix");
  });
});
