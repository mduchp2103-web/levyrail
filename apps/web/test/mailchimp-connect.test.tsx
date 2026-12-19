// The Mailchimp card of /connectors (spec §6.6g, docs/connectors/mailchimp.md §5 guard 5):
// - the note of guard 5 is shown first, verbatim, and connecting needs the box that says it was read;
// - the body sent is exactly the contract's, with `writes_acknowledged: true`; nothing is sent while
//   the form is wrong;
// - the key is never shown again after an attempt, refused or not;
// - each answer of §6.6g reads as a short sentence; an unclear outcome is never sent again, and the
//   list is read instead (hard rule 5);
// - the card shows only while the org has no live Mailchimp account.
// Two organisations, each with its own accounts and keys (rule 16).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAILCHIMP_API_KEY,
  MAILCHIMP_AUDIENCE_ID,
  MAILCHIMP_AUDIENCES_MAX,
} from "@levyrail/contracts/api";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem, createApiClient, RequestTimeout } from "../src/api.js";
import type { ConnectorAccount } from "../src/connectors.js";
import { Connectors } from "../src/Connectors.js";
import { MailchimpConnect, mailchimpSentence } from "../src/MailchimpConnect.js";
import {
  AUDIENCE_ID,
  AUDIENCES_MAX,
  connectMailchimp,
  GUARD_5,
  MAILCHIMP_KEY,
  type MailchimpConnectBody,
} from "../src/mailchimp-connect.js";

afterEach(cleanup);

const ORGS = [
  {
    name: "org A",
    id: "00000000-0000-4000-8000-0000000000a1",
    key: `${"a1".repeat(16)}-us21`,
    audiences: "a1b2c3, d4e5f6",
    ids: ["a1b2c3", "d4e5f6"],
  },
  {
    name: "org B",
    id: "00000000-0000-4000-8000-0000000000b1",
    key: `${"0f".repeat(16)}-us3`,
    audiences: "zz9",
    ids: ["zz9"],
  },
] as const;

const account = (id: string, over: Partial<ConnectorAccount> = {}): ConnectorAccount => ({
  id,
  provider: "mailchimp",
  label: "Mailchimp",
  host: "us21.api.mailchimp.com",
  created_at: "2026-12-19T10:00:00Z",
  revoked_at: null,
  ...over,
});

function show(
  connect: ((body: MailchimpConnectBody) => Promise<ConnectorAccount>) | undefined,
  accounts: readonly ConnectorAccount[] = [],
) {
  const onSettled = vi.fn();
  const view = render(
    <MailchimpConnect connect={connect} accounts={accounts} onSettled={onSettled} />,
  );
  return { onSettled, ...view };
}
function fill(key: string, audiences: string, ack = true) {
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: key } });
  fireEvent.change(screen.getByLabelText("Audience ids"), { target: { value: audiences } });
  if (ack) fireEvent.click(screen.getByRole("checkbox"));
}
const send = () => {
  fireEvent.click(screen.getByRole("button", { name: "Connect Mailchimp" }));
};

