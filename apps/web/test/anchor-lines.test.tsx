// The anchoring lines of both receipts (ADR-023 §4.1, §4.3 wording). `anchors[]` is the server's
// record, outside the signature: the page states it in the ADR's words, one line per chain, and an
// entry that does not fit C3's contract gives no line at all. Two tenants (rule 16): receipts of
// two orgs on two sites, on both pages.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { anchorLines } from "../src/anchor-lines.js";
import { AnchorNote, anchorsBelong } from "../src/AnchorNote.js";
import { createApiClient } from "../src/api.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import { PublicReceiptPage } from "../src/PublicReceipt.js";
import { ReceiptPage } from "../src/Receipt.js";
import type { ReceiptVerifier } from "../src/receipt-verdict.js";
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
      [entry([{ ...anchored(BASE, "2026-12-17T00:16:04.000Z"), block: "024681012" }])],
      [entry([{ ...anchored(BASE, "2026-12-17T00:16:04.000Z"), tx: `0x${"A".repeat(64)}` }])],
      [entry([{ ...anchored(BASE, "2026-12-17T00:16:04.000Z"), tx: "5".repeat(88) }])], // a Solana tx on Base
      [entry([{ ...anchored(SOLANA, "2026-12-17T00:16:04.000Z"), tx: `0x${"1".repeat(64)}` }])],
      [entry([{ ...anchored(SOLANA, "2026-12-17T00:16:04.000Z"), tx: "0".repeat(88) }])], // not base58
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

describe("AnchorNote and anchorsBelong", () => {
  const group = () => screen.queryByRole("group", { name: "Anchoring" });

  it("shows the lines it is given, and 'Not anchored yet' for []", () => {
    render(<AnchorNote anchors={[entry([anchored(BASE, "2026-12-17T00:16:04.000Z")])]} />);
    expect(group()?.textContent).toBe("Anchored on Base on 2026-12-17 (UTC)");
    cleanup();
    render(<AnchorNote anchors={[]} />);
    expect(group()?.textContent).toBe("Not anchored yet");
  });

  it("only a signature that checks out, or whose key was later revoked, carries them", () => {
    const valid = { kind: "valid", version: 1, kid: "k", signedAt: "x", retired: false } as const;
    expect(anchorsBelong({ note: "standard", verdict: valid })).toBe(true);
    expect(anchorsBelong({ note: "standard", verdict: { ...valid, retired: true } })).toBe(true);
    expect(
      anchorsBelong({
        note: "standard",
        verdict: { kind: "key_revoked", revokedOn: "2026-12-10" },
      }),
    ).toBe(true);
    expect(anchorsBelong({ note: "extra", line: { kind: "key_revoked_undated" } })).toBe(true);
    expect(anchorsBelong({ note: "standard", verdict: { kind: "does_not_check_out" } })).toBe(
      false,
    );
    expect(
      anchorsBelong({ note: "standard", verdict: { kind: "unsigned", reason: "not_yet" } }),
    ).toBe(false);
    expect(
      anchorsBelong({ note: "extra", line: { kind: "unsigned_earlier_revoked", revokedOn: null } }),
    ).toBe(false);
  });
});

// ---- the two pages, two orgs on two sites, through the page's own signature check ----

const KEYS = "/.well-known/levyrail-receipt-keys.json";
const ISS = "https://api.levyrail.example";
const JWKS = { keys: [{ kty: "OKP", crv: "Ed25519", kid: "k1", x: "AAAA" }] };
const LABEL = { receipt_version: 1, kid: "k1", jws: "h.p.s", signed_at: "2026-12-16T10:00:00Z" };
const json = (body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
const VALID = {
  verdict: "valid",
  version: 1,
  kid: "k1",
  payload: {
    iss: ISS,
    receipt_version: 1,
    execution: { status: "SUCCEEDED", closed_at: "2026-12-02T09:59:00.000Z" },
    verification: { status: "VERIFIED", evidence_level: "readback", checks: [] },
  },
  older_revoked: false,
};
/** What a tampered JWS gives: the page's own check rejects it. */
const TAMPERED = { verdict: "invalid_signature", version: 1, kid: "k1" };
const says =
  (verdict: unknown): ReceiptVerifier =>
  () =>
    Promise.resolve(verdict);
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const anchoring = () => screen.queryByRole("group", { name: "Anchoring" });
const signature = () => screen.queryByRole("group", { name: "Signature" });

const publicReceipt = (n: string, host: string, anchors: unknown) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: `00000000-0000-4000-8000-000000000${n}`,
  type: "cms.publish_post",
  snapshot: { hash: n.repeat(64 / n.length) },
  target: { host },
  verification: {
    checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-01T00:00:01Z" }],
  },
  signatures: [LABEL],
  unsigned_reason: null,
  ...(anchors === undefined ? {} : { anchors }),
});

