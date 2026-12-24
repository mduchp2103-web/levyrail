// Second first-user walk (23/12): at 1440 the /wallets table (ten columns) is wider than its card
// and "Spent this month (UTC)" was cut at the edge with nothing to say the table scrolls. The
// table now shows an edge shadow on the side that has more to scroll to (C12, 8011763923: no
// column is cut with no cue). C12's S1 on #2019 then shortened the headers and says UTC once, as
// the table's description (rule 9 OK 8014410004 for the merged header list). jsdom lays nothing
// out: the class and the rule are checked here, the shadow in Chromium at 1440 (screens in the
// PR). Two orgs.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { WalletLimits } from "../src/WalletLimits.js";
import type { WalletAsset, WalletLimit, WalletLimitList, WalletsApi } from "../src/wallets.js";

afterEach(cleanup);

const USDC: WalletAsset = {
  network: "eip155:8453",
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  symbol: "USDC",
  decimals: 6,
  testnet: false,
};
const wallet = (c: string): WalletLimit => ({
  network: USDC.network,
  asset: USDC.asset,
  wallet: `0x${c.repeat(40)}`,
  max_per_payment: "1500000",
  max_per_day: null,
  max_per_month: "0",
  allowed_recipients: null,
  totals: { held_today: "0", spent_today: "1", held_this_month: "0", spent_this_month: "2" },
  updated_at: "2026-12-08T10:00:00Z",
  version: 1,
});
const ORGS: Record<"a" | "b", WalletLimitList> = {
  a: { data: [wallet("a"), wallet("b")], more: false, assets: [USDC] },
  b: { data: [wallet("c")], more: true, assets: [USDC] },
};
const api = (list: WalletLimitList): WalletsApi => ({
  listWalletLimits: () => Promise.resolve(list),
  setWalletLimit: () => Promise.reject(new Error("not on this page")),
});

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
  "utf8",
).replace(/\/\*[^]*?\*\//g, "");
const rule = (selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...css.matchAll(new RegExp(`(?:^|\\n|,)\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))]
    .map((m) => m[1] ?? "")
    .join("\n");
};

describe.each(["a", "b"] as const)("the wallets table (org %s)", (org) => {
  it("carries the scroll cue, and its headers are unchanged", async () => {
    render(<WalletLimits api={api(ORGS[org])} />);
    const table = await screen.findByRole("table");
    expect(table.classList.contains("lr-scroll-cue")).toBe(true);
    expect(screen.getAllByRole("columnheader").at(-1)?.textContent).toBe("Spent (month)");
  });

  it("says UTC once, as the table's own description, so a screen reader hears it with the columns", async () => {
    render(<WalletLimits api={api(ORGS[org])} />);
    const table = await screen.findByRole("table");
    const id = table.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(id)?.textContent).toBe(
      "Limits and totals count by UTC day and month.",
    );
    expect(screen.getAllByRole("columnheader").filter((h) => /UTC/.test(h.textContent))).toEqual(
      [],
    );
  });
});

describe("the scroll cue", () => {
  it("covers the shadows with the card at each end, so a shadow shows only where more scrolls", () => {
    const cue = rule("table.lr-scroll-cue");
    // Covers move with the content (local); shadows stay at the edges (scroll).
    expect(cue).toMatch(/background:[^;]*local[^;]*local[^;]*scroll[^;]*scroll/);
    expect(cue).toMatch(/var\(--lr-color-surface\)/);
    expect(cue).not.toMatch(/var\(--card\)/);
  });
});
