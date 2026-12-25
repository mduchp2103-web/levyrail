// The files of a pack and what is served (ADR-034 §4.1, §4.2, §4.4).
import { describe, expect, it } from "vitest";
import {
  NeverSignedError,
  type PackContent,
  type PackOf,
  contentFor,
  packFiles,
  packList,
  servePack,
  signedPackList,
} from "../src/index.js";
import { ID, ISS, OF, jwks, signed, verify } from "./support.js";

const C1 = "3f0c1d2e-0000-4000-8000-000000000001";
const C2 = "3f0c1d2e-0000-4000-8000-000000000002";
const PDF = new TextEncoder().encode("%PDF-1.7 test");
const WITHHELD: PackOf = { ...OF, audience: "private_withheld" };
const PUBLIC: PackOf = { ...OF, audience: "public" };
const content: PackContent = {
  issuer: ISS,
  receipt: { id: ID, status: "VERIFIED", absent: undefined, note: "żółw" },
  signatures: ["h.p2.s", "h.p1.s"],
  keys: jwks,
  anchors: [
    // prettier-ignore
    { period: "2026-12-24", entries: [{ schema: "x" }], root: new Uint8Array(32).fill(7), token: null },
    { period: "2026-12-25", entries: [{ schema: "y" }], root: new Uint8Array(32).fill(8), token: new Uint8Array([48, 0]) },
  ], // prettier-ignore
  evidence: [{ check: "title", value: { title_sha256: "ab" } }],
  snapshots: [{ check: "title", value: { title: "Secret draft" } }],
  confirmations: [
    { id: C1, signatures: ["h.c1.s", "h.c1b.s"] },
    { id: C2, signatures: [] },
  ],
  signaturesWithheld: false,
  orgErased: false,
  stateAsOf: "2026-12-25T03:00:00.000Z",
};
const text = (files: readonly { path: string; data: Uint8Array }[], path: string) =>
  Buffer.from(files.find((f) => f.path === path)?.data ?? []).toString("utf8");
const paths = (of: PackOf, c = content) => packFiles(of, c, true).map((f) => f.path).sort(); // prettier-ignore

describe("the files", () => {
  it("each file by the table of §4.2; a public pack has no evidence and no snapshot", () => {
    const shared = [
      "README.txt",
      "anchors/2026-12-24.json",
      "anchors/2026-12-24.root",
      "anchors/2026-12-25.json",
      "anchors/2026-12-25.root",
      "anchors/2026-12-25.tst",
      `confirmations/${C1}.jws`,
      "jwks.json",
      "receipt.json",
      "receipt.jws",
    ];
    const own = [...shared, "evidence/title.json", "snapshot/title.json"].sort();
    expect([paths(OF), paths(WITHHELD), paths(PUBLIC)]).toEqual([own, own, shared]);
    const f = packFiles(OF, content, true);
    expect(text(f, "receipt.json")).toBe(`{"id":"${ID}","note":"żółw","status":"VERIFIED"}`);
    expect(text(f, "receipt.jws")).toBe("h.p2.s\nh.p1.s\n");
    expect(text(f, `confirmations/${C1}.jws`)).toBe("h.c1.s\nh.c1b.s\n");
    expect(JSON.parse(text(f, "jwks.json"))).toEqual(jwks);
    expect(text(f, "evidence/title.json")).toBe('{"title_sha256":"ab"}');
    expect(text(f, "snapshot/title.json")).toBe('{"title":"Secret draft"}');
    const bytes = (path: string) => [...(f.find((x) => x.path === path)?.data ?? [])];
    expect(text(f, "anchors/2026-12-24.json")).toBe('[{"schema":"x"}]');
    expect(text(f, "anchors/2026-12-25.json")).toBe('[{"schema":"y"}]');
    expect(bytes("anchors/2026-12-24.root")).toEqual(Array<number>(32).fill(7));
    expect(bytes("anchors/2026-12-25.root")).toEqual(Array<number>(32).fill(8));
    expect(bytes("anchors/2026-12-25.tst")).toEqual([48, 0]);
    const short = [{ period: "2026-12-24", entries: [], root: new Uint8Array(31), token: null }];
    expect(() => packFiles(OF, { ...content, anchors: short }, true)).toThrow("32 bytes");
  });

  it("an unsigned receipt has no receipt.jws, no keys and no anchors", () => {
    const bare = { ...content, signatures: [], keys: null, anchors: [], confirmations: [], snapshots: [] }; // prettier-ignore
    expect(paths(OF, bare)).toEqual(["README.txt", "evidence/title.json", "receipt.json"]);
  });
});

