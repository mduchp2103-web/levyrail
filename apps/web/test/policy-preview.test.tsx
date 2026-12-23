import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import { FAKE_NOTICE, createFakeClient } from "../src/dev/fake-client.js";
import { PolicyPreview } from "../src/PolicyPreview.js";
import type { PolicyVersion } from "../src/policy.js";
import type { PolicyPreview as Preview, PolicyPreviewApi } from "../src/policy-preview.js";
import { createPolicyPreviewApi } from "../src/policy-preview.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

const ID_1 = "00000000-0000-4000-8000-000000000001";
const ID_2 = "00000000-0000-4000-8000-000000000002";

const answer = (over: Partial<Preview> = {}): Preview => ({
  data: [
    {
      action_id: ID_1,
      type: "http.request",
      created_at: "2026-12-08T09:00:00.000Z",
      sandbox: false,
      decision_then: "ALLOW",
      decision_draft: "REQUIRE_APPROVAL",
      matched_rule_ids: ["ask-first"],
    },
    {
      action_id: ID_2,
      type: "payment.send",
      created_at: "2026-12-07T09:00:00.000Z",
      sandbox: false,
      decision_then: "REQUIRE_APPROVAL",
      decision_draft: "unreadable",
      matched_rule_ids: [],
    },
  ],
  totals: [
    { then: "ALLOW", draft: "REQUIRE_APPROVAL", count: 1 },
    { then: "REQUIRE_APPROVAL", draft: "unreadable", count: 1 },
  ],
  require_approval_net: 0,
  more: false,
  ...over,
});

const typeDoc = (text: string) => {
  fireEvent.change(screen.getByLabelText(/^Draft policy/), { target: { value: text } });
};
const run = () => fireEvent.click(screen.getByRole("button", { name: "Run preview" }));
const DOC = '{"schema":"levyrail.policy.v1","default":"DENY","rules":[]}';

describe("the policy preview screen", () => {
  it("sends nothing for text that is not JSON", () => {
    const previewPolicy = vi.fn();
    render(<PolicyPreview api={{ previewPolicy }} />);
    typeDoc("{not json");
    run();
    expect(screen.getByRole("alert").textContent).toBe(
      "That is not valid JSON, so nothing was sent.",
    );
    expect(previewPolicy).not.toHaveBeenCalled();
  });

  it("sends the parsed document with the chosen period, once per click", async () => {
    const previewPolicy = vi.fn().mockResolvedValue(answer());
    render(<PolicyPreview api={{ previewPolicy }} />);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Run preview" }).disabled).toBe(
      true,
    );
    typeDoc(DOC);
    fireEvent.change(screen.getByLabelText(/^Look back/), { target: { value: "30" } });
    run();
    await screen.findByRole("region", { name: "Preview of the last 30 days" });
    expect(previewPolicy).toHaveBeenCalledTimes(1);
    expect(previewPolicy).toHaveBeenCalledWith(JSON.parse(DOC), 30);
  });

  it("keeps 'decided then' and 'under the draft' apart, in the totals and in each row", async () => {
    render(<PolicyPreview api={{ previewPolicy: () => Promise.resolve(answer()) }} />);
    typeDoc(DOC);
    run();
    const totals = await screen.findByRole("table", { name: "Changes by decision" });
    const first = within(totals).getAllByRole("row")[1];
    expect(first?.textContent).toBe("AllowNeeds approval1");
    const rows = within(screen.getByRole("table", { name: "Actions" })).getAllByRole("row");
    expect(rows[1]?.textContent).toBe(
      "2026-12-08T09:00:00.000Zhttp.requestAllowNeeds approvalask-first",
    );
    // An action the draft cannot read is shown as unreadable, never dropped.
    expect(rows[2]?.textContent).toBe(
      "2026-12-07T09:00:00.000Zpayment.sendNeeds approvalUnreadablenone",
    );
  });

  it("says the net change in words that cannot be read backwards", async () => {
    const api = (change: number): PolicyPreviewApi => ({
      previewPolicy: () => Promise.resolve(answer({ require_approval_net: change })),
    });
    const { rerender } = render(<PolicyPreview api={api(3)} />);
    typeDoc(DOC);
    run();
    await screen.findByText(
      /3 more actions would need approval under the draft than under the policy that decided them/,
    );
    rerender(<PolicyPreview api={api(-1)} />);
    typeDoc(DOC);
    run();
    await screen.findByText(
      /1 fewer action would need approval under the draft than under the policy that decided them/,
    );
    rerender(<PolicyPreview api={api(0)} />);
    typeDoc(DOC);
    run();
    await screen.findByText(/would not change/);
  });

  it("states that it is a preview, and that more actions exist beyond the rows shown", async () => {
    render(
      <PolicyPreview api={{ previewPolicy: () => Promise.resolve(answer({ more: true })) }} />,
    );
    expect(document.body.textContent).toContain(
      "A preview. It changes nothing and does not predict what agents will propose next.",
    );
    typeDoc(DOC);
    run();
    await screen.findByText(/More actions exist in this period than the 500 shown/);
  });

  it("says so when there are no actions", async () => {
    render(
      <PolicyPreview
        api={{
          previewPolicy: () =>
            Promise.resolve(answer({ data: [], totals: [], require_approval_net: 0 })),
        }}
      />,
    );
    typeDoc(DOC);
    run();
    await screen.findByText("No actions in the last 7 days, so there is nothing to compare.");
  });

  it("shows the server's words for a refused draft and keeps the text", async () => {
    const previewPolicy = vi
      .fn()
      .mockRejectedValue(
        new ApiProblem({ status: 422, code: "invalid_policy", detail: "bad rule" }),
      );
    render(<PolicyPreview api={{ previewPolicy }} />);
    typeDoc(DOC);
    run();
    await screen.findByText("The draft was refused: bad rule");
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^Draft policy/).value).toBe(DOC);
    expect(screen.queryByRole("region", { name: /^Preview of the last/ })).toBeNull();
  });

  it("does not claim a result for an answer it cannot read", async () => {
    const client = {
      request: () => Promise.resolve({ data: "nope" } as never),
      resetScope: () => undefined,
    };
    render(<PolicyPreview api={createPolicyPreviewApi(client)} />);
    typeDoc(DOC);
    run();
    await screen.findByText("The preview could not be run (invalid_response).");
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("drops a late answer that belongs to an earlier api (another session)", async () => {
    let release: (p: Preview) => void = () => undefined;
    const slow: PolicyPreviewApi = {
      previewPolicy: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    };
    const { rerender } = render(<PolicyPreview api={slow} />);
    typeDoc(DOC);
    run();
    await screen.findByText("Running the preview…");
    rerender(<PolicyPreview api={{ previewPolicy: () => Promise.reject(new Error("unused")) }} />);
    await act(async () => {
      release(answer());
      await Promise.resolve();
    });
    expect(screen.queryByRole("region", { name: /^Preview of the last/ })).toBeNull();
    expect(screen.queryByText("Running the preview…")).toBeNull();
  });
});

