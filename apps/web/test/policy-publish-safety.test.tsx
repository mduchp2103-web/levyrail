import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { PolicyScreen } from "../src/PolicyScreen.js";
import type { PolicyApi, PolicyPublishApi, PolicyVersion, PublishedPolicy } from "../src/policy.js";

afterEach(cleanup);

const DOC = { schema: "levyrail.policy.v1", default: "DENY", rules: [{ id: "a", effect: "DENY" }] };
const TEXT = JSON.stringify(DOC);
const HASH = "b".repeat(64);
const OK: PublishedPolicy = { version: 4, document_hash: HASH, created_at: "t" };
const held = (version: number | null, hash = HASH): PolicyVersion =>
  version === null
    ? { version: null }
    : {
        version,
        document_hash: hash,
        created_at: "2026-12-02T10:00:00.000Z",
        document: { schema: "levyrail.policy.v1", default: "DENY", rules: [] },
      };

interface Side {
  readonly api: PolicyApi;
  readonly publish: PolicyPublishApi;
  readonly sent: unknown[];
}
function side(
  publishing: () => Promise<PublishedPolicy>,
  reading: () => Promise<PolicyVersion>,
): Side {
  const sent: unknown[] = [];
  return {
    api: { getPolicy: () => reading() },
    publish: {
      publishPolicy: (doc) => {
        sent.push(doc);
        return publishing();
      },
    },
    sent,
  };
}
const el = (s: Side) => <PolicyScreen api={s.api} publish={s.publish} />;
const body = () => document.body.textContent;
const box = () => screen.getByLabelText<HTMLTextAreaElement>(/^Policy document/);
const type = (text: string) => {
  fireEvent.change(box(), { target: { value: text } });
};
const click = (name: string) => {
  fireEvent.click(screen.getByRole("button", { name }));
};
const publishIt = () => {
  type(TEXT);
  click("Review before publishing");
  click("Publish this version");
};
const MAYBE =
  "It may or may not have been published. Read the policy again before sending anything.";

describe("two tenants (hard rule 16)", () => {
  it("a draft typed for one tenant is gone when the session changes to another", async () => {
    const a = side(
      () => Promise.resolve(OK),
      () => Promise.resolve(held(1)),
    );
    const b = side(
      () => Promise.resolve(OK),
      () => Promise.resolve(held(null)),
    );
    const { rerender } = render(el(a));
    await screen.findByText(/^Version 1/);
    type(TEXT);
    click("Review before publishing");
    rerender(el(b));
    await screen.findByText(/^No policy has been published/);
    expect(box().value).toBe("");
    expect(screen.queryByRole("button", { name: "Publish this version" })).toBeNull();
    expect(a.sent).toEqual([]);
    expect(b.sent).toEqual([]);
  });

  it("an answer to a publish started for the old tenant never shows under the new one", async () => {
    let finish: (v: PublishedPolicy) => void = () => undefined;
    const a = side(
      () => new Promise((resolve) => (finish = resolve)),
      () => Promise.resolve(held(1)),
    );
    const b = side(
      () => Promise.resolve(OK),
      () => Promise.resolve(held(null)),
    );
    const { rerender } = render(el(a));
    await screen.findByText(/^Version 1/);
    publishIt();
    rerender(el(b));
    await screen.findByText(/^No policy has been published/);
    finish(OK);
    await Promise.resolve();
    await Promise.resolve();
    expect(body()).not.toContain("Published:");
    expect(box().value).toBe("");
    expect(b.sent).toEqual([]);
  });

  it("an unknown outcome of the old tenant does not close the new tenant's form", async () => {
    let fail: (e: unknown) => void = () => undefined;
    const a = side(
      () => new Promise((_, reject) => (fail = reject)),
      () => Promise.resolve(held(1)),
    );
    const b = side(
      () => Promise.resolve(OK),
      () => Promise.resolve(held(null)),
    );
    const { rerender } = render(el(a));
    await screen.findByText(/^Version 1/);
    publishIt();
    rerender(el(b));
    await screen.findByText(/^No policy has been published/);
    fail(new TypeError("x"));
    await Promise.resolve();
    await Promise.resolve();
    expect(body()).not.toContain(MAYBE);
    screen.getByRole("button", { name: "Review before publishing" });
  });
});