describe("README.txt", () => {
  const readme = (of: PackOf, isSigned = true, c = content) =>
    text(packFiles(of, c, isSigned), "README.txt");
  it("is ASCII, and says what a pass does not show, in every pack", () => {
    for (const of of [OF, WITHHELD, PUBLIC])
      for (const s of [true, false]) {
        const t = readme(of, s);
        expect(t).toMatch(/^[\n\x20-\x7e]+$/);
        expect(t.split("\n").filter((l) => l.length > 100)).toEqual([]);
        expect(t).toContain("State as of: 2026-12-25T03:00:00.000Z");
        expect(t).toContain("Never trust the jwks.json of a pack");
        expect(t).toContain("That the list is the latest: an older pack");
        expect(t).toContain("the manifest is not dated");
        expect(t).toContain("DSS reports whether that authority is qualified");
        expect(t.includes("no list of this pack was signed yet, or")).toBe(!s);
        expect(t).toContain(
          "checks each signature in this pack's .jws\n  files, and its place in the day's tree.",
        );
        expect(t).toContain("verify_evidence_pack and verify_evidence_pack_proofs, with");
        expect(t.includes("summary.pdf")).toBe(s);
        expect(t.includes("manifest.jws")).toBe(s);
        expect(t.includes("only stops new downloads")).toBe(of === PUBLIC);
        expect(t.includes("withheld from this pack")).toBe(of === WITHHELD);
        expect(t.includes("snapshot")).toBe(of !== PUBLIC);
      }
  });
  it("names the pack, the keys' address and what the verifier is to expect", () => {
    for (const [of, id] of [
      [OF, ID],
      [{ ...PUBLIC, kind: "verification" as const, receiptId: C1 }, C1],
    ] as const) {
      const t = readme(of);
      expect(t).toContain(`Receipt: ${id} (${of.kind})\nPack: ${of.audience}\n`);
      expect(t).toContain(`  ${ISS}/.well-known/levyrail-receipt-keys.json\n`);
      expect(t).toContain(
        `verifyEvidencePack(zip, keys, { expectedKind: "${of.kind}",\n    expectedReceiptId: "${id}",\n    expectedIssuer: "${ISS}" })`,
      );
      expect(t).toContain("That no receipt was left out.");
    }
  });
  it("without a place in the tree it does not say that one is checked", () => {
    const t = readme(OF, true, { ...content, anchors: [] });
    expect(t).toContain("checks each signature in this pack's .jws\n  files.\n");
    expect(t).not.toContain("day's tree");
  });
  it("an issuer or a time of another form is refused: neither can add a line", () => {
    for (const stateAsOf of [
      "now\n\nTHE LIST IS SIGNED",
      "2026-12-25",
      "2026-12-25T03:00:00+01:00",
    ])
      expect(() => readme(OF, true, { ...content, stateAsOf })).toThrow("RFC 3339 in UTC");
    for (const issuer of ["https://łódź.example", `${ISS}/`, `${ISS}\nx`, "levyrail"])
      expect(() => readme(OF, true, { ...content, issuer })).toThrow("is an origin");
  });
  it("says of an action only that its time is not shown", () => {
    const line = "That the action happened at that time.";
    expect(readme(OF)).toContain(line);
    expect(readme({ ...OF, kind: "verification" })).not.toContain(line);
  });
  it("names only the files the pack has", () => {
    const t = readme(OF, true, { ...content, anchors: [], confirmations: [], snapshots: [] });
    for (const absent of ["anchors/", "DSS", "confirmations/", "snapshot/"])
      expect(t).not.toContain(absent);
    expect(readme(WITHHELD, true, { ...content, snapshots: [] })).not.toContain("withheld from");
  });
});

