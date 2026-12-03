import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { ApiKeys } from "../src/ApiKeys.js";
import { Callback } from "../src/Callback.js";
import { SignIn } from "../src/SignIn.js";
import { createApiClient } from "../src/api.js";
import { createFakeApi } from "../src/fake-api.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { twoAccounts } from "./fixtures-account.js";
import { ACTION_A1, HASH_A, ORG_A, twoOrgs } from "./fixtures.js";

// A write whose answer never comes ends in the screen's "unknown outcome" text, with one request
// sent (docs/lev-005/api-client-timeout.md, test 5).

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

/** A client whose requests are recorded and never answered. */
function hanging() {
  const sent: string[] = [];
  const client = createApiClient(
    (url, init) => {
      sent.push(`${init?.method ?? "GET"} ${typeof url === "string" ? url : "(not a string)"}`);
      return new Promise<Response>(() => undefined);
    },
    () => "",
  );
  return { client, sent };
}

describe("a write that never answers", () => {
  it("a decision says it could not be confirmed, sent once, and shows the state it has", async () => {
    const orgs = twoOrgs();
    Object.assign(orgs[0]?.actions[0] ?? {}, { content: { title: "Winter opening hours" } });
    const fake = createFakeApi(orgs);
    fake.signInAs(ORG_A);
    const { client, sent } = hanging();
    const api = {
      ...fake,
      decideApproval: (
        id: string,
        body: { decision: "approve" | "reject"; snapshot_hash: string },
      ) => client.request<never>("POST", `/v1/approvals/${id}/decision`, body),
    };
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await tick(0);
    fireEvent.click(screen.getByRole("button", { name: "Approve this version" }));
    await tick(29_999);
    expect(screen.queryByText(/could not be confirmed/)).toBeNull();
    await tick(1);
    expect(
      screen.getByText(
        "Your decision could not be confirmed. The current state of the action is shown below.",
      ),
    ).toBeTruthy();
    expect(sent).toEqual([`POST /v1/approvals/${ACTION_A1}/decision`]);
    expect(screen.getByTestId("snapshot-hash").textContent).toBe(HASH_A);
    expect(document.body.textContent).not.toMatch(/not recorded/);
  });

  it("an API key create says a key may have been created, sent once", async () => {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(ORG_A);
    const { client, sent } = hanging();
    const api = {
      ...fake,
      createApiKey: (body: Parameters<typeof fake.createApiKey>[0]) =>
        client.request<never>("POST", "/v1/api-keys", body),
    };
    render(<ApiKeys api={api} />);
    await tick(0);
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    await tick(30_000);
    expect(screen.getByRole("alert").textContent).toContain("a key may have been created");
    expect(sent).toEqual(["POST /v1/api-keys"]);
    expect(screen.queryByTestId("new-key")).toBeNull();
  });

  it("the sign-in link request: not 'could not send', a slow server may have sent it", async () => {
    const { client, sent } = hanging();
    render(<SignIn api={client} humanCheck={() => Promise.resolve("human")} />);
    fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "anna@a.example" } });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));
    await tick(30_000);
    expect(screen.getByRole("alert").textContent).toBe(
      "We could not confirm that the link was sent. Check your e-mail before asking for another one.",
    );
    expect(sent).toEqual(["POST /v1/auth/magic-link"]);
  });

  it("the sign-in callback: not 'invalid or used', the token may have been used", async () => {
    window.history.replaceState(null, "", "/auth/callback#token=tok-1");
    const { client, sent } = hanging();
    let signedIn = 0;
    render(
      <Callback
        api={client}
        onSignedIn={() => {
          signedIn += 1;
        }}
      />,
    );
    await tick(30_000);
    expect(screen.getByRole("alert").textContent).toBe(
      "We could not confirm that you are signed in. Open Levyrail again: if you are signed in you will see your workspace, otherwise request a new link.",
    );
    expect(sent).toEqual(["POST /v1/auth/magic-link/verify"]);
    expect(signedIn).toBe(0);
    expect(document.body.textContent).not.toMatch(/invalid|already used|not been used/i);
  });
});
