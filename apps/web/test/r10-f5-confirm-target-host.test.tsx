// R10-F5 (ADR-034 §3.2, `target_host`): the client's link page names the site a post was published
// on, as plain text. Absent or null, as for every other type or from an older API, the card is as
// before. Two agencies, two sites, two links.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { createConfirmLinkApi, readView } from "../src/confirm-link.js";
import { ConfirmPage } from "../src/ConfirmPage.js";

afterEach(cleanup);

const LINKS = [
  { token: "AAAAAAAAAAAAAAAAAAAAAA", agency: "North Agency", host: "blog.north-client.example" },
  { token: "BBBBBBBBBBBBBBBBBBBBBw", agency: "South Studio", host: "xn--bcher-kva.example" },
] as const;

const viewOf = (agency: string, extra: object = {}) => ({
  type: "cms.publish_post",
  verdict: "VERIFIED",
  checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-20T10:00:00.000Z" }],
  signature_status: "signed",
  agency_display_name: agency,
  client_confirmed_version: null,
  ...extra,
});

async function terms(token: string, view: object, agency: string) {
  const api = createApiClient(
    () =>
      Promise.resolve(
        new Response(JSON.stringify(view), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    () => "",
  );
  render(<ConfirmPage api={createConfirmLinkApi(api)} token={token} />);
  await screen.findByText(`${agency} asks you to confirm this receipt.`);
  const dl = screen.getByRole("region", { name: "Receipt" }).querySelector("dl");
  return new Map(
    [...(dl?.querySelectorAll("dt") ?? [])].map((dt) => [dt.textContent, dt.nextElementSibling]),
  );
}

describe.each(LINKS)("the site on $agency's link", ({ token, agency, host }) => {
  it("is named after the type, as text and never a link", async () => {
    const shown = await terms(token, viewOf(agency, { target_host: host }), agency);
    expect([...shown.keys()]).toEqual(["Type", "Site", "Result", "Checked", "Signature"]);
    expect(shown.get("Site")?.textContent).toBe(host);
    expect(document.querySelector("a")).toBeNull();
  });
  it.each([
    ["absent", {}],
    ["null", { target_host: null }],
  ])("is left out when it is %s", async (_, extra) => {
    const shown = await terms(token, viewOf(agency, extra), agency);
    expect([...shown.keys()]).toEqual(["Type", "Result", "Checked", "Signature"]);
  });
});

it("a view whose site is not a plain host, or that names one for another type, is not shown", () => {
  for (const bad of [
    "",
    " ",
    "https://a.example",
    "a.example/path",
    "user@a.example",
    "A.example",
    "a b.example",
    "a.example\u202e",
    "a".repeat(254),
    1,
    {},
    ["a.example"],
  ])
    expect(readView(viewOf("N", { target_host: bad }))).toBeNull();
  expect(
    readView(viewOf("N", { type: "slack.post_message", target_host: "a.example" })),
  ).toBeNull();
  expect(readView(viewOf("N", { target_host: "a.example" }))).not.toBeNull();
});
