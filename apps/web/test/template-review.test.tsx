// Policy templates, the review and the save (ADR-026 §2.4, §2.5, AC-S3 to AC-S9). The save route
// (`PUT /v1/policy`, C1) and `describePolicy` (ADR-025, C3) are not on main: both are fakes here, in
// the shapes the ADRs fix. What is pinned: everything is shown before the save; one request per
// click with the version the comparison was read from; a conflict re-reads and never resends; an
// unknown outcome is decided only by version sent + 1 and the hash of the document sent.
// No tenant data: the org comes from the session on every call (rule 2), and no call names one.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import type { PolicyVersion } from "../src/policy.js";
import type { PolicyPreview } from "../src/policy-preview.js";
import {
  documentHash,
  isThisSave,
  type PolicySaveApi,
  type PolicyText,
  rulesThatGoAway,
} from "../src/policy-save.js";
import { TemplateReview } from "../src/TemplateReview.js";

afterEach(cleanup);

const WP = {
  template: {
    id: "wordpress-ask-first.v1",
    current: true,
    title: "For WordPress posts",
    params: ["hosts"],
  },
  params: { hosts: ["blog-a.example.com"] },
  document: {
    schema: "levyrail.policy.v1",
    default: "DENY",
    rules: [
      {
        id: "tpl-wp-ask",
        effect: "REQUIRE_APPROVAL",
        when: { action_type: ["cms.*"], target: { hosts: ["blog-a.example.com"] } },
      },
    ],
  },
} as const;

const doc = (ids: string[]) => ({
  schema: "levyrail.policy.v1",
  default: "REQUIRE_APPROVAL",
  rules: ids.map((id) => ({ id, effect: "DENY" })),
});
const v = (version: number, ids: string[], hash = "0".repeat(64)): PolicyVersion =>
  ({
    version,
    document_hash: hash,
    created_at: "2026-12-16T10:00:00Z",
    document: doc(ids),
  }) as PolicyVersion;
const NONE = { version: null } as PolicyVersion;

/** A stand-in for `describePolicy`: one sentence per rule naming its id as code. */
const describePolicy = (d: unknown): PolicyText => {
  const rules = (d as { rules: { id: string }[] }).rules;
  return {
    kind: "policy",
    summary: [{ kind: "text", value: "The most restrictive matching rule wins." }],
    rules: rules.map((r) => ({
      id: r.id,
      sentence: [
        { kind: "code", value: r.id },
        { kind: "text", value: ": a rule." },
      ],
      notes: [],
    })),
    default: [{ kind: "text", value: "Otherwise: the default." }],
  };
};

const PREVIEW: PolicyPreview = {
  data: [],
  totals: [{ then: "ALLOW", draft: "REQUIRE_APPROVAL", count: 4 }],
  require_approval_net: 4,
  more: false,
};

function setup(opts: {
  reads: PolicyVersion[];
  put?: () => Promise<{ version: number; document_hash: string; created_at: string }>;
  previewResult?: () => Promise<PolicyPreview>;
}) {
  const reads = [...opts.reads];
  const getPolicy = vi.fn(() => {
    const next = reads.length > 1 ? reads.shift() : reads[0];
    return next === undefined ? Promise.reject(new TypeError("network")) : Promise.resolve(next);
  });
  const putPolicy = vi.fn<PolicySaveApi["putPolicy"]>(
    opts.put ??
      (() =>
        Promise.resolve({
          version: 8,
          document_hash: "a".repeat(64),
          created_at: "2026-12-17T00:00:00Z",
        })),
  );
  const previewPolicy = vi.fn(opts.previewResult ?? (() => Promise.resolve(PREVIEW)));
  render(
    <TemplateReview
      rendered={WP}
      policy={{ getPolicy }}
      save={{ putPolicy }}
      preview={{ previewPolicy }}
      describe={describePolicy}
      onBack={() => undefined}
    />,
  );
  return { getPolicy, putPolicy, previewPolicy };
}
const saveButton = () => screen.findByRole("button", { name: "Save as the new policy" });
const text = () => document.body.textContent;
const problem = (status: number, code: string, title?: string) =>
  new ApiProblem({ status, code, ...(title === undefined ? {} : { title }) });

