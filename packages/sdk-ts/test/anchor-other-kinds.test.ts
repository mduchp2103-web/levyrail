// `verifyAnchorProof` for the two other kinds of JWS (ADR-023 §4.1 and §4.2 as amended on 25/12/2026,
// ADR-034 §3.3): a verification receipt, whose entry has the label `kid`, and a confirmation, whose
// entry has `confirmation_id` and `kid`. The leaf is the same, `salt ‖ jws`; the schema, the keys and
// the labels differ, and an entry is never read with another kind's.
import { describe, expect, it } from "vitest";
import { inclusionPath, leafHash, treeHash, verifyAnchorProof } from "../src/index.js";
import type { AnchorKind } from "../src/index.js";

type Loose = Record<string, unknown>;
const KID = "lr-202612-aabbccdd";
const CID = "5b0a4c3e-1f6d-4a8e-9c27-3d1e8f0a6b42";
const OTHER_ID = "1c7a4d2f-6e1b-4b63-8b6f-3c2a7d4e8fa1";
const TYP = {
  receipt: "levyrail-receipt+jws",
  verification: "levyrail-verification+jws",
  confirmation: "levyrail-confirmation+jws",
} as const;
const LABELS: Record<AnchorKind, Loose> = {
  receipt: { receipt_version: 1, kid: KID },
  verification: { kid: KID },
  confirmation: { confirmation_id: CID, kid: KID },
};
const KINDS = Object.keys(TYP) as AnchorKind[];
const NEW = ["verification", "confirmation"] as const;

const b64 = (x: unknown): string => Buffer.from(JSON.stringify(x)).toString("base64url");
const jwsOf = (typ: string | undefined, payload: Loose = {}): string =>
  `${b64({ alg: "EdDSA", kid: KID, typ })}.${b64({ confirmation_id: CID, receipt_version: 1, ...payload })}.${"A".repeat(86)}`;
const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

/** An entry of `kind` whose path proves `jws`, at index 5 of 16. */
const entryFor = async (jws: string, kind: AnchorKind): Promise<Loose> => {
  const salt = new Uint8Array(32).fill(0xab);
  const leaves = await Promise.all(
    Array.from({ length: 16 }, (_, i) => leafHash(new Uint8Array(40).fill(i))),
  );
  leaves[5] = await leafHash(new Uint8Array([...salt, ...Buffer.from(jws, "ascii")]));
  return {
    schema: `levyrail.${kind}_anchor.v1`,
    ...LABELS[kind],
    period: "2026-12-24",
    tree_size: 16,
    leaf_index: 5,
    salt: hex(salt),
    path: (await inclusionPath(5, leaves)).map(hex),
    root: hex(await treeHash(leaves)),
    chains: [{ chain: "eip155:84532", tx: null, status: "pending", block: null, block_time: null }],
  };
};
const check = async (jws: string, entry: unknown, kind?: AnchorKind): Promise<string> =>
  (await verifyAnchorProof(jws, entry, kind === undefined ? undefined : { kind })).result;

