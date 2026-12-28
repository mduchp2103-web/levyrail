// The text of `summary.pdf` (docs/design/pdf/summary-pdf.md §2), where it must not say more than the
// receipt holds: hard rules 6 and 7, the withheld signatures of ADR-037 §4, and a site's receipt.
import type { PublicReceiptV1 } from "@levyrail/contracts/api";
import type { ListedConfirmationRow } from "@levyrail/db";
import { type PackContent, type PackOf, packFiles, packList } from "@levyrail/evidence-pack";
import { expect, it } from "vitest";
import {
  type SummaryFacts,
  actionSummary,
  verificationSummary,
} from "../src/evidence-pack-summary.js";

const ID = "4f7c2a90-1b3e-4d5a-9c8e-2f6b1a0d7e31";
const AT = "2026-12-24T21:40:00.000Z";
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const JWS = `${b64({ kid: "lr-202612-0a1b2c3d" })}.${b64({ receipt_version: 3 })}.s`;
const pass = { result_id: "r", check: "public_url", result: "pass", checked_at: AT, evidence: { a: 1 } }; // prettier-ignore
const known = (basis: string) => ({ state: "known", amount_micros: "42118", basis });
const total = { state: "known", amount_micros: "42118" };
const receipt = {
  schema: "levyrail.receipt.v1",
  type: "cms.publish_post",
  sandbox: false,
  signatures: [{}],
  unsigned_reason: null,
  target: { kind: "cms_post", site_id: "s-1", post_id: "17", draft_version: "2", host: "nord.example" }, // prettier-ignore
  snapshot: { hash: "ab".repeat(32), content: { title: "Never in the summary" }, erased_at: null },
  authorization: { status: "AUTHORIZED", approval: { decision: "approve", approver: { display_name: "A Person" }, decided_at: AT } }, // prettier-ignore
  execution: { status: "SUCCEEDED", closed_at: AT },
  evidence_level: "verified",
  verification: { status: "VERIFIED", results: [pass] },
  cost: { currency: "USD", lines: [{ cost_status: "METERED", amount: known("provider_usage") }], total }, // prettier-ignore
};
type Over = Partial<PackContent> & { facts?: Partial<SummaryFacts>; audience?: PackOf["audience"] };
const summary = (r: object, over: Over = {}) => {
  const of: PackOf = { kind: "action", receiptId: ID, audience: over.audience ?? "private" };
  const c: PackContent = { issuer: "https://x.example", receipt: r, signatures: [JWS], keys: { keys: [] }, anchors: [], evidence: [], snapshots: [], confirmations: [], signaturesWithheld: false, orgErased: false, stateAsOf: AT, ...over }; // prettier-ignore
  const facts = { publicUrl: null, confirmations: [], ...over.facts };
  return actionSummary(of, { ...c, facts }, packList(of, packFiles(of, c, true)));
};
const rowsOf = (r: object, over: Over = {}) =>
  Object.fromEntries(summary(r, over).receipt.map((x) => [x.label, x.value]));

it("a site's receipt: its rows, the time of its approval and never the person or the content", () => {
  expect(rowsOf(receipt)).toEqual({
    Receipt: ID,
    Target: "nord.example, site s-1, post 17, draft version 2",
    "Snapshot hash": "ab".repeat(32),
    "Evidence level": "Verified: Levyrail read the target itself, found what was declared, and stored the evidence", // prettier-ignore
    Approved: "24 Dec 2026, 21:40 UTC",
    Executed: "24 Dec 2026, 21:40 UTC",
    Verified: "24 Dec 2026, 21:40 UTC",
    "Cost, metered (not reconciled)": "0.042118 USD",
  });
  expect(JSON.stringify(summary(receipt))).not.toMatch(/A Person|Never in the summary/);
});