describe("a sandbox action's pack (ADR-018a §2.5)", () => {
  const box = { ...content, receipt: { id: ID, sandbox: true }, signatures: [], keys: null, anchors: [], confirmations: [] }; // prettier-ignore
  it("is never signed, and README.txt does not promise a later signature", () => {
    const t = text(packFiles(OF, box, false), "README.txt");
    expect(t).toContain(
      "This is a sandbox action. Levyrail signs neither its receipt nor this list.",
    );
    expect(t).toContain("An unsigned list is not a pass.");
    expect(t).not.toContain("NOT SIGNED YET");
    expect(t).not.toContain("downloaded later");
    expect(t).toMatch(/^[\n\x20-\x7e]+$/);
    expect(() => signedPackList(OF, box, PDF)).toThrow("a sandbox action");
    const real = { ...box, receipt: { id: ID, sandbox: false } };
    expect(text(packFiles(OF, real, false), "README.txt")).toContain("NOT SIGNED YET");
  });
});

describe("a pack whose list has nothing final to sign yet (ADR-034 §4.2, test 16)", () => {
  const bare = { ...content, signatures: [], keys: null, anchors: [], confirmations: [] };
  const VERIFICATION: PackOf = { ...OF, kind: "verification" };
  const open = { ...bare, receipt: { id: ID, sandbox: false, execution: { status: "QUEUED" } } };
  const reading = { ...bare, receipt: { id: ID, state: "reading" } };
  it.each([
    ["an open action", OF, open, "signs an action's list only after its execution has ended"],
    [
      "a verification still reading",
      VERIFICATION,
      reading,
      "signs a verification's list only after",
    ],
  ])("%s: README.txt gives the reason and promises nothing", (_, of, c, reason) => {
    const t = text(packFiles(of, c, false), "README.txt");
    expect(t).toContain(reason);
    for (const promise of ["NOT SIGNED YET", "The summary comes", "summary.pdf", "pending"])
      expect(t).not.toContain(promise);
    expect(() => signedPackList(of, c, PDF)).toThrow("is not signed");
  });
  it("an erased org's pack: whatever the receipt, nothing more is signed", () => {
    for (const [of, c] of [
      [OF, content],
      [OF, { ...bare, receipt: { id: ID, sandbox: true } }],
      [VERIFICATION, { ...bare, receipt: { id: ID, state: "done" } }],
    ] as const) {
      const erased = { ...c, orgErased: true };
      const t = text(packFiles(of, erased, false), "README.txt");
      expect(t).toContain("content was erased. Levyrail signs nothing for it any more.");
      for (const promise of ["NOT SIGNED YET", "The summary comes", "summary.pdf"])
        expect(t).not.toContain(promise);
      expect(() => signedPackList(of, erased, PDF)).toThrow("an erased organization");
    }
  });
  it("the refusal to sign has its own class, so that a job can end on it", () => {
    expect(() => signedPackList(OF, open, PDF)).toThrow(NeverSignedError);
  });
  it.each(["SUCCEEDED", "FAILED", "UNKNOWN"])("an action that ended %s is signed", (status) => {
    const c = { ...bare, receipt: { id: ID, sandbox: false, execution: { status } } };
    expect(() => signedPackList(OF, c, PDF)).not.toThrow();
    expect(text(packFiles(OF, c, false), "README.txt")).toContain("NOT SIGNED YET");
  });
  it("a verification that is done is signed", () => {
    const done = { ...bare, receipt: { id: ID, state: "done" } };
    expect(() => signedPackList(VERIFICATION, done, PDF)).not.toThrow();
  });
});