describe("template review: shown before any save (AC-S3)", () => {
  it("the new text, the current text, the rules that go away and the 30-day preview", async () => {
    const { previewPolicy } = setup({ reads: [v(7, ["no-shop", "ask-cms"])] });
    await saveButton();
    await vi.waitFor(() => {
      expect(text()).toContain("Change in actions that wait for a person: 4");
    });
    expect(text()).toContain("tpl-wp-ask: a rule.");
    expect(text()).toContain("Now: version 7");
    expect(text()).toContain("no-shop: a rule.");
    expect(text()).toContain("These rules of version 7 go away:");
    expect(screen.getAllByRole("listitem").map((l) => l.textContent)).toEqual(
      expect.arrayContaining(["no-shop", "ask-cms"]),
    );
    expect(text()).toContain("4 actions: allowed then, would ask a person under the new policy");
    expect(text()).toContain("Every other kind of action is denied.");
    expect(text()).toContain("applies to new actions only");
    expect(previewPolicy).toHaveBeenCalledWith(WP.document, 30);
  });

  it("no policy yet: said, and no rules go away", async () => {
    setup({ reads: [NONE] });
    await saveButton();
    expect(text()).toContain("No policy yet: every action waits for a person.");
    expect(text()).toContain("No rules go away.");
  });

  it.each([
    [
      "422 invalid_policy",
      problem(422, "invalid_policy", "The policy is not valid"),
      "The preview was refused: The policy is not valid (422).",
    ],
    [
      "403 session_required",
      problem(403, "session_required"),
      "The preview was refused: session_required (403).",
    ],
    ["a failed read", new TypeError("network"), "The preview could not be read."],
  ])(
    "a preview refused by %s is said as such, never as nothing changing",
    async (_c, err, words) => {
      setup({ reads: [v(7, [])], previewResult: () => Promise.reject(err) });
      await saveButton();
      await vi.waitFor(() => {
        expect(text()).toContain(words);
      });
      expect(text()).not.toContain("Change in actions that wait for a person");
    },
  );

  it("the current policy cannot be read: nothing can be saved", async () => {
    setup({ reads: [] });
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Save as the new policy" })).toBeNull();
  });
});

describe("template review: the save (AC-S4, S7, S8)", () => {
  it.each([
    ["version 7", v(7, ["a"]), 7],
    ["no policy", NONE, null],
  ])(
    "%s: PUT with if_version from the comparison, the catalog's document, once",
    async (_c, read, ifVersion) => {
      const { putPolicy } = setup({ reads: [read] });
      const button = await saveButton();
      fireEvent.click(button);
      fireEvent.click(button);
      await screen.findByText(/Saved as version 8/);
      expect(putPolicy).toHaveBeenCalledTimes(1);
      expect(putPolicy).toHaveBeenCalledWith(ifVersion, WP.document);
      expect(putPolicy.mock.calls[0]?.[1]).toBe(WP.document);
      expect(text()).toContain(
        "Saved as version 8. It applies to new actions only; actions already decided keep their version.",
      );
      expect(document.activeElement?.textContent).toContain("Saved as version 8");
    },
  );

  it.each([
    ["403", problem(403, "insufficient_role", "Your role cannot do this")],
    ["422", problem(422, "invalid_policy", "The policy is not valid")],
    ["429", problem(429, "rate_limited", "Too many requests")],
  ])("a %s refusal is shown as given, nothing said to be saved", async (_c, err) => {
    const { putPolicy, getPolicy } = setup({ reads: [v(7, [])], put: () => Promise.reject(err) });
    fireEvent.click(await saveButton());
    await screen.findByText(new RegExp(`Not saved: ${err.problem.title ?? ""}`));
    expect(text()).not.toContain("Saved as version");
    expect(putPolicy).toHaveBeenCalledTimes(1);
    expect(getPolicy).toHaveBeenCalledTimes(1);
  });
});

