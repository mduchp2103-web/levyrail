import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { PolicyScreen } from "../src/PolicyScreen.js";
import {
  createPolicyApi,
  type PolicyApi,
  type PolicyDocument,
  type PolicyPublishApi,
  type PolicyVersion,
} from "../src/policy.js";

/**
 * R10-F3 (C12, round 3; 8146491570): the policy screen published with `POST /v1/policy/versions`
 * and `{document}` only, so a version published in another tab since this one was read was
 * silently replaced. It now publishes with `PUT /v1/policy` and the version the page shows as
 * `if_version`; `409 policy_version_conflict` is shown as given, and the policy is read again.
 * Two orgs, each with its own version.
 */
afterEach(cleanup);

const DOC: PolicyDocument = {
  schema: "levyrail.policy.v1",
  default: "REQUIRE_APPROVAL",
  rules: [],
};
const held = (version: number | null): PolicyVersion =>
  version === null
    ? { version: null }
    : {
        version,
        document_hash: "b".repeat(64),
        created_at: "2026-12-02T10:00:00.000Z",
        document: DOC,
      };
const OK = { version: 9, document_hash: "c".repeat(64), created_at: "2026-12-28T10:00:00Z" };

describe("R10-F3: the client sends the version it was made from", () => {
  it.each([3, null])("if_version %s: one PUT to /v1/policy, nothing else", async (v) => {
    const calls: [string, string, unknown][] = [];
    const c: ApiClient = {
      request: <T,>(method: string, path: string, body?: unknown) => {
        calls.push([method, path, body]);
        return Promise.resolve(OK as T);
      },
      resetScope: () => undefined,
    };
    await expect(createPolicyApi(c).publishPolicy(DOC, v)).resolves.toEqual(OK);
    expect(calls).toEqual([["PUT", "/v1/policy", { if_version: v, document: DOC }]]);
  });
});

function show(version: number | null, publish: PolicyPublishApi["publishPolicy"]) {
  let reads = 0;
  const api: PolicyApi = {
    getPolicy: () => {
      reads++;
      return Promise.resolve(held(version));
    },
  };
  render(<PolicyScreen api={api} publish={{ publishPolicy: publish }} />);
  return { reads: () => reads };
}
async function publish() {
  await screen.findByRole("button", { name: "Review before publishing" });
  fireEvent.change(screen.getByLabelText(/^Policy document/), {
    target: { value: JSON.stringify(DOC) },
  });
  fireEvent.click(screen.getByRole("button", { name: "Review before publishing" }));
  fireEvent.click(screen.getByRole("button", { name: "Publish this version" }));
}

describe.each([
  ["org A", 3],
  ["org B", 7],
  ["an org with no policy", null],
] as const)("R10-F3, %s: the screen publishes from the version it shows", (_, version) => {
  it("sends that version as if_version", async () => {
    const sent: [unknown, unknown][] = [];
    show(version, (doc: unknown, ifVersion?: number | null) => {
      sent.push([doc, ifVersion]);
      return Promise.resolve(OK);
    });
    await publish();
    await waitFor(() => {
      expect(sent).toEqual([[DOC, version]]);
    });
  });

  it("a conflict is shown as given, and the policy is read again", async () => {
    const page = show(version, () =>
      Promise.reject(
        new ApiProblem({ status: 409, code: "policy_version_conflict", title: "Conflict" }),
      ),
    );
    await publish();
    await screen.findByText(/^Not published: /);
    await waitFor(() => {
      expect(page.reads()).toBeGreaterThanOrEqual(2);
    });
  });
});

/**
 * C12's should-fix on #2735 (8147368395), words C9 8147610563: a conflict never shows the bare
 * code. With the fresh read: the version now active and the one the draft was made from; if that
 * read fails, or the draft was made from no policy, the sentence without numbers.
 */
describe.each([
  ["org A", 3, 4],
  ["org B", 7, 9],
] as const)("R10-F3, %s: a conflict in words", (_, from, now) => {
  const conflict = () =>
    Promise.reject(new ApiProblem({ status: 409, code: "policy_version_conflict", title: "x" }));

  it("with the fresh read: both versions", async () => {
    let reads = 0;
    const api: PolicyApi = {
      getPolicy: () => Promise.resolve(held(reads++ === 0 ? from : now)),
    };
    render(<PolicyScreen api={api} publish={{ publishPolicy: conflict }} />);
    await publish();
    const alert = await screen.findByText(
      `Not published: version ${String(now)} was published while you were editing. Your draft was made from version ${String(from)}. Look at what changed, in Preview, before you publish again.`,
    );
    expect(alert.getAttribute("role")).toBe("alert");
    expect(document.body.textContent).not.toContain("policy_version_conflict");
  });

  it("the fresh read fails: the sentence without numbers", async () => {
    let reads = 0;
    const api: PolicyApi = {
      getPolicy: () =>
        reads++ === 0 ? Promise.resolve(held(from)) : Promise.reject(new TypeError("offline")),
    };
    render(<PolicyScreen api={api} publish={{ publishPolicy: conflict }} />);
    await publish();
    await screen.findByText(
      "Not published: someone else published a new version while you were editing. Reload it and look at what changed before you publish again.",
    );
    expect(document.body.textContent).not.toContain("policy_version_conflict");
  });
});
