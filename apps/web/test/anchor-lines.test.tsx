// The anchoring lines of both receipts (ADR-023 §4.1, §4.3 wording). `anchors[]` is the server's
// record, outside the signature: the page states it in the ADR's words, one line per chain, and an
// entry that does not fit C3's contract gives no line at all. Two tenants (rule 16): receipts of
// two orgs on two sites, on both pages.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { anchorLines } from "../src/anchor-lines.js";
import { AnchorNote } from "../src/AnchorNote.js";
import { createApiClient } from "../src/api.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const BASE = "eip155:8453";
const BASE_SEPOLIA = "eip155:84532";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const HEX = "a".repeat(64);

const anchored = (chain: string, blockTime: string) => ({
  chain,
  tx: chain.startsWith("eip155:") ? `0x${"1".repeat(64)}` : "5".repeat(88),
  status: "anchored",
  block: "24681012",
  block_time: blockTime,
});
const open = (chain: string, status: "pending" | "unknown") => ({
  chain,
  tx: null,
  status,
  block: null,
  block_time: null,
});
const entry = (chains: unknown[], receipt_version = 2, kid = "lr-202612-1a2b3c4d") => ({
  schema: "levyrail.receipt_anchor.v1",
  receipt_version,
  kid,
  period: "2026-12-16",
  tree_size: 64,
  leaf_index: 17,
  salt: HEX,
  path: [HEX],
  root: HEX,
  chains,
});
const lines = (anchors: unknown) => {
  const a = anchorLines(anchors);
  return a.kind === "lines" ? a.lines : a.kind;
};

describe("anchorLines: the ADR's words", () => {
  it("absent: no line (the field is planned until production anchors on mainnet)", () => {
    expect(lines(undefined)).toBe("none");
  });

  it("[]: 'Not anchored yet'", () => {
    expect(lines([])).toBe("not_yet");
  });

  it("one line per chain, in chain order, each status in its words", () => {
    expect(
      lines([entry([anchored(BASE, "2026-12-17T00:16:04.000Z"), open(SOLANA, "pending")])]),
    ).toEqual(["Anchored on Base on 2026-12-17 (UTC)", "Anchoring on Solana: in progress"]);
    expect(lines([entry([open(BASE, "unknown"), open(SOLANA, "pending")])])).toEqual([
      "Anchoring on Base: held for review",
      "Anchoring on Solana: in progress",
    ]);
  });

  it("a test network is always named as one; staging never says 'Anchored on Base'", () => {
    const shown = lines([
      entry([
        anchored(BASE_SEPOLIA, "2026-12-17T23:59:59.000Z"),
        anchored(DEVNET, "2026-12-18T00:00:00.000Z"),
      ]),
    ]);
    expect(shown).toEqual([
      "Anchored on Base Sepolia (test network) on 2026-12-17 (UTC)",
      "Anchored on Solana devnet (test network) on 2026-12-18 (UTC)",
    ]);
    expect((shown as string[]).join(" ")).not.toMatch(/on Base on|on Solana on/);
  });

  it("two signatures' entries: a chain anchored for either is anchored, at the earliest block", () => {
    expect(
      lines([
        entry([anchored(BASE, "2026-12-18T00:00:00.000Z"), open(SOLANA, "unknown")]),
        entry([anchored(BASE, "2026-12-16T00:00:00.000Z"), open(SOLANA, "pending")], 1, "lr-old"),
      ]),
    ).toEqual(["Anchored on Base on 2026-12-16 (UTC)", "Anchoring on Solana: held for review"]);
  });

  it("anything outside the contract gives no line at all, never a guess", () => {
    const bad: unknown[] = [
      null,
      "[]",
      {},
      [null],
      [{ ...entry([open(BASE, "pending")]), schema: "levyrail.receipt_anchor.v2" }],
      [entry([])],
      [entry([open("eip155:1", "pending")])], // a chain outside the closed list
      [entry([open(BASE, "sent" as "pending")])], // an internal state, not a public status
      [entry([{ ...open(BASE, "pending"), tx: `0x${"1".repeat(64)}` }])], // tx before anchored
      [entry([{ ...anchored(BASE, "2026-12-17T00:16:04.000Z"), tx: null }])],
      [entry([{ ...anchored(BASE, "2026-12-17T00:16:04.000Z"), block: 24681012 }])],
      [entry([anchored(BASE, "2026-12-17T00:16:04Z")])], // not ADR-018 §2's format
      [entry([anchored(BASE, "2026-13-17T00:16:04.000Z")])],
      [entry([open(BASE, "pending"), open(BASE, "pending")])], // one entry per chain
      [entry([open(BASE, "pending"), open(DEVNET, "pending")])], // test and main mixed
    ];
    for (const b of bad) expect([b, lines(b)]).toEqual([b, "none"]);
  });

  it("no word of rule 10", () => {
    const all = [
      ...(lines([
        entry([anchored(BASE, "2026-12-17T00:16:04.000Z"), open(SOLANA, "unknown")]),
      ]) as string[]),
      ...(lines([entry([open(BASE, "pending")])]) as string[]),
    ].join(" ");
    expect(all).not.toMatch(
      /verified on chain|immutable|tamper|certif|notari|timestamp proof|complian/i,
    );
  });
});

