// The ApiKeys flake (C11, ops #5 8065456466, run 51778758381) had siblings: six pages guard their
// reads with a "latest read" counter that nothing bumped on unmount. A read that settled after the
// page had gone still set state; React then read `window.event`, which throws once a test file's
// jsdom is torn down. Each page now drops a late answer. Every read here settles only after the
// page is unmounted and `window` is removed; no unhandled rejection may follow. Two workspaces.
import { cleanup, render } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { ActionQueue } from "../src/ActionQueue.js";
import { Activity } from "../src/Activity.js";
import { ClientReport } from "../src/ClientReport.js";
import { sampleReport } from "../src/dev/sample-report.js";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { Report } from "../src/Report.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type How = "fails" | "succeeds";

/** Every method of `api` answers only once `settle` is called: with its own answer, or an error. */
function late<T extends object>(api: T, how: How): { api: T; settle: () => void } {
  let settle: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const wrapped = new Proxy(api, {
    get(target, key, receiver) {
      const v: unknown = Reflect.get(target, key, receiver);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) =>
        gate.then(() =>
          how === "fails"
            ? Promise.reject(new Error("network"))
            : (v as (...a: unknown[]) => unknown).apply(target, args),
        );
    },
  });
  return {
    api: wrapped,
    settle: () => {
      settle();
    },
  };
}

async function unmountedThenSettled(page: (api: never) => ReactElement, api: object, how: How) {
  const l = late(api, how);
  const caught: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    caught.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    render(page(l.api as never));
    cleanup();
    vi.stubGlobal("window", undefined);
    l.settle();
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  } finally {
    vi.unstubAllGlobals();
    process.off("unhandledRejection", onUnhandled);
  }
  return caught;
}

const NOW = () => new Date("2026-12-20T12:00:00.000Z");
const report = {
  getReport: (month?: string) => Promise.resolve(sampleReport(month ?? "2026-12", NOW())),
};
const branding = {
  getReportBranding: () => Promise.resolve(null),
  setReportBranding: () => Promise.reject(new Error("no")),
};

describe.each([
  [ORG_A, ACTION_A1],
  [ORG_B, ACTION_B1],
] as const)("workspace %s: a read that settles after the page is gone", (org, id) => {
  const fake = () => {
    const f = createFakeApi(twoOrgs());
    f.signInAs(org);
    return f;
  };
  const pages: readonly [string, () => object, (api: never) => ReactElement][] = [
    ["Approvals", fake, (api) => <ActionQueue api={api} />],
    ["Activity", fake, (api) => <Activity api={api} />],
    ["the action page", fake, (api) => <ActionDetail api={api} id={id} />],
    ["the receipt", fake, (api) => <ReceiptPage api={api} id={id} />],
    ["Reports", () => report, (api) => <Report api={api} now={NOW} />],
    [
      "the client report",
      () => ({ ...report, ...branding }),
      (api) => <ClientReport api={api} now={NOW} origin="https://app.example" />,
    ],
  ];
  it.each(
    pages.flatMap(([name, api, page]) =>
      (["fails", "succeeds"] as const).map((how) => [name, how, api, page] as const),
    ),
  )("%s: the read %s late and nothing is touched", async (_name, how, api, page) => {
    expect(await unmountedThenSettled(page, api(), how)).toEqual([]);
  });
});
