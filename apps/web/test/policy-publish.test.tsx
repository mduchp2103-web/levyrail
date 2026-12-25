import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { PolicyScreen } from "../src/PolicyScreen.js";
import type { PolicyApi, PolicyPublishApi, PolicyVersion, PublishedPolicy } from "../src/policy.js";

afterEach(cleanup);

const DOC = {
  schema: "levyrail.policy.v1",
  default: "REQUIRE_APPROVAL",
  rules: [
    { id: "a", effect: "ALLOW", when: { action_type: ["cms.wordpress.*"] } },
    { id: "b", effect: "DENY" },
    { id: "c", effect: "ALLOW", when: { action_type: ["x.y"] } },
  ],
};
const TEXT = JSON.stringify(DOC);
const OK: PublishedPolicy = { version: 4, document_hash: "b".repeat(64), created_at: "t" };
const held = (version: number, hash = "b".repeat(64)): PolicyVersion => ({
  version,
  document_hash: hash,
  created_at: "2026-12-02T10:00:00.000Z",
  document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
});

function setup(
  publish: (body: unknown) => Promise<PublishedPolicy>,
  read: () => Promise<PolicyVersion> = () => Promise.resolve({ version: null }),
) {
  const sent: unknown[] = [];
  const reads = { n: 0 };
  const api: PolicyApi = {
    getPolicy: () => {
      reads.n++;
      return read();
    },
  };
  const publishApi: PolicyPublishApi = {
    publishPolicy: (doc) => {
      sent.push(doc);
      return publish(doc);
    },
  };
  render(<PolicyScreen api={api} publish={publishApi} />);
  return { sent, reads };
}
const type = (text: string) => {
  fireEvent.change(screen.getByLabelText(/^Policy document/), { target: { value: text } });
};
const review = () => {
  fireEvent.click(screen.getByRole("button", { name: "Review before publishing" }));
};
const send = () => {
  fireEvent.click(screen.getByRole("button", { name: "Publish this version" }));
};
const body = () => document.body.textContent;

describe("publishing a policy version (docs/lev-005/screen-policy.md, PR 2)", () => {
  it("the confirmation counts the rules and the ALLOW ones, and nothing is sent before the click", async () => {
    const { sent } = setup(() => Promise.resolve(OK));
    await screen.findByText(/^No policy has been published/);
    type(TEXT);
    review();
    expect(body()).toContain("3 rules, 2 of them allow without asking (ALLOW)");
    expect(body()).toContain(
      "no approval is needed for an action an ALLOW rule matches, unless a DENY or REQUIRE_APPROVAL rule also matches",
    );
    expect(sent).toEqual([]);
  });

  it("Cancel in the confirmation sends nothing and keeps the text", async () => {
    const { sent } = setup(() => Promise.resolve(OK));
    await screen.findByText(/^No policy has been published/);
    type(TEXT);
    review();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(sent).toEqual([]);
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^Policy document/).value).toBe(TEXT);
  });

  it("text that is not JSON is refused on the page and sends nothing", async () => {
    const { sent } = setup(() => Promise.resolve(OK));
    await screen.findByText(/^No policy has been published/);
    type("{ not json");
    review();
    expect(body()).toContain("That is not valid JSON, so nothing was sent.");
    expect(sent).toEqual([]);
  });

  it("sends the document under `document`, once, and shows the version the server then holds", async () => {
    let published = false;
    const { sent, reads } = setup(
      () => {
        published = true;
        return Promise.resolve(OK);
      },
      () => Promise.resolve(published ? held(4) : { version: null }),
    );
    await screen.findByText(/^No policy has been published/);
    type(TEXT);
    review();
    send();
    await screen.findByText(/^Version 4/);
    expect(sent).toEqual([DOC]);
    expect(reads.n).toBe(2);
    expect(body()).toContain("Published: the server answered version 4");
    expect(body()).not.toContain("differs");
  });

  it("a read-back that differs from the publish answer is shown, never hidden", async () => {
    let published = false;
    setup(
      () => {
        published = true;
        return Promise.resolve(OK);
      },
      () => Promise.resolve(published ? held(5, "c".repeat(64)) : { version: null }),
    );
    await screen.findByText(/^No policy has been published/);
    type(TEXT);
    review();
    send();
    await screen.findByText(/^Version 5/);
    expect(body()).toContain("differs from the answer to the publish (version 4)");
  });

  it("a 422 says it was not published, shows the server's detail and keeps the text", async () => {
    const { sent } = setup(() =>
      Promise.reject(
        new ApiProblem({
          status: 422,
          code: "invalid_policy",
          detail: "an ALLOW rule needs action_type",
        }),
      ),
    );
    await screen.findByText(/^No policy has been published/);
    type(TEXT);
    review();
    send();
    await screen.findByText(/^Not published: the document was refused/);
    expect(body()).toContain("an ALLOW rule needs action_type");
    expect(sent).toHaveLength(1);
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^Policy document/).value).toBe(TEXT);
  });

  it.each([
    ["wrong_principal_kind", 403],
    ["forbidden_scope", 403],
  ])("%s: this account may not publish a policy", async (code, status) => {
    setup(() => Promise.reject(new ApiProblem({ status, code })));
    await screen.findByText(/^No policy has been published/);
    type(TEXT);
    review();
    send();
    await screen.findByText("This account may not publish a policy.");
  });

  it.each([
    ["a network error", new TypeError("Failed to fetch")],
    ["a 500", new ApiProblem({ status: 500, code: "internal" })],
    ["a 502 from a proxy", new ApiProblem({ status: 502, code: "unknown" })],
    ["a 200 that is not JSON", new ApiProblem({ status: 200, code: "invalid_response" })],
  ])(
    "%s: it may or may not have been published, one request in total, only a read is offered",
    async (_, err) => {
      const { sent, reads } = setup(() => Promise.reject(err));
      await screen.findByText(/^No policy has been published/);
      type(TEXT);
      review();
      send();
      await screen.findByText(
        "It may or may not have been published. Read the policy again before sending anything.",
      );
      expect(body()).not.toMatch(/Not published/);
      expect(
        screen.queryByRole("button", { name: /Publish this version|Review before/ }),
      ).toBeNull();
      expect(sent).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Read the policy" }));
      await waitFor(() => {
        expect(reads.n).toBe(2);
      });
      await screen.findByRole("button", { name: "Review before publishing" });
      expect(sent).toHaveLength(1); // nothing was resent
    },
  );

  it("the send button is disabled while the request is in flight, so a second click sends nothing", async () => {
    let finish: (v: PublishedPolicy) => void = () => undefined;
    const { sent } = setup(() => new Promise((resolve) => (finish = resolve)));
    await screen.findByText(/^No policy has been published/);
    type(TEXT);
    review();
    send();
    const button = screen.getByRole("button", { name: "Publish this version" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(sent).toHaveLength(1);
    finish(OK);
    await screen.findByText(/Published: the server answered version 4/);
  });

  it("without a publish api the screen is read-only", async () => {
    const api: PolicyApi = { getPolicy: () => Promise.resolve({ version: null }) };
    render(<PolicyScreen api={api} />);
    await screen.findByText(/^No policy has been published/);
    expect(screen.queryByLabelText(/^Policy document/)).toBeNull();
  });
});
