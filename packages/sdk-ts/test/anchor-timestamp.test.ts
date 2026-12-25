// The `timestamp` of an anchor entry (ADR-035 §3.4) in `verifyAnchorProof`: optional in every kind,
// held to the contract's closed form, and without any weight in the result. The shared vectors of
// tests/contract/fixtures/receipt-anchors/timestamps.json.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AnchorTimestamp } from "../../contracts/src/api/receipt-anchor.js";
import {
  type AnchorKind,
  checkAnchorOnChain,
  verifyAnchorProof,
  verifyEvidencePackProofs,
  verifyReceiptAnchors,
} from "../src/index.js";
import { MAX_PACK_BYTES, openPack } from "../src/pack/zip.js";
import { packOf, RID, text } from "./pack-helpers.js";

interface Case {
  readonly name: string;
  readonly kind: AnchorKind;
  readonly jws: string;
  readonly anchor: Record<string, unknown>;
  readonly expected: { readonly result: string };
}
const read = (path: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`../../../tests/contract/fixtures/${path}`, import.meta.url), "utf8"),
  );
const { cases } = read("receipt-anchors/timestamps.json") as { cases: Case[] };
const KINDS: readonly AnchorKind[] = ["receipt", "verification", "confirmation"];

describe("the timestamp of an anchor entry (ADR-035 §3.4)", () => {
  it.each(cases)("$name → $expected.result", async (c) => {
    expect(await verifyAnchorProof(c.jws, c.anchor, { kind: c.kind })).toEqual(c.expected);
  });

  it.each(cases.filter((c) => "timestamp" in c.anchor))(
    "$name: malformed exactly when the contract refuses the timestamp",
    (c) => {
      // the contract takes the year 0000; the verifiers refuse it, as in a block's time
      if (c.name === "receipt: a time in the year 0000") return;
      const ok = AnchorTimestamp.safeParse(c.anchor["timestamp"]).success;
      expect(ok).toBe(c.expected.result !== "malformed");
    },
  );

  it("covers every status in every kind", () => {
    const seen = new Set(
      cases
        .filter((c) => c.expected.result === "included")
        .map(
          (c) =>
            `${c.kind} ${String((c.anchor["timestamp"] as { status?: string } | undefined)?.status)}`,
        ),
    );
    for (const kind of KINDS)
      for (const status of ["undefined", "pending", "stamped", "failed"])
        expect(seen.has(`${kind} ${status}`), `${kind} ${status}`).toBe(true);
  });

  it("refuses the key with no value, which JSON cannot say", async () => {
    const c = cases[0] as Case;
    const anchor = { ...c.anchor, timestamp: undefined };
    expect(await verifyAnchorProof(c.jws, anchor)).toEqual({ result: "malformed" });
  });
});

describe("the other readers of an entry with a timestamp", () => {
  const stampOf = (name: string): unknown =>
    (cases.find((c) => c.name === name) as Case).anchor["timestamp"];
  const STAMPED = stampOf("receipt: stamped");
  const BAD = stampOf("receipt: a timestamp out of form");
  const [signed] = (
    read("receipt-anchors/anchors.json") as {
      cases: { jws: string; anchor: Record<string, unknown> & { chains: unknown[] } }[];
    }
  ).cases;
  if (signed === undefined) throw new Error("no vector");

  it("verifyReceiptAnchors", async () => {
    const { jwks } = read("signed-receipts/jws.json") as { jwks: Record<string, unknown> };
    const { receipt_version, kid } = signed.anchor;
    const proofOf = async (timestamp: unknown) => {
      const receipt = {
        signatures: [{ jws: signed.jws, receipt_version, kid }],
        anchors: [{ ...signed.anchor, timestamp }],
      };
      const options = { expectedIssuer: "https://api.levyrail.com" };
      const [row] = (await verifyReceiptAnchors(receipt, jwks["main"], options)).signatures;
      return [row?.signature, row?.proof?.result, row?.chains.length, row?.existed_by];
    };
    expect(await proofOf(STAMPED)).toEqual(["valid", "included", 2, null]);
    expect(await proofOf(BAD)).toEqual(["valid", "malformed", 0, null]);
  });

  it("checkAnchorOnChain", async () => {
    const check = async (timestamp: unknown) => {
      const calls: unknown[] = [];
      const { result } = await checkAnchorOnChain(
        { ...signed.anchor, timestamp },
        signed.anchor.chains[0],
        {
          rpcUrl: "https://rpc.example.com",
          expectedAnchorAddress: `0x${"ab".repeat(20)}`,
          from: "2026-12-01T00:00:00.000Z",
          fetch: (url) => {
            calls.push(url);
            return Promise.resolve(new Response("", { status: 500 }));
          },
        },
      );
      return [result, calls.length > 0];
    };
    expect(await check(STAMPED)).toEqual(["source_error", true]);
    expect(await check(BAD)).toEqual(["wrong_data", false]);
  });

  it("verifyEvidencePackProofs", async () => {
    const vectors = read("evidence-packs/packs.json") as {
      jwks: Record<string, unknown>;
      cases: { name: string; pack: string }[];
    };
    const c = vectors.cases.find((x) => x.name === "anchor: included, up to the root file");
    const pack = openPack(new Uint8Array(Buffer.from(c?.pack ?? "", "base64")));
    if (typeof pack === "string") throw new Error(pack);
    const bytes = (name: string) => pack.read(name, MAX_PACK_BYTES) as Uint8Array;
    const [entry] = JSON.parse(new TextDecoder().decode(bytes("anchors/2026-12-16.json"))) as [
      Record<string, unknown>,
    ];
    const resultsOf = async (timestamp: unknown) => {
      const { anchors } = await verifyEvidencePackProofs(
        packOf([
          ["anchors/2026-12-16.json", text(JSON.stringify([{ ...entry, timestamp }]))],
          ["anchors/2026-12-16.root", bytes("anchors/2026-12-16.root")],
          ["receipt.jws", bytes("receipt.jws")],
        ]),
        vectors.jwks["main"],
        { expectedKind: "action", expectedReceiptId: RID },
      );
      return anchors?.map((a) => a.result);
    };
    expect(await resultsOf(STAMPED)).toEqual(["included"]);
    expect(await resultsOf(BAD)).toEqual(["malformed"]);
  });
});