describe("template review: conflict and unknown outcome (AC-S5, S6)", () => {
  it("409 policy_version_conflict: said, re-read, the new comparison, never resent", async () => {
    const { putPolicy, getPolicy } = setup({
      reads: [v(7, ["a"]), v(9, ["b"])],
      put: () => Promise.reject(problem(409, "policy_version_conflict")),
    });
    fireEvent.click(await saveButton());
    await screen.findByText("The policy changed since you opened this. Nothing was saved.");
    await vi.waitFor(() => {
      expect(text()).toContain("Now: version 9");
    });
    expect(getPolicy).toHaveBeenCalledTimes(2);
    expect(putPolicy).toHaveBeenCalledTimes(1);
    fireEvent.click(await saveButton());
    await vi.waitFor(() => {
      expect(putPolicy).toHaveBeenCalledTimes(2);
    });
    expect(putPolicy.mock.calls[1]?.[0]).toBe(9);
  });

  it("409 session_changed is a change of session, never a policy conflict", async () => {
    setup({
      reads: [v(7, [])],
      put: () => Promise.reject(problem(409, "session_changed", "Your session changed")),
    });
    fireEvent.click(await saveButton());
    await screen.findByText(/Your session changed/);
    expect(text()).not.toContain("The policy changed since you opened this");
  });

  it("unknown outcome, the read is version sent + 1 with the hash sent: saved", async () => {
    const hash = await documentHash(WP.document);
    const { putPolicy } = setup({
      reads: [v(7, ["a"]), v(8, ["tpl-wp-ask"], hash)],
      put: () => Promise.reject(new TypeError("network")),
    });
    fireEvent.click(await saveButton());
    await screen.findByText(/Saved as version 8/);
    expect(putPolicy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the right version, another hash", () => v(8, ["x"], "f".repeat(64))],
    [
      "the hash sent, but two versions on",
      async () => v(9, ["x"], await documentHash(WP.document)),
    ],
  ])("unknown outcome, %s: not saved or another change came after", async (_c, after) => {
    const { putPolicy } = setup({
      reads: [v(7, ["a"]), await after()],
      put: () => Promise.reject(problem(503, "unavailable")),
    });
    fireEvent.click(await saveButton());
    await screen.findByText(
      "Not saved, or another change came after. The current policy is shown below.",
    );
    expect(text()).not.toContain("Saved as version");
    expect(putPolicy).toHaveBeenCalledTimes(1);
  });

  it("unknown outcome and the read fails too: not known, nothing resent", async () => {
    const getPolicy = vi.fn<() => Promise<PolicyVersion>>();
    getPolicy.mockResolvedValueOnce(v(7, [])).mockRejectedValue(new TypeError("network"));
    const putPolicy = vi.fn<PolicySaveApi["putPolicy"]>(() =>
      Promise.reject(new TypeError("network")),
    );
    render(
      <TemplateReview
        rendered={WP}
        policy={{ getPolicy }}
        save={{ putPolicy }}
        preview={{ previewPolicy: () => Promise.resolve(PREVIEW) }}
        describe={describePolicy}
        onBack={() => undefined}
      />,
    );
    fireEvent.click(await saveButton());
    await screen.findByText(/It is not known whether this was saved/);
    expect(putPolicy).toHaveBeenCalledTimes(1);
    await act(() => Promise.resolve());
  });
});

describe("template review: the helpers", () => {
  it("rulesThatGoAway names only ids that disappear", () => {
    expect(rulesThatGoAway(v(3, ["a", "b", "c"]), doc(["b", "d"]))).toEqual(["a", "c"]);
    expect(rulesThatGoAway(NONE, doc(["a"]))).toEqual([]);
  });
  it("isThisSave: version sent + 1 (null → 1) and the hash, both", () => {
    expect(isThisSave(v(1, [], "h"), null, "h")).toBe(true);
    expect(isThisSave(v(8, [], "h"), 7, "h")).toBe(true);
    expect(isThisSave(v(8, [], "h"), 7, "g")).toBe(false);
    expect(isThisSave(v(9, [], "h"), 7, "h")).toBe(false);
    expect(isThisSave(NONE, null, "h")).toBe(false);
  });
  it("documentHash is SHA-256 of the JCS form, key order ignored", async () => {
    expect(await documentHash({ b: 1, a: [1, "x"] })).toBe(
      await documentHash({ a: [1, "x"], b: 1 }),
    );
    // SHA-256 of `{"a":1}`
    expect(await documentHash({ a: 1 })).toBe(
      "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862",
    );
  });
});

/** Answers each read with the next version, then keeps answering with the last. */
const inTurn = (reads: PolicyVersion[]) => () => {
  const next = reads.length > 1 ? reads.shift() : reads[0];
  return next === undefined ? Promise.reject(new TypeError("none")) : Promise.resolve(next);
};

describe("template review: independent review fixes at 7c8b41b", () => {
  const props = (over: Partial<Parameters<typeof TemplateReview>[0]> = {}) => ({
    rendered: WP,
    policy: { getPolicy: () => Promise.resolve(v(7, ["a"])) },
    save: {
      putPolicy: vi.fn<PolicySaveApi["putPolicy"]>(() =>
        Promise.resolve({ version: 8, document_hash: "a".repeat(64), created_at: "x" }),
      ),
    },
    preview: { previewPolicy: () => Promise.resolve(PREVIEW) },
    describe: describePolicy,
    onBack: () => undefined,
    ...over,
  });

  it("under StrictMode the review is reached", async () => {
    render(
      <StrictMode>
        <TemplateReview {...props()} />
      </StrictMode>,
    );
    expect(await saveButton()).toBeTruthy();
  });

  it("no save before the preview has answered (AC-S3)", async () => {
    let answer: (p: PolicyPreview) => void = () => undefined;
    render(
      <TemplateReview
        {...props({
          preview: {
            previewPolicy: () =>
              new Promise<PolicyPreview>((r) => {
                answer = r;
              }),
          },
        })}
      />,
    );
    const button = await saveButton();
    expect(button.hasAttribute("disabled")).toBe(true);
    await act(() => {
      answer(PREVIEW);
      return Promise.resolve();
    });
    expect(button.hasAttribute("disabled")).toBe(false);
  });

  it("new inputs while a save is in flight: no second PUT until it settles", async () => {
    let settle: () => void = () => undefined;
    const putPolicy = vi.fn<PolicySaveApi["putPolicy"]>(
      () =>
        new Promise((r) => {
          settle = () => {
            r({ version: 8, document_hash: "a".repeat(64), created_at: "x" });
          };
        }),
    );
    const first = props({ save: { putPolicy } });
    const { rerender } = render(<TemplateReview {...first} />);
    fireEvent.click(await saveButton());
    await vi.waitFor(() => {
      expect(putPolicy).toHaveBeenCalledTimes(1);
    });
    rerender(
      <TemplateReview {...first} policy={{ getPolicy: () => Promise.resolve(v(8, ["a"])) }} />,
    );
    const again = await screen.findByRole("button", { name: "Saving…" });
    fireEvent.click(again);
    expect(putPolicy).toHaveBeenCalledTimes(1);
    await act(() => {
      settle();
      return Promise.resolve();
    });
    expect(putPolicy).toHaveBeenCalledTimes(1);
    expect(text()).not.toContain("Saved as version 8");
  });

  it("a document that cannot be hashed: not sent, said", async () => {
    const putPolicy = vi.fn<PolicySaveApi["putPolicy"]>();
    const p = props({
      rendered: { ...WP, document: { ...WP.document, n: 1n } },
      save: { putPolicy },
    });
    render(<TemplateReview {...p} />);
    fireEvent.click(await saveButton());
    await screen.findByText(/Not sent: this browser could not prepare the document/);
    expect(putPolicy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Back to the templates" })).toBeTruthy();
  });

  it("a conflict: focus on the notice above the new comparison (AC-S9)", async () => {
    const reads = [v(7, ["a"]), v(9, ["b"])];
    render(
      <TemplateReview
        {...props({
          policy: {
            getPolicy: inTurn(reads),
          },
          save: { putPolicy: () => Promise.reject(problem(409, "policy_version_conflict")) },
        })}
      />,
    );
    fireEvent.click(await saveButton());
    const notice = await screen.findByText(
      "The policy changed since you opened this. Nothing was saved.",
    );
    await vi.waitFor(() => {
      expect(document.activeElement?.outerHTML).toBe(notice.outerHTML);
    });
  });

  it("no policy, unknown outcome, version 1 with the hash sent: saved", async () => {
    const hash = await documentHash(WP.document);
    const reads = [NONE, v(1, ["tpl-wp-ask"], hash)];
    render(
      <TemplateReview
        {...props({
          policy: {
            getPolicy: inTurn(reads),
          },
          save: { putPolicy: () => Promise.reject(new TypeError("network")) },
        })}
      />,
    );
    fireEvent.click(await saveButton());
    await screen.findByText(/Saved as version 1\./);
  });

  it("documentHash equals the server's jcsSha256 on a template document with non-ASCII text", async () => {
    // Pinned from packages/contracts/src/jcs.ts (jcsSha256) on this exact document.
    expect(
      await documentHash({
        schema: "levyrail.policy.v1",
        default: "DENY",
        rules: [
          {
            id: "tpl-wp-ask",
            effect: "REQUIRE_APPROVAL",
            when: { target: { hosts: ["blog-a.example.com"] }, action_type: ["cms.*"] },
          },
        ],
        note: "zażółć €",
      }),
    ).toBe("a49b9ba1fa7025e35c31537c15c5fe1c547afe529ab9f5a5a6efe1421bff560e");
  });

  it("a failed read of the policy: Try again reads it again and reaches the review", async () => {
    const getPolicy = vi.fn<() => Promise<PolicyVersion>>();
    getPolicy.mockRejectedValueOnce(new TypeError("network")).mockResolvedValue(v(7, ["a"]));
    render(<TemplateReview {...props({ policy: { getPolicy } })} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not read the current policy");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await saveButton()).toBeTruthy();
    expect(getPolicy).toHaveBeenCalledTimes(2);
  });
});
