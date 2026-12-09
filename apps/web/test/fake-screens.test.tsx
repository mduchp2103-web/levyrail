import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createChatApi } from "../src/notifications.js";
import { createWalletsApi } from "../src/wallets.js";
import { FAKE_NOTICE, FAKE_ORGS, createFakeClient } from "../src/dev/fake-client.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

const [A, B] = FAKE_ORGS;
/** Per screen: text only workspace A shows, then text only workspace B shows. */
const SCREENS: readonly (readonly [path: string, a: readonly string[], b: readonly string[]])[] = [
  [
    "/usage",
    ["Spending fast: Budget in USD", "31.00 USD"],
    ["Many failures: Key lr_test_0000000b (newsletter-bot)"],
  ],
  [
    "/settings/notifications",
    ["ops@example.test", "Telegram @dev_sample"],
    ["hooks.slack.com/services/T000/B000/fake", "Telegram @second_sample"],
  ],
  [
    "/wallets",
    ["0x00000000000000000000000000000000000a0001", "12.75 USDC"],
    ["0x00000000000000000000000000000000000b0001", "0x00000000000000000000000000000000000b0fee"],
  ],
  ["/budget", ["48.515433 USD"], ["7.00 EUR", "New proposals are refused for this budget"]],
];

describe("the dev fake answers every dashboard screen, per workspace", () => {
  for (const [path, onlyA, onlyB] of SCREENS)
    for (const [org, mine, theirs] of [
      [A, onlyA, onlyB],
      [B, onlyB, onlyA],
    ] as const)
      it(`${path} loads for ${org === A ? "workspace A" : "workspace B"} with its own data`, async () => {
        window.history.replaceState(null, "", path);
        render(
          <Root
            client={createFakeClient(org)}
            notice={FAKE_NOTICE}
            humanCheck={() => Promise.reject(new Error("unused"))}
          />,
        );
        await waitFor(() => {
          const text = document.querySelector("main")?.textContent ?? "";
          for (const m of mine) expect(text).toContain(m);
        });
        const text = document.querySelector("main")?.textContent ?? "";
        expect(text).not.toContain("Try again");
        for (const t of theirs) expect(text).not.toContain(t);
      });
});

describe("the dev fake keeps the workspaces apart", () => {
  it("another workspace's chat account is the generic 404, and its own is not", async () => {
    const a = createChatApi(createFakeClient(A));
    const b = createChatApi(createFakeClient(B));
    const [mine] = (await a.listChatIdentities()).identities;
    if (mine === undefined) throw new Error("no sample chat account");
    await expect(b.revokeChatIdentity(mine.id)).rejects.toMatchObject({
      problem: { status: 404, code: "not_found" },
    });
    expect((await a.revokeChatIdentity(mine.id)).state).toBe("revoked");
  });

  it("a saved wallet limit is read back, totals kept; a decimal amount is refused", async () => {
    const a = createWalletsApi(createFakeClient(A));
    const [w] = (await a.listWalletLimits()).data;
    if (w === undefined) throw new Error("no sample wallet");
    const saved = await a.setWalletLimit({ ...w, max_per_day: "7000000" });
    expect(saved.totals).toEqual(w.totals);
    expect((await a.listWalletLimits()).data[0]?.max_per_day).toBe("7000000");
    await expect(a.setWalletLimit({ ...w, max_per_day: "1.5" })).rejects.toMatchObject({
      problem: { status: 400, code: "validation_failed" },
    });
  });

  it("amounts stay digit strings, never numbers (hard rule 1)", async () => {
    const client = createFakeClient(B);
    const wallets = await client.request<{ data: { totals: Record<string, unknown> }[] }>(
      "GET",
      "/v1/wallets/limits",
    );
    for (const w of wallets.data)
      for (const v of Object.values(w.totals)) expect(typeof v).toBe("string");
    const budget = await client.request<Record<string, unknown>>("GET", "/v1/budget");
    expect(typeof budget.available_micros).toBe("string");
    await expect(client.request("GET", "/v1/budget?currency=USD")).rejects.toMatchObject({
      problem: { status: 404, code: "not_found" },
    });
  });
});