it("VERIFIED without passing evidence for every check is UNKNOWN, checked and without a level (rule 6)", () => {
  const bad = [[], [pass, { ...pass, result: "fail" }], [{ ...pass, evidence: null }], [{ ...pass, evidence: {} }]]; // prettier-ignore
  for (const results of bad) {
    const r = { ...receipt, verification: { status: "VERIFIED", results } };
    expect(summary(r).status).toBe("UNKNOWN");
    const rows = rowsOf(r);
    expect(rows).not.toHaveProperty("Verified");
    expect(rows).not.toHaveProperty("Evidence level");
    expect("Checked" in rows).toBe(results.length > 0);
    // nor does a check without its evidence read as a pass beside it
    expect(summary(r).checks.map((x) => x.result)).toEqual(results.map((x) => (x.result === "pass" && Object.keys(x.evidence ?? {}).length === 0 ? "No stored evidence" : x.result))); // prettier-ignore
  }
  // nor does a level say verified of what did not run
  const failed = { ...receipt, execution: { status: "FAILED", closed_at: AT } };
  expect(rowsOf(failed)).toMatchObject({ Execution: "FAILED" });
  expect(rowsOf(failed)).not.toHaveProperty("Evidence level");
});

it("the cost is named by its basis; pending and not applicable are words, never a figure (rule 7)", () => {
  const cost = (lines: object[], t: object = total) => {
    const row = summary({ ...receipt, cost: { currency: "EUR", lines, total: t } }).receipt.at(-1);
    return `${row?.label ?? ""}: ${row?.value ?? ""}`;
  };
  const reconciled = { cost_status: "RECONCILED", amount: known("provider_billing") };
  const metered = { cost_status: "METERED", amount: known("provider_usage") };
  const na = { cost_status: "NOT_APPLICABLE", amount: { state: "not_applicable", note: "x" } };
  expect(cost([reconciled, na])).toBe("Cost, reconciled: 0.042118 EUR");
  expect(cost([reconciled, metered])).toBe("Cost, metered (not reconciled): 0.042118 EUR");
  expect(cost([{ ...metered, amount: known("customer_reported") }])).toBe(
    "Cost, metered (not reconciled): 0.042118 EUR (self-reported by the customer)",
  );
  expect(cost([na], { state: "known", amount_micros: "0" })).toBe("Cost: Not applicable");
  expect(cost([metered], { state: "pending", known_micros: "0" })).toBe("Cost: Pending");
  // no float on the way: more digits than a JS number holds
  expect(cost([metered], { state: "known", amount_micros: "9007199254740993000001" })).toBe("Cost, metered (not reconciled): 9007199254740993.000001 EUR"); // prettier-ignore
});

it("unsigned and withheld are said as such; a withheld confirmation shows its party, time and state only", () => {
  const c: ListedConfirmationRow = { id: ID, receiptVersion: 2, as: "client", withdraws: null, confirmedAt: new Date(AT), addressChangedSinceConfirmation: true, state: "active", signatures: [] }; // prettier-ignore
  const pub = { schema: "levyrail.public_receipt.v1", type: "http.request", snapshot: { hash: "ab".repeat(32) }, verification: { checks: [pass] } } satisfies object as unknown as PublicReceiptV1; // prettier-ignore
  const s = summary(pub, { audience: "public", signatures: [], keys: null, signaturesWithheld: true, facts: { confirmations: [c] } }); // prettier-ignore
  expect(s.signature).toEqual([
    {
      text: "Signatures withheld from this pack: the receipt names the owner's own address. The owner can show the private pack.",
    },
  ]);
  expect(s.confirmations[1]?.lines).toEqual([
    "Confirmed through a link sent to the address the agency registered for the client, 24 Dec 2026, 21:40 UTC.",
  ]);
  expect(s.receipt.map((r) => r.label)).toEqual(["Receipt", "Snapshot hash", "Verified"]);
  expect(s.proof).toBe("The proof is in the signed files of this pack, checked with an open verifier: the signed list of files."); // prettier-ignore
});

