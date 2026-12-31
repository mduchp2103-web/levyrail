// F14-18 (#2746): the evaluator also cannot compare a target path with an escaped `?`, `#` or `;`, or
// with a segment that starts or ends with a space or ends with a dot (a server may trim or split it).
// The plain text of a rule names these forms (ADR-025 §2.4), and a stored prefix that holds one gets
// the "by prefix" note.
import { describe, expect, it } from "vitest";
import { type PolicyLine, PolicyDocument, describePolicy } from "../src/api/index.js";

const show = (line: PolicyLine) =>
  line.map((p) => (p.kind === "code" ? `\`${p.value}\`` : p.value)).join("");
const linesOf = (effect: string, prefixes: string[]) => {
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

const NEW_FORMS =
  "its path has `//`, an escaped `?`, `#` or `;`, or a segment that starts or ends with a space " +
  "or ends with a dot";
const BY_PREFIX =
  "; no target can match this entry by prefix: this path and every path below it have ";

describe("F14-18: the forms a server may trim or split are named", () => {
  it.each(["ALLOW", "DENY"])("a %s rule's note names them", (effect) => {
    expect(linesOf(effect, ["https://a.test/x"]).join("\n")).toContain(NEW_FORMS);
  });

  it.each([
    ["https://a.test/v1.", "a segment that starts or ends with a space or ends with a dot"],
    ["https://a.test/v1./", "a segment that starts or ends with a space or ends with a dot"],
    ["https://a.test/a%20", "a segment that starts or ends with a space or ends with a dot"],
    ["https://a.test/%20a", "a segment that starts or ends with a space or ends with a dot"],
    ["https://a.test/a%3Fb", "an escaped `?`, `#` or `;`"],
    ["https://a.test/a%23", "an escaped `?`, `#` or `;`"],
    ["https://a.test/a%3b", "an escaped `?`, `#` or `;`"],
  ])("a stored prefix %s can match no target by prefix: %s", (prefix, form) => {
    const [sentence] = linesOf("DENY", [prefix]);
    expect(sentence).toContain(`${BY_PREFIX}${form}, which cannot be compared`);
  });

  it.each(["https://a.test/v1.2/", "https://a.test/a%20b", "https://a.test/a.b/c"])(
    "a prefix %s that a server reads as written gets no such note",
    (prefix) => {
      const [sentence] = linesOf("DENY", [prefix]);
      expect(sentence).not.toContain("no target can match this entry by prefix");
    },
  );
});
