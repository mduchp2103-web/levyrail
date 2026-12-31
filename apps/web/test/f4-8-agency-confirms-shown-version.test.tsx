// F4-8 (ADR-034 §3.2, the version the agency saw): the agency's confirmation names the signed
// version of the response that drew the page. On `409 receipt_version_changed` the page draws the
// newer receipt and sends nothing until a new click. Two workspaces, two receipts.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { Confirmations } from "../src/Confirmations.js";
import { createConfirmationsApi } from "../src/confirmations.js";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

const NEWER_LOADED =
  "Not confirmed: this receipt has a newer signed version. This page shows it now. Read it, then confirm.";
const NEWER_NOT_LOADED =
  "Not confirmed: this receipt has a newer signed version, and it could not be loaded. Reload the page to see it.";

afterEach(cleanup);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": status < 400 ? "application/json" : "application/problem+json",
    },
  });
const signatureOf = (version: number) => ({
  receipt_version: version,
  kid: "k1",
  alg: "EdDSA",
  jws: "a.b.c",
});

/** The real confirmations client over a server whose signed version moves while the page is open. */
function world(index: 0 | 1, org: string, id: string) {
  const posts: { path: string; body: unknown }[] = [];
  const server = { version: 2, readFails: false, reads: 0 };
  const client = createApiClient(
    (url, init) => {
      const path = url instanceof Request ? url.url : url.toString();
      if (init?.method !== "POST") return Promise.resolve(json(200, { data: [], state: [] }));
      const body = JSON.parse(typeof init.body === "string" ? init.body : "null") as {
        receipt_version?: number;
      };
      posts.push({ path, body });
      if (body.receipt_version !== server.version)
        return Promise.resolve(
          json(409, {
            type: "about:blank",
            title: "Receipt version changed",
            status: 409,
            code: "receipt_version_changed",
            current_receipt_version: server.version,
          }),
        );
      return Promise.resolve(json(201, {}));
    },
    () => "csrf",
  );
  const orgs = twoOrgs();
  const a = orgs[index]?.actions[0];
  if (!a) throw new Error("fixture");
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  const api = {
    ...fake,
    ...createConfirmationsApi(client),
    getActionReceipt: async (asked: string) => {
      server.reads++;
      if (server.readFails) throw new TypeError("network down");
      const receipt = await fake.getActionReceipt(asked);
      return {
        ...receipt,
        sandbox: false,
        execution: { ...receipt.execution, status: "SUCCEEDED" },
        verification: {
          status: "VERIFIED",
          results: [
            {
              check: "public_url",
              result: "pass",
              checked_at: "2026-12-20T10:00:00Z",
              evidence: { url: "https://a.example/p" },
            },
          ],
        },
        signatures: Array.from({ length: server.version }, (_, i) => signatureOf(i + 1)),
      } as unknown as typeof receipt;
    },
  };
  render(<ReceiptPage api={api} id={id} />);
  return { posts, server };
}
const button = () => screen.findByRole("button", { name: "Confirm as the agency" });

describe.each([
  [0, ORG_A, ACTION_A1],
  [1, ORG_B, ACTION_B1],
] as const)("F4-8, the agency's confirmation, org %#", (index, org, id) => {
  it("sends the signed version the page shows", async () => {
    const { posts } = world(index, org, id);
    fireEvent.click(await button());
    await waitFor(() => {
      expect(posts).toEqual([
        { path: `/v1/actions/${id}/confirmations`, body: { as: "agency", receipt_version: 2 } },
      ]);
    });
  });

  it("after the 409 it draws the newer version and sends nothing until a new click", async () => {
    const { posts, server } = world(index, org, id);
    const first = await button();
    server.version = 3;
    fireEvent.click(first);
    expect((await screen.findByText(NEWER_LOADED)).getAttribute("role")).toBe("alert");
    expect(server.reads).toBe(2);
    expect(posts).toHaveLength(1);
    fireEvent.click(await button());
    await waitFor(() => {
      expect(posts.map((p) => p.body)).toEqual([
        { as: "agency", receipt_version: 2 },
        { as: "agency", receipt_version: 3 },
      ]);
    });
  });

  it("a newer version that cannot be read is said, and the next click never names it", async () => {
    const { posts, server } = world(index, org, id);
    const first = await button();
    server.version = 3;
    server.readFails = true;
    fireEvent.click(first);
    await screen.findByText(NEWER_NOT_LOADED);
    fireEvent.click(await button());
    await waitFor(() => {
      expect(posts).toHaveLength(2);
    });
    // Still the version on the screen, never the number the refusal carried.
    expect(posts[1]?.body).toEqual({ as: "agency", receipt_version: 2 });
  });
});

it.each([ACTION_A1, ACTION_B1])(
  "no signed version on the page: no confirm button (%s)",
  async (id) => {
    const never = () => Promise.reject(new Error("not called"));
    render(
      <Confirmations
        api={{
          listConfirmations: () => Promise.resolve({ data: [], state: [] }),
          confirmAsAgency: never,
          withdrawConfirmation: never,
          requestConfirmationLink: never,
        }}
        actionId={id}
        currentVersion={null}
      />,
    );
    const card = await screen.findByRole("region", { name: "Confirmations" });
    await within(card).findByText(/shows no signed version/);
    expect(within(card).queryByRole("button", { name: "Confirm as the agency" })).toBeNull();
  },
);
