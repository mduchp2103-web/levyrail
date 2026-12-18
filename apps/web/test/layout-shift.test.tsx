// Text that jumps while a page loads (#278 7591396176, measured in Chromium on app.levyrail.com).
// - Sign-in: the "Levyrail / Loading…" card becomes the sign-in form, then the provider buttons
//   arrive. A vertically centred card moved its top edge at both steps (CLS 0.028 on a desktop,
//   0.039 on a 1280×640 laptop). The card now hangs from a fixed top and the links sit at the
//   bottom of the page, so a growing card moves nothing on screen (CLS 0.000).
// - Approvals: the Site filter grew from "All" to a site id when the actions came, wrapped on a
//   phone and pushed the list down (CLS 0.080 on a 390px phone). It is now wide enough for a site id
//   from the start (0.008), and still fits a 320px phone (no sideways scroll).
// - Policy: the policy arrived above the "Preview a draft" link and the publish form, which were
//   already shown, and pushed them down (CLS 0.277 on a desktop, 0.339 on a phone, with 400 ms
//   per answer). They now appear with the first answer, and a later read keeps them (0.000).
// - Notifications: the settings forms arrived above "Your chat accounts" (0.053 / 0.071). That
//   section is mounted at once, so its own read runs alongside, and shown with the first answer
//   of the settings (0.000, and the page is ready no later than before).
// - Usage: the alerts were pushed down as the usage, the switch and the keys came (CLS 0.090 on a
//   desktop, 0.472 on a phone). Report: the client link and branding were pushed down by the
//   report (0.170 / 0.274). Both are now shown with the first answers; their own reads still run
//   at once, and a failed read's alert is inserted once shown.
// The layout itself runs in a browser, not in jsdom: these cases pin the rules that do it.
// Two-tenant data: each case is checked with each of two workspaces.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { NotificationSettings } from "../src/NotificationSettings.js";
import type { ChatApi, NotificationsApi } from "../src/notifications.js";
import type { PolicyApi, PolicyVersion } from "../src/policy.js";
import { PolicyScreen } from "../src/PolicyScreen.js";
import { createFakeClient } from "../src/dev/fake-client.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { Report } from "../src/Report.js";
import { createReportApi, type MonthlyReport, type ReportApi } from "../src/report.js";
import type { BrandingApi } from "../src/branding.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8").replace(
  /\/\*[^]*?\*\//g,
  "",
);
/** The declarations of the first top-level rule whose whole selector is `selector`. */
function rule(selector: string): string {
  const at = css.split("}").find((block) => (block.split("{")[0] ?? "").trim() === selector);
  return at?.split("{")[1] ?? "";
}

describe("the sign-in card does not move what is on screen as it grows", () => {
  it("hangs from the top of the page instead of being centred", () => {
    expect(rule(".auth")).toMatch(/justify-content:\s*flex-start/);
    expect(rule(".auth")).not.toMatch(/justify-content:\s*center/);
  });

  it("keeps the links below at the bottom of the page", () => {
    expect(rule(".auth-foot")).toMatch(/margin-top:\s*auto/);
  });
});

describe("the Site filter of the approvals does not grow when the actions come", () => {
  it("is wide enough for a site id before any is loaded, and no wider than the page", () => {
    expect(rule("select.site-filter")).toMatch(/(^|[;\s])width:\s*22em/);
    // A min-width would beat `max-width: 100%` and scroll a 320px or 360px phone sideways.
    expect(rule("select.site-filter")).not.toMatch(/min-width/);
    expect(rule("select")).toMatch(/max-width:\s*100%/);
  });

  it.each([
    [ORG_A, SITE_A],
    [ORG_B, SITE_B],
  ])("carries that width while loading and once loaded (%s)", async (org, site) => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<ActionQueue api={fake} />);
    const filter = screen.getByRole("combobox", { name: /^Site/ });
    expect(filter.classList).toContain("site-filter");
    await screen.findByRole("option", { name: site });
    expect(screen.getByRole("combobox", { name: /^Site/ }).classList).toContain("site-filter");
  });
});

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (why: unknown) => void = () => undefined;
  const promise = new Promise<T>((ok, no) => {
    resolve = ok;
    reject = no;
  });
  return { promise, resolve, reject };
}
const policyOf = (org: string, version: number): PolicyVersion => ({
  version,
  document_hash: (org === ORG_A ? "a" : "b").repeat(64),
  created_at: "2026-12-02T10:00:00.000Z",
  document: {
    schema: "levyrail.policy.v1",
    default: "REQUIRE_APPROVAL",
    rules: [{ id: `rule-of-${org}`, effect: "DENY" }],
  },
});
const unused = () => Promise.reject(new Error("not in this test"));