describe("AnchorNote", () => {
  const signed = [
    { receipt_version: 2, kid: "k", jws: "h.p.s", signed_at: "2026-12-17T00:00:00Z" },
  ];
  const group = () => screen.queryByRole("group", { name: "Anchoring" });

  it("shows the lines of a signed receipt", () => {
    render(
      <AnchorNote
        receipt={{
          signatures: signed,
          anchors: [entry([anchored(BASE, "2026-12-17T00:16:04.000Z")])],
        }}
      />,
    );
    expect(group()?.textContent).toBe("Anchored on Base on 2026-12-17 (UTC)");
  });

  it("'Not anchored yet' for a signed receipt with []", () => {
    render(<AnchorNote receipt={{ signatures: signed, anchors: [] }} />);
    expect(group()?.textContent).toBe("Not anchored yet");
  });

  it("nothing for a sandbox or an unsigned receipt: neither is ever anchored", () => {
    render(<AnchorNote receipt={{ signatures: [], anchors: [] }} />);
    render(<AnchorNote receipt={{ signatures: signed, anchors: [], sandbox: true }} />);
    expect(group()).toBeNull();
  });
});

// ---- the two pages, two orgs on two sites ----

const json = (body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
const publicReceipt = (n: string, host: string, anchors: unknown) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: `00000000-0000-4000-8000-000000000${n}`,
  type: "cms.publish_post",
  snapshot: { hash: n.repeat(64 / n.length) },
  target: { host },
  verification: {
    checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-01T00:00:01Z" }],
  },
  signatures: [{ receipt_version: 1, kid: "k1", jws: "h.p.s", signed_at: "2026-12-16T10:00:00Z" }],
  unsigned_reason: null,
  ...(anchors === undefined ? {} : { anchors }),
});

describe("the public receipt", () => {
  function show(publicId: string, body: unknown) {
    const client = createApiClient(
      (url) =>
        (url instanceof Request ? url.url : url.toString()) === `/public/receipts/${publicId}`
          ? json(body)
          : Promise.reject(new TypeError("network")),
      () => "",
    );
    render(<PublicReceiptPage client={client} publicId={publicId} />);
    return screen.findByRole("heading", { name: "Levyrail receipt" });
  }

  it("org A's receipt shows its own record; org B's, its own", async () => {
    await show(
      "pub_a",
      publicReceipt("a01", "blog-a.example", [entry([anchored(BASE, "2026-12-17T00:16:04.000Z")])]),
    );
    expect(screen.getByRole("group", { name: "Anchoring" }).textContent).toBe(
      "Anchored on Base on 2026-12-17 (UTC)",
    );
    cleanup();
    await show("pub_b", publicReceipt("b01", "shop-b.example", [entry([open(SOLANA, "pending")])]));
    expect(screen.getByRole("group", { name: "Anchoring" }).textContent).toBe(
      "Anchoring on Solana: in progress",
    );
  });

  it("without the field (today on production): no anchoring line", async () => {
    await show("pub_a", publicReceipt("a01", "blog-a.example", undefined));
    expect(screen.queryByRole("group", { name: "Anchoring" })).toBeNull();
  });
});

describe("the dashboard receipt", () => {
  function withAnchors(org: string, anchors: unknown): FakeApi {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    return {
      ...fake,
      getActionReceipt: async (id) => ({
        ...(await fake.getActionReceipt(id)),
        signatures: [
          { receipt_version: 1, kid: "k1", jws: "h.p.s", signed_at: "2026-12-16T10:00:00Z" },
        ],
        unsigned_reason: null,
        anchors,
      }),
    };
  }

  it("shows the record of each org's own action", async () => {
    render(
      <ReceiptPage api={withAnchors(ORG_A, [entry([open(BASE, "unknown")])])} id={ACTION_A1} />,
    );
    expect((await screen.findByRole("group", { name: "Anchoring" })).textContent).toBe(
      "Anchoring on Base: held for review",
    );
    cleanup();
    render(<ReceiptPage api={withAnchors(ORG_B, [])} id={ACTION_B1} />);
    expect((await screen.findByRole("group", { name: "Anchoring" })).textContent).toBe(
      "Not anchored yet",
    );
  });
});
