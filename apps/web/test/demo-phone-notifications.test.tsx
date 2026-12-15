import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ChatAccounts } from "../src/ChatAccounts.js";
import { NotificationSettings } from "../src/NotificationSettings.js";
import type {
  ChatApi,
  ChatIdentity,
  NotificationSettings as Settings,
  NotificationsApi,
} from "../src/notifications.js";

/**
 * The Telegram/dashboard approval flow at 375px (#278 7667927629 item 1): "Where alerts go" and
 * "Your chat accounts" become cards on a phone, as the approvals queue and the cost table did
 * (#1328, #1332): the alert columns ran off the side and Revoke was cut. Each cell is named with
 * its column for the card's label; explicit table roles keep a table in WebKit's tree despite the
 * display change. Two workspaces each.
 */
afterEach(cleanup);

const ID = (n: number) => `00000000-0000-4000-8000-00000000000${String(n)}`;

/** Every body cell carries the name of its column, in every row, and the roles are explicit. */
function namedLikeItsColumn(table: HTMLElement) {
  expect(table.classList.contains("cards")).toBe(true);
  expect(table.getAttribute("role")).toBe("table");
  const heads = [...table.querySelectorAll("thead th")].map((th) => {
    expect(th.getAttribute("role")).toBe("columnheader");
    return th.textContent;
  });
  const rows = [...table.querySelectorAll("tbody tr")];
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row.getAttribute("role")).toBe("row");
    const cells = [...row.querySelectorAll("td")];
    expect(cells.map((td) => td.getAttribute("data-label"))).toEqual(heads);
    for (const td of cells) expect(td.getAttribute("role")).toBe("cell");
  }
  expect(within(table).getAllByRole("columnheader")).toHaveLength(heads.length);
}

const settings = (n: number, destination: string, channel: "email" | "telegram"): Settings => ({
  chat_enabled: true,
  chat_ceiling: null,
  destinations: [
    { id: ID(n), channel, destination, events: ["anomaly_alert"], enabled: true },
    {
      id: ID(n + 1),
      channel: "email",
      destination: `second@${String(n)}.example`,
      events: [],
      enabled: false,
    },
  ],
});

describe.each([
  ["a", settings(1, "ops@a.example", "email")],
  ["b", settings(3, "555", "telegram")],
])("where alerts go, workspace %s", (_ws, mine) => {
  it("is a table of cards whose every cell is named with its column", async () => {
    const api: NotificationsApi = {
      getNotificationSettings: () => Promise.resolve(structuredClone(mine)),
      putNotificationSettings: () => Promise.reject(new Error("unused")),
      createEmailCheck: () => Promise.reject(new Error("unused")),
    };
    render(<NotificationSettings api={api} />);
    await screen.findByRole("button", { name: "Save" });
    namedLikeItsColumn(screen.getByRole("table", { name: "Where alerts go" }));
  });
});

const identity = (n: number, label: string, state: ChatIdentity["state"]): ChatIdentity => ({
  id: ID(n),
  provider: "telegram",
  destination_label: label,
  state,
  linked_at: "2026-12-08T10:00:00Z",
  revoked_at: state === "revoked" ? "2026-12-08T11:00:00Z" : null,
});

describe.each([
  ["anna", [identity(1, "@anna_tg", "pending"), identity(2, "@anna_old", "revoked")]],
  ["ben", [identity(3, "@ben_tg", "live")]],
])("chat accounts of %s", (_person, mine) => {
  it("is a table of cards whose every cell is named with its column", async () => {
    const api: ChatApi = {
      createChatLink: () => Promise.reject(new Error("unused")),
      listChatIdentities: () => Promise.resolve({ identities: structuredClone(mine) }),
      confirmChatIdentity: () => Promise.reject(new Error("unused")),
      revokeChatIdentity: () => Promise.reject(new Error("unused")),
    };
    render(<ChatAccounts api={api} />);
    const table = await screen.findByRole("table", { name: "Your chat accounts" });
    namedLikeItsColumn(table);
  });
});

describe("phone rules for these cards", () => {
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
    "utf8",
  );
  const phone = [...css.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g)]
    .map((m) => m[1] ?? "")
    .join("\n");

  it("leaves room for a two-line label beside a check box, so labels do not overlap", () => {
    const rule =
      /table\.cards td:has\(> input\[type="checkbox"\]\)\s*\{([^}]*)\}/.exec(phone)?.[1] ?? "";
    // One size for the label and the room it gets (C7's nit on #1343; C4 OK 7680514768): the
    // custom properties, put back in, give exactly the old value, and the label uses them.
    const declared = (name: string) =>
      new RegExp(`${name}:\\s*([^;]+);`).exec(phone)?.[1]?.trim() ?? "";
    const resolved = (/min-height:\s*([^;]+);/.exec(rule)?.[1] ?? "").replace(
      /var\((--[\w-]+)\)/g,
      (_, name: string) => declared(name),
    );
    expect(resolved).toBe("calc(2 * 1.6 * 13px + 8px)");
    const label = /table\.cards td::before\s*\{([^}]*)\}/.exec(phone)?.[1] ?? "";
    expect(label).toMatch(/font-size:\s*var\(--card-label-size\);/);
    expect(label).toMatch(/line-height:\s*var\(--card-label-line\);/);
  });

  it("gives a check box in a card a 24px target (WCAG 2.5.8)", () => {
    const rule = /table\.cards input\[type="checkbox"\]\s*\{([^}]*)\}/.exec(phone)?.[1] ?? "";
    expect(rule).toMatch(/width:\s*24px/);
    expect(rule).toMatch(/height:\s*24px/);
  });
});