describe("the policy page shows what is below the policy with its first answer", () => {
  const below = () => [
    screen.queryByRole("link", { name: "Preview a draft on your past actions" }),
    screen.queryByRole("button", { name: "Review before publishing" }),
  ];

  it.each([
    [ORG_A, 3],
    [ORG_B, 7],
  ])("for %s: nothing below while the policy is read, all of it once it is", async (org, v) => {
    const read = deferred<PolicyVersion>();
    const api: PolicyApi = { getPolicy: () => read.promise };
    render(<PolicyScreen api={api} publish={{ publishPolicy: unused }} />);
    expect(below()).toEqual([null, null]);
    await act(async () => {
      read.resolve(policyOf(org, v));
      await read.promise;
    });
    expect(below().every((el) => el !== null)).toBe(true);
    expect(document.body.textContent).toContain(`rule-of-${org}`);
  });

  it("a read that failed shows the form too: the failure is the answer", async () => {
    const read = deferred<PolicyVersion>();
    render(
      <PolicyScreen api={{ getPolicy: () => read.promise }} publish={{ publishPolicy: unused }} />,
    );
    await act(async () => {
      read.reject(new TypeError("network"));
      await read.promise.catch(() => undefined);
    });
    expect(await screen.findByText("Could not read the policy.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Review before publishing" })).not.toBeNull();
  });

  it("another workspace starts again: B's form waits for B's policy, and nothing of A stays", async () => {
    const readB = deferred<PolicyVersion>();
    const { rerender } = render(
      <PolicyScreen
        api={{ getPolicy: () => Promise.resolve(policyOf(ORG_A, 3)) }}
        publish={{ publishPolicy: unused }}
      />,
    );
    await screen.findByRole("button", { name: "Review before publishing" });
    rerender(
      <PolicyScreen api={{ getPolicy: () => readB.promise }} publish={{ publishPolicy: unused }} />,
    );
    expect(below()).toEqual([null, null]);
    expect(document.body.textContent).not.toContain(`rule-of-${ORG_A}`);
    await act(async () => {
      readB.resolve(policyOf(ORG_B, 7));
      await readB.promise;
    });
    expect(below().every((el) => el !== null)).toBe(true);
  });
});

describe("the notification settings show the chat accounts with the settings", () => {
  const chatOf = (org: string, sent: string[]): ChatApi => ({
    createChatLink: unused,
    listChatIdentities: () => {
      sent.push(`list ${org}`);
      return Promise.resolve({ identities: [] });
    },
    confirmChatIdentity: unused,
    revokeChatIdentity: unused,
  });

  it.each([ORG_A, ORG_B])(
    "for %s: the chat list is read at once, and shown once the settings answer",
    async (org) => {
      const sent: string[] = [];
      const settings = deferred<Awaited<ReturnType<NotificationsApi["getNotificationSettings"]>>>();
      const api: NotificationsApi = {
        getNotificationSettings: () => settings.promise,
        putNotificationSettings: unused,
        createEmailCheck: unused,
      };
      render(<NotificationSettings api={api} chat={chatOf(org, sent)} />);
      await act(async () => {
        await Promise.resolve();
      });
      expect(sent).toEqual([`list ${org}`]);
      expect(screen.queryByRole("region", { name: "Your chat accounts" })).toBeNull();
      await act(async () => {
        settings.resolve({ chat_enabled: false, chat_ceiling: null, destinations: [] });
        await settings.promise;
      });
      expect(screen.getByRole("region", { name: "Your chat accounts" })).toBeTruthy();
      expect(sent).toEqual([`list ${org}`]);
    },
  );

  it.each([ORG_A, ORG_B])(
    "for %s: a settings read that failed shows the chat accounts too: the failure is the answer",
    async (org) => {
      const sent: string[] = [];
      const api: NotificationsApi = {
        getNotificationSettings: () => Promise.reject(new TypeError("network")),
        putNotificationSettings: unused,
        createEmailCheck: unused,
      };
      render(<NotificationSettings api={api} chat={chatOf(org, sent)} />);
      expect(await screen.findByRole("region", { name: "Your chat accounts" })).toBeTruthy();
    },
  );

  it("a chat list that failed while held back is inserted when shown, so its alert is read out", async () => {
    const settings = deferred<Awaited<ReturnType<NotificationsApi["getNotificationSettings"]>>>();
    const api: NotificationsApi = {
      getNotificationSettings: () => settings.promise,
      putNotificationSettings: unused,
      createEmailCheck: unused,
    };
    const chat: ChatApi = {
      ...chatOf(ORG_A, []),
      listChatIdentities: () => Promise.reject(new TypeError("network")),
    };
    render(<NotificationSettings api={api} chat={chat} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.body.textContent).not.toContain("Could not load your chat accounts.");
    await act(async () => {
      settings.resolve({ chat_enabled: false, chat_ceiling: null, destinations: [] });
      await settings.promise;
    });
    const alert = await screen.findByText(/^Could not load your chat accounts\./);
    expect(alert.closest('[role="alert"]')).not.toBeNull();
  });
});