it("an unsigned current content is never under a Signed line, and no confirmation is of the current version (rule 4)", () => {
  const c: ListedConfirmationRow = { id: ID, receiptVersion: 3, as: "agency", withdraws: null, confirmedAt: new Date(AT), addressChangedSinceConfirmation: false, state: "active", signatures: [{ kid: "k", jws: "x" } as never] }; // prettier-ignore
  const of = (reason: string | null, signatures: string[]) => {
    const s = summary({ ...receipt, unsigned_reason: reason }, { signatures, facts: { confirmations: [c] } }); // prettier-ignore
    return [s.signature.map((x) => x.text).join(" "), s.confirmations[0]?.lines[0]];
  };
  const line = "Confirmed by the agency, 24 Dec 2026, 21:40 UTC · version 3";
  expect(of(null, [JWS])).toEqual(["Signed by Levyrail · key lr-202612-0a1b2c3d · Version 3", `${line}.`]); // prettier-ignore
  const older = "his receipt changed after Levyrail signed version 3 (key lr-202612-0a1b2c3d ).";
  expect(of("not_signed_yet", [JWS])).toEqual([`Not signed yet: t${older}`, `${line} (an earlier version).`]); // prettier-ignore
  expect(of("held_for_review", [JWS])[0]).toBe(
    `Not signed: held for review by Levyrail. T${older}`,
  );
  expect(of("a_new_reason", [JWS])[0]).toBe(`Not signed: t${older}`);
  expect(of("not_signed_yet", [])[0]).toBe("Not signed yet");
  expect(of("before_signing_started", [])[0]).toBe("Not signed: issued before receipt signing started"); // prettier-ignore
  expect(of("toString", [])[0]).toBe("Not signed");
});

it("a released hold is no metered cost; a charge billed after it is named as billed (rule 7)", () => {
  const cost = (lines: object[], micros: string) => {
    const t = { state: "known", amount_micros: micros };
    const row = summary({ ...receipt, cost: { currency: "USD", lines, total: t } }).receipt.at(-1);
    return `${row?.label ?? ""}: ${row?.value ?? ""}`;
  };
  const none = { cost_status: "RELEASED", amount: { state: "not_applicable", note: "hold_released" } }; // prettier-ignore
  const zero = { cost_status: "RELEASED", amount: { state: "known", amount_micros: "0", basis: "server_cap" } }; // prettier-ignore
  const billed = { cost_status: "RELEASED", amount: known("provider_billing") };
  const metered = { cost_status: "METERED", amount: known("provider_usage") };
  for (const l of [none, zero]) expect(cost([l], "0")).toBe("Cost: Nothing spent: the hold was released"); // prettier-ignore
  expect(cost([billed], "42118")).toBe("Cost, billed by the provider: 0.042118 USD");
  expect(cost([zero, metered], "42118")).toBe("Cost, metered (not reconciled): 0.042118 USD");
  expect(cost([{ ...metered, amount: known("operator_decision") }], "42118")).toBe("Cost, metered (not reconciled): 0.042118 USD (operator decision)"); // prettier-ignore
});

it("a target is the receipt's own, or that of an approved action's snapshot, and nothing else", () => {
  const rows = (target: object, content: unknown) =>
    summary({ ...receipt, target: { kind: "generic", ...target }, snapshot: { ...receipt.snapshot, content } }) // prettier-ignore
      .receipt.slice(1, 3)
      .filter((r) => /Target|URL/.test(r.label))
      .map((r) => `${r.label}: ${r.value}`);
  const [host, url, schema] = ["api.example.com", "https://api.example.com/x", "levyrail.action.v1"]; // prettier-ignore
  expect(rows({}, { schema, target: { host, url } })).toEqual([`Target (as approved): ${host}`, `URL: ${url}`]); // prettier-ignore
  expect(rows({ host, url }, { schema, target: { host: "other.example", url: "https://other.example" } })).toEqual([`Target: ${host}`, `URL: ${url}`]); // prettier-ignore
  const none = [{ schema: "other.v1", target: { host, url } }, { schema, target: { host: "", url: "" } }, { schema, target: { host: 5, url } }, { schema, target: { host } }, { schema, target: null }, "text", null]; // prettier-ignore
  for (const content of none) expect(rows({}, content)).toEqual([]);
});

