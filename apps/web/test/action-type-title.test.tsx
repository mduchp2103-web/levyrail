import { CONNECTOR_TYPE_PROVIDER } from "@levyrail/contracts/api";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { actionTypeWords } from "../src/action-type-words.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

/** The fake signed in as `org`, its receipts given `type` (or left as they are). */
function apiFor(org: string, type?: string) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  const getActionReceipt = async (id: string) => {
    const r = await fake.getActionReceipt(id);
    return type === undefined ? r : { ...r, type };
  };
  return { ...fake, getActionReceipt };
}

const title = () => screen.findByRole("heading", { level: 1, name: (n) => n !== "Action" });

describe("the action page title is the type in words (C9 8054380053)", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])("workspace %s: words in the title, the raw type on a line under it", async (org, id) => {
    render(<ActionDetail api={apiFor(org)} id={id} />);
    const h = await title();
    expect(h.textContent).toBe("Publish a WordPress post");
    const raw = h.nextElementSibling;
    expect(raw?.textContent).toBe("cms.publish_post");
    expect(raw?.className).toBe("action-type-raw");
  });

  it("an unknown type keeps its raw name as the title, with no second line", async () => {
    render(<ActionDetail api={apiFor(ORG_A, "acme.do_thing")} id={ACTION_A1} />);
    const h = await title();
    expect(h.textContent).toBe("acme.do_thing");
    expect(document.querySelector(".action-type-raw")).toBeNull();
  });

  it("a name from the prototype chain is not words", () => {
    expect(actionTypeWords("toString")).toBe("toString");
    expect(actionTypeWords("constructor")).toBe("constructor");
  });

  it.each(Object.keys(CONNECTOR_TYPE_PROVIDER))("%s, a type the API accepts, has words", (type) => {
    expect(actionTypeWords(type)).not.toBe(type);
    expect(actionTypeWords(type)).toMatch(/^[A-Z][a-z]+ /);
  });

  it.each([
    ["http.request", "HTTP request"],
    ["webhook.ping", "Webhook test"],
    ["notion.archive_page", "Archive a Notion page"],
    ["stripe.refund", "Refund a Stripe payment"],
  ])("%s reads %s, as C9 wrote", (type, words) => {
    expect(actionTypeWords(type)).toBe(words);
  });
});