describe("a public pack whose signature names the owner's host (ADR-037 §4)", () => {
  const hidden = { ...content, signatures: [], anchors: [], confirmations: [], signaturesWithheld: true }; // prettier-ignore
  it("holds no signature, no anchor and no confirmation, and README.txt says why", () => {
    expect(paths(PUBLIC, hidden)).toEqual(["README.txt", "jwks.json", "receipt.json"]);
    const t = text(packFiles(PUBLIC, hidden, true), "README.txt");
    expect(t).toContain("It names the owner's own address, so it is not public.");
    // nothing in this pack is a signature or a place in the tree, so no command is said to check one
    expect(t).not.toMatch(/proofs/i);
    expect(t).not.toContain("day's tree");
    expect(text(packFiles(PUBLIC, content, true), "README.txt")).not.toContain("owner's own");
  });
  it("refuses content that still holds one, and a private pack that withholds", () => {
    for (const left of [
      { signatures: content.signatures },
      { anchors: content.anchors },
      { confirmations: content.confirmations },
    ])
      expect(() => packFiles(PUBLIC, { ...hidden, ...left }, true)).toThrow("all of them");
    expect(() => packFiles(OF, hidden, true)).toThrow("a public pack only");
  });
});

it("the summary is drawn from what the audience may see", () => {
  const [own, withheld, open] = [OF, WITHHELD, PUBLIC].map((of) => contentFor(of, content));
  expect(own).toEqual(content);
  expect(withheld).toEqual({ ...content, snapshots: [{ check: "title", value: null }] });
  expect(open).toEqual({ ...content, evidence: [], snapshots: [] });
  // and gives the same list
  for (const of of [WITHHELD, PUBLIC])
    expect(packList(of, packFiles(of, contentFor(of, content), true)).manifest).toEqual(packList(of, packFiles(of, content, true)).manifest); // prettier-ignore
});

describe("what is served", () => {
  const stored = (of: PackOf, c = content) => {
    const l = signedPackList(of, c, PDF);
    return { manifest: l.manifest, jws: signed(of, l), summaryPdf: PDF, pending: false };
  };
  it("the stored signed list while the rows still give it, for each audience", async () => {
    for (const of of [OF, WITHHELD, PUBLIC]) {
      const r = servePack(of, content, stored(of));
      expect(r.current).toBe(true);
      const v = await verify(r.zip, of);
      expect(v).toMatchObject({ result: "valid", audience: of.audience });
      expect(v.files).toContain("summary.pdf");
    }
  });
  it("after a change, or with nothing stored: the new list, unsigned and without the old summary", async () => {
    const withdrawn = { ...content, confirmations: [{ id: C1, signatures: ["h.c1.s"] }, { id: C2, signatures: ["h.c2.s"] }] }; // prettier-ignore
    const old = stored(OF);
    for (const s of [old, null, { ...old, summaryPdf: null }, { ...old, pending: true }]) {
      const c = s === old ? withdrawn : content;
      const r = servePack(OF, c, s);
      expect(r.current).toBe(false);
      const v = await verify(r.zip);
      expect(v.result).toBe("unsigned");
      expect(v.files).toEqual(packList(OF, packFiles(OF, c, false)).listed.map((f) => f.path));
      expect(v.files).not.toContain("summary.pdf");
    }
  });
  it("never one audience's list for another", () => {
    const other: PackOf = { ...OF, receiptId: C1 };
    expect(servePack(WITHHELD, content, stored(OF)).current).toBe(false);
    expect(servePack(PUBLIC, content, stored(OF)).current).toBe(false);
    expect(servePack(other, content, stored(OF)).current).toBe(false);
  });
});