describe("the publish form is reset for another publisher, not only by the page", () => {
  it("a draft and its confirmation for A are gone when only the publish API changes", async () => {
    const api: PolicyApi = { getPolicy: () => Promise.resolve(policyOf(ORG_A, 3)) };
    const { rerender } = render(<PolicyScreen api={api} publish={{ publishPolicy: unused }} />);
    const box = await screen.findByLabelText<HTMLTextAreaElement>(/^Policy document/);
    const draft = JSON.stringify({ schema: "levyrail.policy.v1", default: "DENY", rules: [] });
    fireEvent.change(box, { target: { value: draft } });
    fireEvent.click(screen.getByRole("button", { name: "Review before publishing" }));
    expect(screen.queryByRole("button", { name: "Publish this version" })).not.toBeNull();
    rerender(<PolicyScreen api={api} publish={{ publishPolicy: unused }} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("button", { name: "Publish this version" })).toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^Policy document/).value).toBe("");
  });
});

describe("the usage page shows the alerts with its first answers", () => {
  it.each([ORG_A, ORG_B])(
    "for %s: the alert list is read at once, and shown once usage, switch and keys answer",
    async (org) => {
      const fake = createFakeAccountApi(twoAccounts());
      fake.signInAs(org);
      const usage = deferred<Awaited<ReturnType<typeof fake.getUsage>>>();
      const sent: string[] = [];
      const api = {
        ...fake,
        getUsage: () => usage.promise,
        listAnomalyAlerts: () => {
          sent.push("alerts");
          return fake.listAnomalyAlerts();
        },
      };
      render(<UsageAndSwitch api={api} alerts={api} />);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(sent).toEqual(["alerts"]);
      expect(screen.queryByRole("region", { name: "Alerts" })).toBeNull();
      await act(async () => {
        usage.resolve(await fake.getUsage());
      });
      expect(await screen.findByRole("region", { name: "Alerts" })).toBeTruthy();
    },
  );

  it("a failed alert read while held back is inserted when shown, so its alert is read out", async () => {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(ORG_A);
    const usage = deferred<Awaited<ReturnType<typeof fake.getUsage>>>();
    const api = {
      ...fake,
      getUsage: () => usage.promise,
      listAnomalyAlerts: () => Promise.reject(new TypeError("network")),
    };
    render(<UsageAndSwitch api={api} alerts={api} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.textContent).not.toContain("Could not load the alerts.");
    await act(async () => {
      usage.resolve(await fake.getUsage());
    });
    const alert = await screen.findByText(/^Could not load the alerts\./);
    expect(alert.closest('[role="alert"]')).not.toBeNull();
  });
});

describe("the usage page does not hide the alerts for good behind a read that never answers", () => {
  it.each([ORG_A, ORG_B])(
    "for %s: they are shown after the wait, the usage still loading",
    async (org) => {
      const fake = createFakeAccountApi(twoAccounts());
      fake.signInAs(org);
      const api = {
        ...fake,
        getUsage: () => new Promise<never>(() => undefined), // never answers
      };
      render(<UsageAndSwitch api={api} alerts={api} settleMs={250} />);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(screen.queryByRole("region", { name: "Alerts" })).toBeNull();
      expect(await screen.findByRole("region", { name: "Alerts" })).toBeTruthy();
    },
  );
});

describe("the report page shows what is below the report with its first answer", () => {
  const brandingOf = (sent: string[], fail = false): BrandingApi => ({
    getReportBranding: () => {
      sent.push("branding");
      return fail ? Promise.reject(new TypeError("network")) : Promise.resolve(null);
    },
    setReportBranding: unused,
  });

  it("the branding is read at once and shown, with the client link, once the report answers", async () => {
    const real = createReportApi(createFakeClient());
    const read = deferred<MonthlyReport>();
    const api: ReportApi = { getReport: () => read.promise };
    const sent: string[] = [];
    render(<Report api={api} branding={brandingOf(sent)} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(sent).toEqual(["branding"]);
    expect(screen.queryByRole("region", { name: "Your brand on the client version" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Client version" })).toBeNull();
    const month = new Date().toISOString().slice(0, 7);
    const answer = await real.getReport(month);
    await act(async () => {
      read.resolve(answer);
      await read.promise;
    });
    expect(screen.getByRole("region", { name: "Your brand on the client version" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Client version" })).toBeTruthy();
  });

  it("a failed report read shows them too, and a failed branding read is inserted then", async () => {
    const sent: string[] = [];
    const read = deferred<MonthlyReport>();
    render(<Report api={{ getReport: () => read.promise }} branding={brandingOf(sent, true)} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.textContent).not.toContain("Could not read the branding");
    await act(async () => {
      read.reject(new TypeError("network"));
      await read.promise.catch(() => undefined);
    });
    expect(await screen.findByRole("link", { name: "Client version" })).toBeTruthy();
    const alert = await screen.findByText(/^Could not read the branding/);
    expect(alert.closest('[role="alert"]')).not.toBeNull();
  });
});