describe("the preview screen, what it holds still and what it clears", () => {
  it("locks the text, the period and the button while a preview runs", async () => {
    const pending = new Promise<Preview>(() => undefined);
    render(<PolicyPreview api={{ previewPolicy: () => pending }} />);
    typeDoc(DOC);
    run();
    await screen.findByText("Running the preview…");
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^Draft policy/).disabled).toBe(true);
    expect(screen.getByLabelText<HTMLSelectElement>(/^Look back/).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Run preview" }).disabled).toBe(
      true,
    );
  });

  it("removes the result when the text or the period changes, so it never sits beside other input", async () => {
    render(<PolicyPreview api={{ previewPolicy: () => Promise.resolve(answer()) }} />);
    typeDoc(DOC);
    run();
    await screen.findByRole("region", { name: /^Preview of the last 7 days/ });
    typeDoc(`${DOC} `);
    expect(screen.queryByRole("region", { name: /^Preview of the last/ })).toBeNull();
    run();
    await screen.findByRole("region", { name: /^Preview of the last 7 days/ });
    fireEvent.change(screen.getByLabelText(/^Look back/), { target: { value: "30" } });
    expect(screen.queryByRole("region", { name: /^Preview of the last/ })).toBeNull();
  });

  it("removes the result when the next click sends nothing (text that is not a JSON object)", async () => {
    const previewPolicy = vi.fn().mockResolvedValue(answer());
    render(<PolicyPreview api={{ previewPolicy }} />);
    typeDoc(DOC);
    run();
    await screen.findByRole("region", { name: /^Preview of the last 7 days/ });
    for (const bad of ["{not json", "[]", "null", "5", '"x"']) {
      typeDoc(bad);
      run();
      expect(screen.queryByRole("region", { name: /^Preview of the last/ })).toBeNull();
      expect(screen.getByRole("alert").textContent).toMatch(/so nothing was sent\.$/);
    }
    expect(previewPolicy).toHaveBeenCalledTimes(1);
  });

  it("says that a time-window edge can differ by a few milliseconds", () => {
    render(<PolicyPreview api={{ previewPolicy: () => Promise.resolve(answer()) }} />);
    expect(document.body.textContent).toContain(
      "Each action is decided again as of the time it was created; a rule with a time window can differ by a few milliseconds at its edge.",
    );
  });
});