describe("the Mailchimp card", () => {
  for (const org of ORGS) {
    it(`${org.name}: the guard 5 note comes first, then the form; the exact body is sent`, async () => {
      const connect = vi.fn(() => Promise.resolve(account(org.id)));
      const { onSettled, container } = show(connect);
      const note = screen.getByText(GUARD_5);
      const form = container.querySelector("form");
      expect(form).not.toBeNull();
      expect(
        note.compareDocumentPosition(form as Node) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.getByRole("checkbox").getAttribute("aria-describedby")).toBe(note.id);
      fill(`  ${org.key} `, org.audiences);
      send();
      await screen.findByText("Connected: Mailchimp.");
      expect(connect.mock.calls).toEqual([
        [{ label: "Mailchimp", secret: org.key, audience_ids: org.ids, writes_acknowledged: true }],
      ]);
      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText<HTMLInputElement>("API key").value).toBe("");
      expect(screen.getByLabelText("API key").getAttribute("type")).toBe("password");
    });

    it(`${org.name}: without the box ticked nothing is sent`, () => {
      const connect = vi.fn(() => Promise.resolve(account(org.id)));
      show(connect);
      fill(org.key, org.audiences, false);
      send();
      expect(screen.getByRole("alert").textContent).toBe(
        "Tick the box to say you read the note about the key.",
      );
      expect(connect).not.toHaveBeenCalled();
    });

    it(`${org.name}: a refused key is not shown again anywhere on the page`, async () => {
      const connect = vi.fn(() =>
        Promise.reject(new ApiProblem({ status: 422, code: "credential_refused" })),
      );
      const { container } = show(connect);
      fill(org.key, org.audiences);
      send();
      await screen.findByText(/Mailchimp refused this key/);
      expect(screen.getByLabelText<HTMLInputElement>("API key").value).toBe("");
      expect(container.innerHTML).not.toContain(org.key.slice(0, 32));
      expect(container.innerHTML).not.toContain(org.key);
    });
  }

  it.each([
    ["a short key", `${"a".repeat(31)}-us21`, "a1"],
    ["an upper-case key", `${"A".repeat(32)}-us21`, "a1"],
    ["another data center form", `${"a".repeat(32)}-eu1`, "a1"],
    ["no audience", `${"a".repeat(32)}-us1`, " , "],
    ["an upper-case audience", `${"a".repeat(32)}-us1`, "A1"],
    ["an audience twice", `${"a".repeat(32)}-us1`, "a1, a1"],
    [
      "21 audiences",
      `${"a".repeat(32)}-us1`,
      Array.from({ length: 21 }, (_, i) => `a${String(i)}`).join(","),
    ],
  ])("%s: nothing is sent, and the key is not repeated in the message", (_, key, audiences) => {
    const connect = vi.fn(() => Promise.resolve(account(ORGS[0].id)));
    show(connect);
    fill(key, audiences);
    send();
    expect(connect).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).not.toContain(key);
  });

  it("an empty name: nothing is sent", () => {
    const connect = vi.fn(() => Promise.resolve(account(ORGS[0].id)));
    show(connect);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "  " } });
    fill(ORGS[0].key, "a1");
    send();
    expect(connect).not.toHaveBeenCalled();
  });

  it("an unclear outcome is not sent again; the list is read instead", async () => {
    const connect = vi.fn(() =>
      Promise.reject(new RequestTimeout("/v1/connectors/mailchimp/connect")),
    );
    const { onSettled } = show(connect);
    fill(ORGS[0].key, "a1");
    send();
    await screen.findByText(/may or may not be connected/);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("shows nothing while the org has a live Mailchimp account, and shows again after a revoke", () => {
    const connect = vi.fn(() => Promise.resolve(account(ORGS[0].id)));
    const { rerender, onSettled } = show(connect, [account(ORGS[0].id)]);
    expect(screen.queryByRole("heading", { name: "Connect Mailchimp" })).toBeNull();
    rerender(
      <MailchimpConnect
        connect={connect}
        accounts={[account(ORGS[0].id, { revoked_at: "2026-12-19T11:00:00Z" })]}
        onSettled={onSettled}
      />,
    );
    expect(screen.getByRole("heading", { name: "Connect Mailchimp" })).toBeTruthy();
  });

  it("another provider's live account does not hide it", () => {
    show(
      vi.fn(() => Promise.resolve(account(ORGS[0].id))),
      [account(ORGS[1].id, { provider: "notion", host: null })],
    );
    expect(screen.getByRole("heading", { name: "Connect Mailchimp" })).toBeTruthy();
  });

  it("without the call, nothing is shown", () => {
    const { container } = show(undefined);
    expect(container.innerHTML).toBe("");
  });
});

describe("the answers of spec §6.6g", () => {
  it.each([
    [404, "not_found", "Connecting Mailchimp is not available yet."],
    [
      503,
      "provider_unavailable",
      "Mailchimp did not answer. Nothing was stored; try again in a few minutes.",
    ],
    [
      503,
      "service_unavailable",
      "Connecting Mailchimp is not available right now. Try again later.",
    ],
    [
      422,
      "credential_refused",
      "Mailchimp refused this key. Check that you copied all of it, including the part after the hyphen.",
    ],
    [
      409,
      "connector_exists",
      "Mailchimp is already connected. Revoke it first to connect it again.",
    ],
    [429, "rate_limited", "Too many connection attempts this hour. Try again later."],
    [403, "insufficient_role", "Only an owner or an admin can connect Mailchimp."],
    [403, "account_locked", "This organization is locked."],
    [403, "session_required", "Connect Mailchimp from your own signed-in dashboard."],
    [400, "validation_failed", "Mailchimp was not connected: check the key and the audience ids."],
  ])("%i %s", (status, code, sentence) => {
    expect(mailchimpSentence(new ApiProblem({ status, code }))).toBe(sentence);
  });

  it.each([
    ["a 500", new ApiProblem({ status: 500, code: "internal" })],
    ["a timeout", new RequestTimeout("/v1/connectors/mailchimp/connect")],
    ["an unreadable 2xx", new ApiProblem({ status: 201, code: "invalid_response" })],
    ["a network error", new TypeError("fetch failed")],
  ])("%s is unclear: it may or may not be connected", (_, err) => {
    expect(mailchimpSentence(err)).toMatch(/may or may not be connected/);
  });
});