it("a verification: its verdict as on its page; VERIFIED needs its last read to pass on evidence (rule 6)", () => {
  const v = { verification_id: ID, state: "done", type: "notion.create_page", provider: "notion", object_id: "obj-1", since: AT, tier: "full", verdict: "VERIFIED", code: null, matched_by: "search", duplicate_of: null, rechecks_of: null, signature: { kid: "k", jws: JWS }, created_at: AT, decided_at: AT }; // prettier-ignore
  const good = {
    check: "page_found",
    result: "pass",
    code: null,
    checked_at: AT,
    evidence: { a: 1 },
  };
  const of: PackOf = { kind: "verification", receiptId: ID, audience: "private" };
  const vs = (r: object, value: unknown, signatures = [JWS]) => {
    const c: PackContent = { issuer: "https://x.example", receipt: r, signatures, keys: { keys: [] }, anchors: [], evidence: value === null ? [] : [{ check: "page_found", value }], snapshots: [], confirmations: [], signaturesWithheld: false, orgErased: false, stateAsOf: AT }; // prettier-ignore
    const s = verificationSummary(of, { ...c, facts: { publicUrl: null, confirmations: [] } }, packList(of, packFiles(of, c, true))); // prettier-ignore
    return { ...s, rows: Object.fromEntries(s.receipt.map((x) => [x.label, x.value])) };
  };
  const pending = { ...good, result: "unknown", code: "pending" };
  const shown = vs(v, [pending, good]);
  expect([shown.title, shown.status]).toEqual(["Verification", "VERIFIED"]);
  expect(shown.receipt.map((x) => x.label)).toEqual(["Receipt", "Type", "Verdict", "Provider", "Object", "Start time", "Tier", "Asked", "Decided", "Checked by"]); // prettier-ignore
  // ids and codes are in the font of a key
  expect(shown.receipt.filter((x) => x.mono).map((x) => x.label)).toEqual(["Receipt", "Type", "Object"]); // prettier-ignore
  expect(shown.rows["Type"]).toBe("notion.create_page");
  expect(shown.rows["Verdict"]).toMatch(/^Verified\. The object is there as expected/);
  expect(shown.checks.map((x) => x.result)).toEqual(["unknown", "pass"]);
  // an action's line does not fit it
  expect(shown.notShown).toEqual([
    "That the object is right: the check compares only what it lists, as it was read.",
    "That the object is still this way: it shows what was read by the decided time.",
    "Who or what made the change, or when: the start time is given by the caller.",
    "That this is the only check, or the latest: read the live page for the current state.",
  ]);
  expect(vs(v, good).rows).toMatchObject({ Object: "obj-1 (found by a search)", "Start time": "24 Dec 2026, 21:40 UTC (given by the caller)", Tier: "Full", "Checked by": "Levyrail. Not run or approved by Levyrail." }); // prettier-ignore
  for (const value of [
    null,
    pending,
    [good, pending],
    { ...good, evidence: {} },
    { ...good, evidence: null },
  ]) {
    const s = vs(v, value);
    expect(s.status).toBe("UNVERIFIABLE");
    expect(s.rows["Verdict"]).toBe("Cannot be verified. Levyrail cannot say whether this happened. This is not a pass."); // prettier-ignore
    // a pass is shown only of the read that has its evidence, before a later one that did not pass
    expect(s.checks.some((x) => x.result === "pass")).toBe(Array.isArray(value));
  }
  expect(() => vs({ ...v, state: "reading", verdict: null, decided_at: null, signature: null }, null, [])).toThrow("still reading"); // prettier-ignore
  // decided and not signed yet: said so, with the times of each step and the verifications it names
  const [asked, other, first] = ["2026-12-24T20:00:00.000Z", "id-same", "id-first"];
  const p = vs({ ...v, signature: "pending", created_at: asked, duplicate_of: other, rechecks_of: first }, good, []); // prettier-ignore
  expect(p.signature).toEqual([{ text: "Not signed yet" }]);
  expect(p.rows).toMatchObject({ Asked: "24 Dec 2026, 20:00 UTC", Decided: "24 Dec 2026, 21:40 UTC", "Same as": other, "Re-check of": first }); // prettier-ignore
  const words = (verdict: string) => vs({ ...v, verdict, code: "x" }, pending).rows["Verdict"];
  expect(words("NOT_FOUND")).toMatch(
    /^Not found\. The connected read-only account cannot see such an object\./,
  );
  expect(words("PENDING")).toBe(
    "Pending. Not decided yet at the source. Send a new verification later.",
  );
  // signed again with a new key: the newest, as `signature` of the receipt
  const jws = (kid: string) => `${b64({ kid })}.${b64({})}.s`;
  expect(vs(v, good, [jws("old"), jws("new")]).signature.map((x) => x.text)).toEqual(["Signed by Levyrail · key", "new"]); // prettier-ignore
  expect(vs({ ...v, verdict: "MISMATCH", code: "title" }, { ...good, result: "fail" }).rows).toMatchObject({ Code: "title", Verdict: "Mismatch. The object is there but differs from what was claimed." }); // prettier-ignore
});