describe("the public receipt", () => {
  async function show(publicId: string, body: unknown, verdict: unknown) {
    const client = createApiClient(
      (url) => {
        const path = url instanceof Request ? url.url : url.toString();
        if (path === `/public/receipts/${publicId}`) return json(body);
        if (path === KEYS) return json(JWKS);
        return Promise.reject(new TypeError("network"));
      },
      () => "",
    );
    render(
      <PublicReceiptPage
        client={client}
        publicId={publicId}
        {...(verdict === undefined
          ? {}
          : { signatureCheck: { verifier: says(verdict), expectedIssuer: ISS } })}
      />,
    );
    await screen.findByRole("heading", { name: "Levyrail receipt" });
    await settle();
  }

  it("org A's receipt shows its own record; org B's, its own", async () => {
    const a = [entry([anchored(BASE, "2026-12-17T00:16:04.000Z")])];
    await show("pub_a", publicReceipt("a01", "blog-a.example", a), VALID);
    expect(anchoring()?.textContent).toBe("Anchored on Base on 2026-12-17 (UTC)");
    cleanup();
    const b = [entry([open(SOLANA, "pending")])];
    await show("pub_b", publicReceipt("b01", "shop-b.example", b), VALID);
    expect(anchoring()?.textContent).toBe("Anchoring on Solana: in progress");
  });

  it("a signature that does not check out carries no anchoring line, for either org", async () => {
    const a = [entry([anchored(BASE, "2026-12-17T00:16:04.000Z")])];
    await show("pub_a", publicReceipt("a01", "blog-a.example", a), TAMPERED);
    expect(signature()?.textContent).toBe("This signature does not check out");
    expect(anchoring()).toBeNull();
    cleanup();
    await show("pub_b", publicReceipt("b01", "shop-b.example", []), TAMPERED);
    expect(anchoring()).toBeNull();
  });

  it("without a signature check, or without the field: no anchoring line", async () => {
    const a = [entry([anchored(BASE, "2026-12-17T00:16:04.000Z")])];
    await show("pub_a", publicReceipt("a01", "blog-a.example", a), undefined);
    expect(anchoring()).toBeNull();
    cleanup();
    await show("pub_a", publicReceipt("a01", "blog-a.example", undefined), VALID);
    expect(anchoring()).toBeNull();
  });

  it("an unsigned receipt with []: no anchoring line, the signature line says why", async () => {
    await show(
      "pub_a",
      {
        ...publicReceipt("a01", "blog-a.example", []),
        signatures: [],
        unsigned_reason: "not_signed_yet",
      },
      VALID,
    );
    expect(signature()).not.toBeNull();
    expect(anchoring()).toBeNull();
  });
});

describe("the dashboard receipt", () => {
  function withAnchors(org: string, anchors: unknown, sandbox = false): FakeApi {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    return {
      ...fake,
      getActionReceipt: async (id) =>
        ({
          ...(await fake.getActionReceipt(id)),
          signatures: [LABEL],
          unsigned_reason: null,
          anchors,
          ...(sandbox ? { sandbox: true } : {}),
        }) as Awaited<ReturnType<FakeApi["getActionReceipt"]>>,
    };
  }
  const keys = createApiClient(
    (url) =>
      (url instanceof Request ? url.url : url.toString()) === KEYS
        ? json(JWKS)
        : Promise.reject(new TypeError("network")),
    () => "",
  );
  async function show(api: FakeApi, id: string, verdict: unknown) {
    render(
      <ReceiptPage
        api={api}
        id={id}
        keysClient={keys}
        signatureCheck={{ verifier: says(verdict), expectedIssuer: ISS }}
      />,
    );
    await screen.findByRole("region", { name: "Execution" });
    await settle();
  }

  it("shows the record of each org's own action", async () => {
    await show(withAnchors(ORG_A, [entry([open(BASE, "unknown")])]), ACTION_A1, VALID);
    expect(anchoring()?.textContent).toBe("Anchoring on Base: held for review");
    cleanup();
    await show(withAnchors(ORG_B, []), ACTION_B1, VALID);
    expect(anchoring()?.textContent).toBe("Not anchored yet");
  });

  it("a signature that does not check out carries no anchoring line, for either org", async () => {
    const a = [entry([anchored(BASE, "2026-12-17T00:16:04.000Z")])];
    await show(withAnchors(ORG_A, a), ACTION_A1, TAMPERED);
    expect(signature()?.textContent).toBe("This signature does not check out");
    expect(anchoring()).toBeNull();
    cleanup();
    await show(withAnchors(ORG_B, a), ACTION_B1, TAMPERED);
    expect(anchoring()).toBeNull();
  });

  it("a sandbox receipt carries none, whatever the verifier says", async () => {
    await show(withAnchors(ORG_A, []), ACTION_A1, VALID);
    expect(anchoring()).not.toBeNull();
    cleanup();
    await show(withAnchors(ORG_A, [], true), ACTION_A1, VALID);
    expect(anchoring()).toBeNull();
  });
});