describe("the call", () => {
  function client(answer: { status: number; body: unknown }) {
    const sent: { method: string; path: string; body: string | undefined; csrf: string | null }[] =
      [];
    const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
      sent.push({
        method: init?.method ?? "GET",
        path: url instanceof Request ? url.url : url.toString(),
        body: typeof init?.body === "string" ? init.body : undefined,
        csrf: new Headers(init?.headers).get("X-CSRF-Token"),
      });
      return Promise.resolve(
        new Response(JSON.stringify(answer.body), {
          status: answer.status,
          headers: { "Content-Type": "application/json" },
        }),
      );
    };
    return { client: createApiClient(fetchImpl, () => "__Host-levyrail_csrf=c"), sent };
  }

  for (const org of ORGS) {
    it(`${org.name}: posts the body as is, with CSRF and no tenant id; reads the account`, async () => {
      const stored = account(org.id);
      const { client: c, sent } = client({ status: 201, body: stored });
      const body = {
        label: "Mailchimp",
        secret: org.key,
        audience_ids: org.ids,
        writes_acknowledged: true as const,
      };
      expect(await connectMailchimp(c, body)).toEqual(stored);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.method).toBe("POST");
      expect(sent[0]?.path).toBe("/v1/connectors/mailchimp/connect");
      expect(sent[0]?.csrf).toBe("c");
      expect(JSON.parse(sent[0]?.body ?? "")).toEqual(body);
      expect(sent[0]?.body).not.toContain(org.id);
    });
  }

  it.each([
    ["another provider", account(ORGS[0].id, { provider: "notion" })],
    ["a revoked account", account(ORGS[0].id, { revoked_at: "2026-12-19T11:00:00Z" })],
    ["an extra key", { ...account(ORGS[0].id), secret: ORGS[0].key }],
  ])("%s is not read as connected", async (_, body) => {
    const { client: c } = client({ status: 201, body });
    const err: unknown = await connectMailchimp(c, {
      label: "Mailchimp",
      secret: ORGS[0].key,
      audience_ids: ["a1"],
      writes_acknowledged: true,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiProblem);
    expect(mailchimpSentence(err)).toMatch(/may or may not be connected/);
  });
});

describe("kept equal to the contract and the connector doc", () => {
  it("the checks are the contract's", () => {
    expect(MAILCHIMP_KEY.source).toBe(MAILCHIMP_API_KEY.source);
    expect(AUDIENCE_ID.source).toBe(MAILCHIMP_AUDIENCE_ID.source);
    expect(AUDIENCES_MAX).toBe(MAILCHIMP_AUDIENCES_MAX);
  });

  it("the note is the sentence of docs/connectors/mailchimp.md §5 guard 5", () => {
    const doc = readFileSync(
      join(import.meta.dirname, "..", "..", "..", "docs", "connectors", "mailchimp.md"),
      "utf8",
    ).replace(/\s+/g, " ");
    expect(doc).toContain(`"${GUARD_5}"`);
  });
});

describe("on the Connectors page", () => {
  const list = (data: readonly ConnectorAccount[]) => () => Promise.resolve({ data, more: false });
  const base = (data: readonly ConnectorAccount[]) => ({
    listConnectorAccounts: vi.fn(list(data)),
    revokeConnectorAccount: vi.fn(() => Promise.reject(new Error("not here"))),
    startNotionConnect: vi.fn(() => Promise.reject(new Error("not here"))),
    startWooCommerceConnect: vi.fn(() => Promise.reject(new Error("not here"))),
  });

  for (const org of ORGS) {
    it(`${org.name}: the card shows once the list is read, and a connect reads the list again`, async () => {
      const api = {
        ...base([]),
        connectMailchimp: vi.fn(() => Promise.resolve(account(org.id))),
      };
      render(<Connectors api={api} owner={{}} />);
      await screen.findByRole("heading", { name: "Connect Mailchimp" });
      api.listConnectorAccounts.mockImplementation(list([account(org.id)]));
      fill(org.key, org.audiences);
      send();
      await screen.findByText("Connected: Mailchimp.");
      await waitFor(() => {
        expect(api.listConnectorAccounts).toHaveBeenCalledTimes(2);
      });
      await waitFor(() => {
        expect(screen.queryByRole("heading", { name: "Connect Mailchimp" })).toBeNull();
      });
      expect(screen.getByText("Connected: Mailchimp.")).toBeTruthy();
    });
  }

  it("a dashboard without the call shows no Mailchimp card", async () => {
    render(<Connectors api={base([])} owner={{}} />);
    await screen.findByText("No connectors yet.");
    expect(screen.queryByRole("heading", { name: "Connect Mailchimp" })).toBeNull();
  });
});

describe("its place on the page (C12 S1, S2 on #1833)", () => {
  const css = readFileSync(join(import.meta.dirname, "..", "src", "mailchimp-connect.css"), "utf8");

  it("takes a full-width row of its own, and the form stays narrow", () => {
    const { container } = show(vi.fn(() => Promise.resolve(account(ORGS[0].id))));
    expect(container.firstElementChild?.className).toBe("mailchimp-slot");
    expect(css).toMatch(/\.mailchimp-slot\s*\{\s*grid-column:\s*1\s*\/\s*-1;\s*\}/);
    expect(css).toMatch(/\.mailchimp-form\s*\{[^}]*max-width:\s*28rem;/);
  });

  it("shows the guard 5 note as a caution callout", () => {
    const rule = /\.mailchimp-slot \.mailchimp-note\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("background: var(--lr-color-warning-soft);");
    expect(rule).toContain("border-left: 4px solid var(--lr-color-warning-border);");
  });
});