describe("the preview through the whole app over the fake", () => {
  it("is reached from the policy screen and runs a draft", async () => {
    window.history.replaceState(null, "", "/policies");
    render(
      <Root
        client={createFakeClient()}
        notice={FAKE_NOTICE}
        humanCheck={() => Promise.reject(new Error("unused"))}
      />,
    );
    fireEvent.click(
      await screen.findByRole("link", { name: "Preview a draft on your past actions" }),
    );
    typeDoc(
      JSON.stringify({
        schema: "levyrail.policy.v1",
        default: "REQUIRE_APPROVAL",
        rules: [{ id: "no-payments", effect: "DENY" }],
      }),
    );
    run();
    await screen.findByText(/1 fewer action would need approval under the draft/);
    expect(window.location.pathname).toBe("/policies/preview");
  });
});

describe("the preview screen, 'Use the current policy'", () => {
  const CURRENT: PolicyVersion = {
    version: 3,
    document_hash: "c".repeat(64),
    created_at: "2026-12-01T10:00:00.000Z",
    document: {
      schema: "levyrail.policy.v1",
      default: "REQUIRE_APPROVAL",
      rules: [{ id: "no-payments", effect: "DENY", when: { action_type: ["payment.*"] } }],
    },
  };
  const base: PolicyPreviewApi = { previewPolicy: () => Promise.resolve(answer()) };
  const useCurrent = () =>
    fireEvent.click(screen.getByRole("button", { name: "Use the current policy" }));
  const box = () => screen.getByLabelText<HTMLTextAreaElement>(/^Draft policy/);

  it("offers the button only when the api can read the policy", () => {
    const { rerender } = render(<PolicyPreview api={base} />);
    expect(screen.queryByRole("button", { name: "Use the current policy" })).toBeNull();
    rerender(<PolicyPreview api={{ ...base, getPolicy: () => Promise.resolve(CURRENT) }} />);
    expect(screen.getByRole("button", { name: "Use the current policy" })).toBeTruthy();
  });

  it("puts the current document in the box as JSON", async () => {
    render(<PolicyPreview api={{ ...base, getPolicy: () => Promise.resolve(CURRENT) }} />);
    useCurrent();
    await vi.waitFor(() => {
      expect(JSON.parse(box().value)).toEqual(CURRENT.document);
    });
  });

  it("removes a result that was run on other text", async () => {
    render(<PolicyPreview api={{ ...base, getPolicy: () => Promise.resolve(CURRENT) }} />);
    typeDoc(DOC);
    run();
    await screen.findByRole("region", { name: /^Preview of the last 7 days/ });
    useCurrent();
    await vi.waitFor(() => {
      expect(JSON.parse(box().value)).toEqual(CURRENT.document);
    });
    expect(screen.queryByRole("region", { name: /^Preview of the last/ })).toBeNull();
  });

  it("says so when no policy was ever published, and leaves the text alone", async () => {
    const none = {
      version: null,
      document_hash: "",
      created_at: "",
      document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
    };
    render(<PolicyPreview api={{ ...base, getPolicy: () => Promise.resolve(none as never) }} />);
    typeDoc("mine");
    useCurrent();
    await screen.findByText("No policy has been published yet, so there is nothing to copy.");
    expect(box().value).toBe("mine");
  });

  it("says so when the policy cannot be read, and leaves the text alone", async () => {
    render(<PolicyPreview api={{ ...base, getPolicy: () => Promise.reject(new Error("down")) }} />);
    typeDoc("mine");
    useCurrent();
    await screen.findByText("The current policy could not be read.");
    expect(box().value).toBe("mine");
  });

  it("never overwrites what the person typed while the policy was being read", async () => {
    let release: (p: PolicyVersion) => void = () => undefined;
    const slow = {
      ...base,
      getPolicy: () =>
        new Promise<PolicyVersion>((resolve) => {
          release = resolve;
        }),
    };
    render(<PolicyPreview api={slow} />);
    useCurrent();
    typeDoc("typed meanwhile");
    await act(async () => {
      release(CURRENT);
      await Promise.resolve();
    });
    expect(box().value).toBe("typed meanwhile");
  });

  it("drops an answer that belongs to an earlier api (another session)", async () => {
    let release: (p: PolicyVersion) => void = () => undefined;
    const slow = {
      ...base,
      getPolicy: () =>
        new Promise<PolicyVersion>((resolve) => {
          release = resolve;
        }),
    };
    const { rerender } = render(<PolicyPreview api={slow} />);
    useCurrent();
    rerender(<PolicyPreview api={{ ...base, getPolicy: () => Promise.resolve(CURRENT) }} />);
    await act(async () => {
      release(CURRENT);
      await Promise.resolve();
    });
    expect(box().value).toBe("");
  });

  const deferred = () => {
    let resolve: (p: PolicyVersion) => void = () => undefined;
    let reject: (e: unknown) => void = () => undefined;
    const promise = new Promise<PolicyVersion>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  it("a late failure after the person typed shows no notice beside their text", async () => {
    const d = deferred();
    render(<PolicyPreview api={{ ...base, getPolicy: () => d.promise }} />);
    useCurrent();
    typeDoc("typed meanwhile");
    await act(async () => {
      d.reject(new Error("down"));
      await Promise.resolve();
    });
    expect(screen.queryByText("The current policy could not be read.")).toBeNull();
    expect(box().value).toBe("typed meanwhile");
  });

  it("a late 'no policy' answer after the person typed shows no notice either", async () => {
    const d = deferred();
    render(<PolicyPreview api={{ ...base, getPolicy: () => d.promise }} />);
    useCurrent();
    typeDoc("typed meanwhile");
    await act(async () => {
      d.resolve({ version: null });
      await Promise.resolve();
    });
    expect(screen.queryByText(/No policy has been published yet/)).toBeNull();
    expect(box().value).toBe("typed meanwhile");
  });

  it("a period change while reading does not lose the read", async () => {
    const d = deferred();
    render(<PolicyPreview api={{ ...base, getPolicy: () => d.promise }} />);
    useCurrent();
    fireEvent.change(screen.getByLabelText(/^Look back/), { target: { value: "30" } });
    await act(async () => {
      d.resolve(CURRENT);
      await Promise.resolve();
    });
    expect(JSON.parse(box().value)).toEqual(CURRENT.document);
    expect(screen.getByLabelText<HTMLSelectElement>(/^Look back/).value).toBe("30");
  });

  it("a preview run while reading is not followed by the read overwriting the text it used", async () => {
    const d = deferred();
    render(<PolicyPreview api={{ ...base, getPolicy: () => d.promise }} />);
    typeDoc(DOC);
    useCurrent();
    run();
    await screen.findByRole("region", { name: /^Preview of the last 7 days/ });
    await act(async () => {
      d.resolve(CURRENT);
      await Promise.resolve();
    });
    expect(box().value).toBe(DOC);
    expect(screen.getByRole("region", { name: /^Preview of the last 7 days/ })).toBeTruthy();
  });

  it("says it is reading, then which version is in the box (announced as a status)", async () => {
    const d = deferred();
    render(<PolicyPreview api={{ ...base, getPolicy: () => d.promise }} />);
    useCurrent();
    expect(screen.getByRole("status").textContent).toBe("Reading the current policy…");
    await act(async () => {
      d.resolve(CURRENT);
      await Promise.resolve();
    });
    expect(screen.getByRole("status").textContent).toBe("Version 3 is in the draft box.");
    typeDoc("changed");
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("keeps a result that is still right when the policy cannot be read", async () => {
    render(<PolicyPreview api={{ ...base, getPolicy: () => Promise.reject(new Error("down")) }} />);
    typeDoc(DOC);
    run();
    await screen.findByRole("region", { name: /^Preview of the last 7 days/ });
    useCurrent();
    await screen.findByText("The current policy could not be read.");
    expect(screen.getByRole("region", { name: /^Preview of the last 7 days/ })).toBeTruthy();
  });

  it("works through the whole app over the fake: fill, run", async () => {
    window.history.replaceState(null, "", "/policies/preview");
    render(
      <Root
        client={createFakeClient()}
        notice={FAKE_NOTICE}
        humanCheck={() => Promise.reject(new Error("unused"))}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Use the current policy" }));
    await vi.waitFor(
      () => {
        expect(box().value).toContain("no-payments");
      },
      { timeout: 5000 },
    );
    run();
    await screen.findByRole("region", { name: /^Preview of the last 7 days/ });
  });
});