describe("verifyAnchorProof for each kind of JWS", () => {
  it.each(KINDS)("%s: its own schema and labels are proven", async (kind) => {
    const jws = jwsOf(TYP[kind]);
    const entry = await entryFor(jws, kind);
    expect(await verifyAnchorProof(jws, entry, { kind })).toEqual({
      result: "included",
      root: entry["root"],
      period: "2026-12-24",
      tree_size: 16,
    });
  });

  it("an entry is only ever read as the kind the caller asks for", async () => {
    for (const own of KINDS)
      for (const asked of KINDS) {
        const jws = jwsOf(TYP[own]);
        const got = await check(jws, await entryFor(jws, own), asked);
        expect(got, `${own} as ${asked}`).toBe(own === asked ? "included" : "malformed");
      }
  });

  it("the default is the receipt, as before", async () => {
    const receipt = jwsOf(TYP.receipt);
    expect(await check(receipt, await entryFor(receipt, "receipt"))).toBe("included");
    for (const kind of NEW) {
      const jws = jwsOf(TYP[kind]);
      expect(await check(jws, await entryFor(jws, kind))).toBe("malformed");
    }
  });

  it("another kind's key, or a missing one, is malformed", async () => {
    const [v, c] = [jwsOf(TYP.verification), jwsOf(TYP.confirmation)];
    const [ve, ce] = [await entryFor(v, "verification"), await entryFor(c, "confirmation")];
    expect(await check(v, { ...ve, receipt_version: 1 }, "verification")).toBe("malformed");
    expect(await check(v, { ...ve, confirmation_id: CID }, "verification")).toBe("malformed");
    const without = Object.fromEntries(Object.entries(ce).filter(([k]) => k !== "confirmation_id"));
    for (const bad of [
      without,
      { ...ce, receipt_version: 1 },
      { ...ce, confirmation_id: CID.toUpperCase() },
      { ...ce, confirmation_id: CID.slice(1) },
      { ...ce, confirmation_id: `${CID}\n` },
      { ...ce, confirmation_id: 7 },
      { ...ce, confirmation_id: null },
    ])
      expect(await check(c, bad, "confirmation")).toBe("malformed");
  });

  it("the labels are compared after the path", async () => {
    const [v, c] = [jwsOf(TYP.verification), jwsOf(TYP.confirmation)];
    const [ve, ce] = [await entryFor(v, "verification"), await entryFor(c, "confirmation")];
    const kid = "lr-202612-00000000";
    expect(await check(v, { ...ve, kid }, "verification")).toBe("label_mismatch");
    expect(await check(c, { ...ce, kid }, "confirmation")).toBe("label_mismatch");
    const other = { ...ce, confirmation_id: OTHER_ID };
    expect(await check(c, other, "confirmation")).toBe("label_mismatch");
    expect(await check(c, { ...other, root: "00".repeat(32) }, "confirmation")).toBe(
      "not_included",
    );
  });

  it("a JWS of another kind is malformed whatever its leaf is: the header's typ says the kind", async () => {
    for (const kind of NEW) {
      const own = await entryFor(jwsOf(TYP[kind]), kind);
      for (const typ of [...Object.values(TYP), "other", undefined]) {
        if (typ === TYP[kind]) continue;
        const jws = jwsOf(typ);
        // proven by the path, and not proven by it: refused at step 1 either way
        expect(await check(jws, await entryFor(jws, kind), kind), `${kind} ${typ}`).toBe(
          "malformed",
        );
        expect(await check(jws, own, kind), `${kind} ${typ}`).toBe("malformed");
      }
    }
    for (const kind of NEW) {
      const jws = jwsOf(TYP[kind]);
      expect(await check(jws, await entryFor(jws, "receipt")), kind).toBe("malformed");
    }
    // a receipt's own typ is not required here, as before: verifyReceipt checks it
    expect(await check(jwsOf("other"), await entryFor(jwsOf("other"), "receipt"))).toBe("included");
  });

  it("a verification's or a confirmation's JWS may be 22036 characters, a receipt's 22029", async () => {
    const ofLength = (typ: string, size: number): string => {
      for (let n = size - 400 < 0 ? 0 : Math.floor(((size - 400) * 3) / 4); ; n++) {
        const jws = jwsOf(typ, { pad: "x".repeat(n) });
        if (jws.length === size) return jws;
        if (jws.length > size) throw new Error(`no JWS of ${String(size)} characters`);
      }
    };
    const at = async (kind: AnchorKind, size: number) => {
      const jws = ofLength(TYP[kind], size);
      return check(jws, await entryFor(jws, kind), kind);
    };
    const fits = async (kind: AnchorKind, max: number): Promise<[string, string]> => {
      // base64url of a part is never 1 modulo 4 long, so one length of two may not exist
      const pick = (a: number, b: number) => at(kind, a).catch(() => at(kind, b));
      return [await pick(max, max - 1), await pick(max + 1, max + 2)];
    };
    expect(await fits("confirmation", 22036)).toEqual(["included", "malformed"]);
    expect(await fits("verification", 22036)).toEqual(["included", "malformed"]);
    expect(await fits("receipt", 22029)).toEqual(["included", "malformed"]);
  });

  it("an unknown kind is malformed and never throws", async () => {
    const jws = jwsOf(TYP.verification);
    const entry = await entryFor(jws, "verification");
    const receipt = jwsOf(TYP.receipt);
    const receiptEntry = await entryFor(receipt, "receipt");
    for (const kind of ["x", "toString", "__proto__", null, 1]) {
      expect(await check(jws, entry, kind as AnchorKind)).toBe("malformed");
      // nor is it read as the default
      expect(await check(receipt, receiptEntry, kind as AnchorKind)).toBe("malformed");
    }
  });
});