it("after a new signature of the same version the line names the newest key, as the receipt does", () => {
  const jws = (version: number, kid: string) => `${b64({ kid })}.${b64({ receipt_version: version })}.s`; // prettier-ignore
  // as a pack lists them: newest version first, then oldest signature first
  const s = summary(receipt, { signatures: [jws(3, "old"), jws(3, "new"), jws(2, "older")] });
  expect(s.signature.map((x) => x.text)).toEqual([
    "Signed by Levyrail · key",
    "new",
    "· Version 3",
  ]);
});

it("a source that is not that of every line is said of a part only", () => {
  const cost = (bases: string[]) => {
    const lines = bases.map((b) => ({ cost_status: "METERED", amount: known(b) }));
    return summary({ ...receipt, cost: { currency: "USD", lines, total } }).receipt.at(-1)?.value;
  };
  expect(cost(["customer_reported", "customer_reported"])).toBe("0.042118 USD (self-reported by the customer)"); // prettier-ignore
  expect(cost(["customer_reported", "provider_usage"])).toBe("0.042118 USD (partly self-reported by the customer)"); // prettier-ignore
  const mixed = [{ cost_status: "RECONCILED", amount: known("provider_billing") }, { cost_status: "RELEASED", amount: known("provider_billing") }]; // prettier-ignore
  expect(summary({ ...receipt, cost: { currency: "USD", lines: mixed, total } }).receipt.at(-1)?.label).toBe("Cost, billed by the provider"); // prettier-ignore
});

