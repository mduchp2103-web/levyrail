import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PolicyScreen } from "../src/PolicyScreen.js";
import type { PolicyApi, PolicyPublishApi, PublishedPolicy } from "../src/policy.js";

/** C5 walk 9 on Publish a new version: W9-9 (focus), W9-6 (width) and the same-tick double click. */
afterEach(cleanup);

const OK: PublishedPolicy = { version: 4, document_hash: "b".repeat(64), created_at: "t" };
const TEXT = JSON.stringify({
  schema: "levyrail.policy.v1",
  default: "REQUIRE_APPROVAL",
  rules: [],
});

function setup(publish: () => Promise<PublishedPolicy> = () => Promise.resolve(OK)) {
  const sent: unknown[] = [];
  const api: PolicyApi = { getPolicy: () => Promise.resolve({ version: null }) };
  const publishApi: PolicyPublishApi = {
    publishPolicy: (doc) => {
      sent.push(doc);
      return publish();
    },
  };
  render(<PolicyScreen api={api} publish={publishApi} />);
  return sent;
}
const type = (text: string) => {
  fireEvent.change(screen.getByLabelText(/^Policy document/), { target: { value: text } });
};
const review = () => {
  fireEvent.click(screen.getByRole("button", { name: "Review before publishing" }));
};

describe("W9-9: a draft that is not JSON says so where the focus is", () => {
  it("the notice takes the focus, and again on a second try", async () => {
    setup();
    await screen.findByText(/^No policy has been published/);
    type("{ not json");
    review();
    const notice = screen.getByRole("alert");
    expect(notice.textContent).toBe("That is not valid JSON, so nothing was sent.");
    expect(document.activeElement).toBe(notice);
    screen.getByRole("button", { name: "Review before publishing" }).focus();
    review();
    expect(document.activeElement).toBe(screen.getByRole("alert"));
  });
});

describe("W9-6: the document field takes the whole width", () => {
  it("its label is the block of Preview's draft, whose field is 100% wide", async () => {
    setup();
    await screen.findByText(/^No policy has been published/);
    const field = screen.getByLabelText(/^Policy document/);
    expect(field.closest("label")?.className).toBe("policy-preview-draft");
    const css = readFileSync(join(import.meta.dirname, "..", "src", "policy-preview.css"), "utf8");
    expect(css).toMatch(/\.policy-preview-draft > textarea \{[^}]*width: 100%;/);
  });
});

describe("one confirmation sends one request", () => {
  it("two clicks in the same tick send the document once", async () => {
    const sent = setup(() => new Promise<PublishedPolicy>(() => undefined));
    await screen.findByText(/^No policy has been published/);
    type(TEXT);
    review();
    const button = screen.getByRole("button", { name: "Publish this version" });
    act(() => {
      button.click();
      button.click();
    });
    expect(sent).toHaveLength(1);
  });
});