describe("after an unknown outcome the form stays closed until a read succeeds (hard rule 5)", () => {
  it("a read that fails leaves the alert and no way to send", async () => {
    let reads = 0;
    const s = side(
      () => Promise.reject(new TypeError("x")),
      () => (++reads === 1 ? Promise.resolve(held(1)) : Promise.reject(new TypeError("down"))),
    );
    render(el(s));
    await screen.findByText(/^Version 1/);
    publishIt();
    await screen.findByText(MAYBE);
    click("Read the policy");
    await screen.findByText("Could not read the policy.");
    expect(screen.queryByRole("button", { name: /Publish this version|Review before/ })).toBeNull();
    expect(s.sent).toHaveLength(1);
  });

  it("the read that reopens the form says what it found next to what was there before", async () => {
    let reads = 0;
    const s = side(
      () => Promise.reject(new TypeError("x")),
      () => Promise.resolve(held(++reads === 1 ? 1 : 1)),
    );
    render(el(s));
    await screen.findByText(/^Version 1/);
    publishIt();
    await screen.findByText(MAYBE);
    click("Read the policy");
    await screen.findByText(
      "The policy read back is still version 1: the publish may still land, so read again before sending the same document.",
    );
    expect(box().value).toBe(TEXT); // the text is kept, but the page does not say it was not written
  });

  it("a read that finds a newer version says so", async () => {
    let reads = 0;
    const s = side(
      () => Promise.reject(new TypeError("x")),
      () => Promise.resolve(held(++reads === 1 ? 1 : 2)),
    );
    render(el(s));
    await screen.findByText(/^Version 1/);
    publishIt();
    await screen.findByText(MAYBE);
    click("Read the policy");
    await screen.findByText(
      "The policy read back is now version 2; it was version 1 when you sent.",
    );
  });
});

describe("what the page says about the answer it got", () => {
  it("a 201 whose read fails still says it was published, and the form is not left looking untouched", async () => {
    let reads = 0;
    const s = side(
      () => Promise.resolve(OK),
      () => (++reads === 1 ? Promise.resolve(held(null)) : Promise.reject(new TypeError("down"))),
    );
    render(el(s));
    await screen.findByText(/^No policy has been published/);
    publishIt();
    await screen.findByText("Could not read the policy.");
    expect(body()).toContain("Published: the server answered version 4");
    expect(body()).toContain("The policy could not be read back yet.");
    expect(s.sent).toHaveLength(1);
  });

  it("the same version with another hash is a difference", async () => {
    let done = false;
    const s = side(
      () => {
        done = true;
        return Promise.resolve(OK);
      },
      () => Promise.resolve(done ? held(4, "c".repeat(64)) : held(null)),
    );
    render(el(s));
    await screen.findByText(/^No policy has been published/);
    publishIt();
    await screen.findByText(/^Version 4/);
    expect(body()).toContain("differs from the answer to the publish (version 4)");
    expect(body()).toContain("c".repeat(64));
  });

  it("an earlier 201 is not shown beside a later send", async () => {
    let calls = 0;
    let reads = 0;
    const s = side(
      () => (++calls === 1 ? Promise.resolve(OK) : Promise.reject(new TypeError("x"))),
      () => Promise.resolve(held(++reads <= 2 ? 4 : 5)),
    );
    render(el(s));
    await screen.findByText(/^Version 4/);
    publishIt();
    await screen.findByText(/Published: the server answered version 4/);
    await screen.findByText(/^Version 4/);
    publishIt();
    await screen.findByText(MAYBE);
    expect(body()).not.toContain("Published:");
    click("Read the policy");
    await screen.findByText(/^Version 5/);
    expect(body()).not.toContain("Published:");
  });

  it.each([
    ["a 4xx without a server code (a WAF page)", { status: 403, code: "unknown" }, MAYBE],
    ["a 429", { status: 429, code: "rate_limited" }, "Not published (rate_limited)."],
    ["a 401", { status: 401, code: "unauthorized" }, "Not published (unauthorized)."],
  ])("%s", async (_, problem, expected) => {
    const s = side(
      () => Promise.reject(new ApiProblem(problem)),
      () => Promise.resolve(held(null)),
    );
    render(el(s));
    await screen.findByText(/^No policy has been published/);
    publishIt();
    await waitFor(() => {
      expect(body()).toContain(expected);
    });
    expect(s.sent).toHaveLength(1);
  });

  it("publishing before the policy could be read is not offered, so no sentence guesses what was there", async () => {
    let reads = 0;
    const s = side(
      () => Promise.reject(new TypeError("x")),
      () => (++reads === 1 ? Promise.reject(new TypeError("down")) : Promise.resolve(held(5))),
    );
    render(el(s));
    await screen.findByText("Could not read the policy.");
    type(TEXT);
    const review = screen.getByRole("button", { name: "Review before publishing" });
    expect((review as HTMLButtonElement).disabled).toBe(true);
    expect(body()).toContain("The policy has not been read, so a version cannot be published yet.");
    fireEvent.click(review);
    expect(screen.queryByRole("button", { name: "Publish this version" })).toBeNull();
    expect(s.sent).toEqual([]);
    click("Try again");
    await screen.findByText(/^Version 5/);
    expect(
      (screen.getByRole("button", { name: "Review before publishing" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    expect(body()).not.toContain("cannot be published yet");
  });
});