it("a fingerprint on Base is named only when the version shown is in one that is on Base", () => {
  const BASE = "eip155:8453";
  const entry = (chain: string, status: string, over: object = {}) => ({ schema: "levyrail.receipt_anchor.v1", receipt_version: 3, kid: "k", chains: [{ chain, status }], ...over }); // prettier-ignore
  const anchored = (entries: object[], token: Uint8Array | null = null, r: object = receipt) =>
    summary(r, { anchors: [{ period: "2026-12-24", entries, root: new Uint8Array(32), token }] }).proof; // prettier-ignore
  const base = "the signed list of files and the receipt's place in a daily fingerprint on Base.";
  expect(anchored([entry(BASE, "anchored")])).toContain(base);
  for (const other of [
    entry(BASE, "pending"),
    entry(BASE, "unknown"),
    entry("eip155:84532", "pending"),
    // a network that the line has no words for
    entry("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "anchored"),
    entry(BASE, "anchored", { receipt_version: 2 }),
    { schema: "levyrail.confirmation_anchor.v1", confirmation_id: ID, chains: [{ chain: BASE, status: "anchored" }] }, // prettier-ignore
  ]) {
    expect(anchored([other], new Uint8Array(1))).not.toMatch(/fingerprint|time stamp/);
  }
  // at version 1 too, a day that holds a confirmation alone is not the receipt's
  const first = `${b64({ kid: "k" })}.${b64({ receipt_version: 1 })}.s`;
  const lone = { schema: "levyrail.confirmation_anchor.v1", confirmation_id: ID, chains: [{ chain: BASE, status: "anchored" }] }; // prettier-ignore
  expect(summary(receipt, { signatures: [first], anchors: [{ period: "2026-12-24", entries: [lone], root: new Uint8Array(32), token: null }] }).proof).not.toContain("fingerprint"); // prettier-ignore
  // content that changed after the signature is in no day's tree
  expect(anchored([entry(BASE, "anchored")], null, { ...receipt, unsigned_reason: "not_signed_yet" })).not.toContain("fingerprint"); // prettier-ignore
  // a test network is named as one, never as Base
  const sepolia = anchored([entry("eip155:84532", "anchored")]);
  expect(sepolia).toContain("a daily fingerprint on Base Sepolia (test network).");
  // the authority is named as the entry names it; whether the stamp is qualified is not ours to say
  const timestamp = { status: "stamped", tsa: "CN=An Authority" };
  const stamped = anchored([entry(BASE, "anchored", { timestamp })], new Uint8Array(1));
  expect(stamped).toContain("a daily fingerprint on Base and a time stamp on that fingerprint from An Authority."); // prettier-ignore
  expect(stamped).not.toMatch(/\bEU\b|qualified/i);
  expect(anchored([entry(BASE, "anchored", { timestamp: { status: "pending", tsa: null } })])).not.toContain("time stamp"); // prettier-ignore
});

it("a verification's one version is in a day's tree by its own entry", () => {
  const v = { verification_id: ID, state: "done", type: "notion.create_page", provider: "notion", object_id: null, since: AT, tier: "full", verdict: "NOT_FOUND", code: null, matched_by: null, duplicate_of: null, rechecks_of: null, signature: { kid: "k", jws: JWS }, created_at: AT, decided_at: AT }; // prettier-ignore
  const of: PackOf = { kind: "verification", receiptId: ID, audience: "private" };
  const entry = { schema: "levyrail.verification_anchor.v1", kid: "k", chains: [{ chain: "eip155:8453", status: "anchored" }] }; // prettier-ignore
  const c: PackContent = { issuer: "https://x.example", receipt: v, signatures: [JWS], keys: { keys: [] }, anchors: [{ period: "2026-12-24", entries: [entry], root: new Uint8Array(32), token: null }], evidence: [], snapshots: [], confirmations: [], signaturesWithheld: false, orgErased: false, stateAsOf: AT }; // prettier-ignore
  const s = verificationSummary(of, { ...c, facts: { publicUrl: null, confirmations: [] } }, packList(of, packFiles(of, c, true))); // prettier-ignore
  expect(s.proof).toContain("the receipt's place in a daily fingerprint on Base.");
});

it("the stamp's authority reads as its common name, else its organisation, else the whole name (C9)", () => {
  const from = (tsa: string) => {
    const entry = { schema: "levyrail.receipt_anchor.v1", receipt_version: 3, chains: [{ chain: "eip155:8453", status: "anchored" }], timestamp: { status: "stamped", tsa } }; // prettier-ignore
    const { proof } = summary(receipt, { anchors: [{ period: "2026-12-24", entries: [entry], root: new Uint8Array(32), token: new Uint8Array(1) }] }); // prettier-ignore
    return / from (.*)\.$/.exec(proof)?.[1];
  };
  for (const [tsa, name] of [
    ["CN=Example TSA 2025,O=Example,C=PL", "Example TSA 2025"],
    ["C=PL,O=Example+CN=Second in its set", "Second in its set"],
    ["O=Example\\, Inc.,C=PL", "Example, Inc."],
    // an escaped separator is no separator, and an escaped name in a value is no name
    ["O=A\\,CN=B,C=PL", "A,CN=B"],
    // RFC 4514 writes each UTF-8 byte in hex
    ["CN=Za\\C5\\BC\\C3\\B3\\C5\\82\\C4\\87 \\\\ \\2B,C=PL", "Zażółć \\ +"],
    // no readable name: the whole string, as it is stored
    ["OU=Unit,C=PL", "OU=Unit,C=PL"],
    ["CN=#0c0141,C=PL", "CN=#0c0141,C=PL"],
    ["CN=,C=PL", "CN=,C=PL"],
    ["CN=\\FF,C=PL", "CN=\\FF,C=PL"],
  ] as const)
    expect(from(tsa)).toBe(name);
});

it("a signature or a confirmation whose only keys are revoked says so, and is no proof the verifier accepts (#1401)", () => {
  const jws = (kid: string) => `${b64({ kid })}.${b64({ receipt_version: 3 })}.s`;
  const keys = {
    keys: [
      { kid: "old", revoked_at: AT },
      { kid: "new", revoked_at: null },
    ],
  };
  const line = (signatures: string[]) => summary(receipt, { signatures, keys });
  const revoked = line([jws("old")]);
  expect(revoked.signature.map((x) => x.text)).toEqual(["Signed by Levyrail · key", "old", "· Version 3", "· key revoked 24 Dec 2026, 21:40 UTC"]); // prettier-ignore
  expect(revoked.proof).not.toContain("Levyrail's signature on the receipt");
  // signed again by a good key: nothing to say
  const again = line([jws("old"), jws("new")]);
  expect(again.signature.map((x) => x.text)).toEqual(["Signed by Levyrail · key", "new", "· Version 3"]); // prettier-ignore
  expect(again.proof).toContain("Levyrail's signature on the receipt");

  const c = (kids: string[]): ListedConfirmationRow => ({ id: ID, receiptVersion: 3, as: "agency", withdraws: null, confirmedAt: new Date(AT), addressChangedSinceConfirmation: false, state: "active", signatures: kids.map((kid) => ({ kid, jws: "x" }) as never) }); // prettier-ignore
  const said = (kids: string[]) =>
    summary(receipt, { signatures: [jws("new")], keys, facts: { confirmations: [c(kids)] } }).confirmations[0]?.lines; // prettier-ignore
  expect(said(["old"])).toEqual(["Confirmed by the agency, 24 Dec 2026, 21:40 UTC · version 3 · signed by a key revoked since."]); // prettier-ignore
  // the proof sentence names only what a verifier accepts: a confirmation that a good key signed
  const proof = (...all: string[][]) =>
    summary(receipt, { signatures: [jws("new")], keys, confirmations: [{ id: ID, signatures: [jws("old")] }] as never, facts: { confirmations: all.map(c) } }).proof; // prettier-ignore
  expect(proof(["old"])).not.toContain("the signed confirmations");
  expect(proof(["old"], ["old", "new"])).toContain("the signed confirmations");
  expect(said(["old", "new"])).toEqual(["Confirmed by the agency, 24 Dec 2026, 21:40 UTC · version 3."]); // prettier-ignore
});

it("the proof line never takes an earlier signature or confirmation for one of the current receipt (F8-4)", () => {
  const c = (over: Partial<ListedConfirmationRow> = {}): ListedConfirmationRow => ({ id: ID, receiptVersion: 3, as: "agency", withdraws: null, confirmedAt: new Date(AT), addressChangedSinceConfirmation: false, state: "active", signatures: [{ kid: "k", jws: "x" } as never], ...over }); // prettier-ignore
  const proof = (
    unsigned_reason: string | null,
    all: ListedConfirmationRow[] = [],
    over: Over = {},
  ) =>
    summary({ ...receipt, unsigned_reason }, { confirmations: all.length === 0 ? [] : ([{ id: ID, signatures: [JWS] }] as never), facts: { confirmations: all }, ...over }) // prettier-ignore
      .proof.replace(/^.*verifier: /, "");
  const list = "the signed list of files.";
  const [now, older] = ["Levyrail's signature on the receipt", "Levyrail's signature on an earlier version of the receipt"]; // prettier-ignore
  const [good, past] = ["the signed confirmations", "the signed confirmations (withdrawn or of an earlier version)"]; // prettier-ignore

  const some = "the signed confirmations (some withdrawn or of an earlier version)";

  // the receipt: signed as it is, or changed since
  expect(proof(null)).toBe(`${now} and ${list}`);
  for (const reason of ["not_signed_yet", "held_for_review", "a_new_reason"])
    expect(proof(reason)).toBe(`${older} and ${list}`);
  // changed since, and the earlier signature is by a revoked key: no verifier accepts it
  const keys = { keys: [{ kid: "lr-202612-0a1b2c3d", revoked_at: AT }] };
  expect(proof("not_signed_yet", [], { keys })).toBe(list);

  // the confirmations: one that stands, of the version shown, makes the plain words true
  const withdrawal = c({ withdraws: ID, state: null });
  const gone = c({ state: "withdrawn" });
  const early = c({ receiptVersion: 2 });
  expect(proof(null, [c()])).toBe(`${now}, ${good} and ${list}`);
  for (const other of [early, gone, withdrawal])
    expect(proof(null, [other, c()])).toBe(`${now}, ${some} and ${list}`);
  for (const all of [[early], [gone, withdrawal], [early, gone]])
    expect(proof(null, all)).toBe(`${now}, ${past} and ${list}`);
  // of the version that was signed, while the content shown is not
  expect(proof("not_signed_yet", [c()])).toBe(`${older}, ${past} and ${list}`);
  // one that stands but is not signed yet lends its words to no other
  expect(proof(null, [c({ signatures: [] }), gone])).toBe(`${now}, ${past} and ${list}`);
});
