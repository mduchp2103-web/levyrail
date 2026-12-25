import type { ActionReceiptV1, PublicReceiptV1 } from "@levyrail/contracts/api";
import type { ListedConfirmationRow } from "@levyrail/db";
import { type PackContent, type PackList, type PackOf, summaryId } from "@levyrail/evidence-pack";
import { rational, toDecimalString } from "@levyrail/money";
import { type PackSummary, formatTime } from "@levyrail/pack-summary";

/** What the summary shows beside the pack's files, read with them (summary-pdf.md §2, items 3 and 6). */
export interface SummaryFacts {
  /** The public page, when the receipt is public at build time. */
  readonly publicUrl: string | null;
  readonly confirmations: readonly ListedConfirmationRow[];
}

type Row = PackSummary["receipt"][number];
const at = (t: string | Date): string => formatTime(new Date(t));
const money = (micros: string, currency: string): string =>
  `${toDecimalString(rational(BigInt(micros), 1_000_000n), 6).replace(/0{1,4}$/, "")} ${currency}`;

const part = (jws: string, i: number): Record<string, unknown> =>
  JSON.parse(Buffer.from(jws.split(".")[i] ?? "", "base64url").toString("utf8")) as Record<string, unknown>; // prettier-ignore

/** The evidence words of the receipt page (`apps/web/src/evidence.ts`), for a receipt that holds them. */
const LEVELS: Readonly<Record<string, string>> = {
  verified: "Verified: Levyrail read the result itself and stored the evidence",
  observed: "Observed: Levyrail saw the outcome of its own call; no independent check",
  self_reported: "Self-reported by the customer: not checked by Levyrail",
};

/** A read with no stored evidence never reads as a pass (template §2a); hard rule 6. */
const withEvidence = <R extends { result: string; evidence?: unknown }>(
  results: readonly R[],
): (Omit<R, "result"> & { result: string })[] =>
  results.map((x) => ({ ...x, result: x.result === "pass" && Object.keys(x.evidence ?? {}).length === 0 ? "No stored evidence" : x.result })); // prettier-ignore

/** Hard rule 6, as the page's `evidenced`: at least one result, and every one passes on stored evidence (`{}` is none). */
const evidenced = (r: ActionReceiptV1): boolean =>
  r.verification.results.length > 0 &&
  r.verification.results.every(
    (x) => x.result === "pass" && Object.keys(x.evidence ?? {}).length > 0,
  );

/** The target a `levyrail.action.v1` snapshot names, as the page's `approved-target.ts`; else nothing. */
const snapshotTarget = (content: unknown): { host: string; url: string } | null => {
  const c = content as { schema?: unknown; target?: { host?: unknown; url?: unknown } | null } | null; // prettier-ignore
  if (c?.schema !== "levyrail.action.v1") return null;
  const { host, url } = c.target ?? {};
  return typeof host === "string" && host !== "" && typeof url === "string" && url !== ""
    ? { host, url }
    : null;
};

/** As on the page (`SandboxNote.tsx`). */
const SANDBOX: Row = {
  label: "SANDBOX",
  value:
    "Proposed with a sandbox key. Its cost is counted against the sandbox budget, not the real one, and Levyrail made no managed call for it. That does not mean the agent's own call had no effect. Its receipt cannot be made public.",
};

const targetOf = (r: ActionReceiptV1): Row[] => {
  const t = r.target;
  if (t.kind === "cms_post") {
    const host = t.host === undefined ? "" : `${t.host}, `;
    return [{ label: "Target", value: `${host}site ${t.site_id}, post ${t.post_id}, draft version ${t.draft_version}` }]; // prettier-ignore
  }
  const own = t.host !== undefined || t.url !== undefined;
  const { host, url } = own ? t : (snapshotTarget(r.snapshot.content) ?? {});
  const approved = r.authorization.status === "AUTHORIZED";
  const label = own ? "Target" : approved ? "Target (as approved)" : "Target (as proposed)";
  return [
    ...(host === undefined ? [] : [{ label, value: host }]),
    ...(url === undefined ? [] : [{ label: "URL", value: url }]),
  ];
};

const CAPS = ["server_cap", "customer_estimate"];
const SOURCES: Readonly<Record<string, string>> = {
  customer_reported: "self-reported by the customer",
  operator_decision: "operator decision",
};

/**
 * Hard rule 7: a pending total is a word, never a figure; a reconciled one only when every line is. A
 * released hold spent nothing, so it is neither metered nor a figure; a charge billed after the release is.
 */
const costOf = (cost: ActionReceiptV1["cost"]): Row => {
  const { total, lines, currency } = cost;
  if (total.state === "pending") return { label: "Cost", value: "Pending" };
  const spent = lines.flatMap((l) =>
    l.amount.state !== "known" || (l.cost_status === "RELEASED" && CAPS.includes(l.amount.basis))
      ? []
      : [{ basis: l.amount.basis, status: l.cost_status }],
  );
  const is = (status: string) => spent.some((a) => a.status === status);
  if (spent.length === 0)
    return { label: "Cost", value: lines.some((l) => l.cost_status === "RELEASED") ? "Nothing spent: the hold was released" : "Not applicable" }; // prettier-ignore
  const label = is("METERED") ? "metered (not reconciled)" : is("RELEASED") ? "billed by the provider" : "reconciled"; // prettier-ignore
  const sources = [...new Set(spent.map((a) => a.basis))];
  const named = sources.flatMap((b) => SOURCES[b] ?? []);
  const source =
    named.length === 0 ? "" : ` (${sources.length > 1 ? "partly " : ""}${named.join(", ")})`;
  return { label: `Cost, ${label}`, value: `${money(total.amount_micros, currency)}${source}` };
};

const executed = (e: { status: string; closed_at: string | null }): Row[] =>
  e.status === "SUCCEEDED" && e.closed_at !== null
    ? [{ label: "Executed", value: at(e.closed_at) }]
    : [{ label: "Execution", value: e.status }];

/** Checked or verified at the newest time a check was made; no row before the first check. */
const checkedRow = (status: string, checks: readonly { checked_at: string }[]): Row[] => {
  const newest = checks.map((c) => c.checked_at).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1); // prettier-ignore
  return newest === undefined ? [] : [{ label: status === "VERIFIED" ? "Verified" : "Checked", value: at(newest) }]; // prettier-ignore
};

const privateParts = (r: ActionReceiptV1) => {
  const status =
    r.verification.status === "VERIFIED" && !evidenced(r) ? "UNKNOWN" : r.verification.status;
  const { approval } = r.authorization;
  const holds = status === "VERIFIED" && r.execution.status === "SUCCEEDED";
  const level = r.evidence_level;
  const levelRow =
    level === null || (level === "verified" && !holds) ? [] : [{ label: "Evidence level", value: LEVELS[level] ?? level }]; // prettier-ignore
  return {
    status,
    rows: [
      ...targetOf(r),
      { label: "Snapshot hash", value: r.snapshot.hash, mono: true },
      ...levelRow,
      // The time only: never a person's name (§2, item 4).
      ...(approval === null
        ? []
        : [{ label: approval.decision === "approve" ? "Approved" : "Rejected", value: at(approval.decided_at) }]), // prettier-ignore
      ...executed(r.execution),
      ...checkedRow(status, r.verification.results),
      costOf(r.cost),
    ],
    checks: withEvidence(r.verification.results),
  };
};

/** Only fields of `PublicReceiptV1`; a public receipt is always VERIFIED (ADR-005 §2.11). */
const publicParts = (r: PublicReceiptV1) => {
  const { approval } = r.authorization ?? { approval: null };
  const t = r.target;
  return {
    status: "VERIFIED",
    rows: [
      ...(t === undefined
        ? []
        : [{ label: "Target", value: `${t.host}${t.post_id === undefined ? "" : `, post ${t.post_id}`}` }]), // prettier-ignore
      ...(t?.link === undefined ? [] : [{ label: "URL", value: t.link }]),
      { label: "Snapshot hash", value: r.snapshot.hash, mono: true },
      ...(approval === null
        ? []
        : [{ label: "Approved", value: `${at(approval.decided_at)}, by a client approver` }]),
      ...(r.execution === undefined ? [] : executed({ ...r.execution, status: "SUCCEEDED" })),
      ...checkedRow("VERIFIED", r.verification.checks),
    ],
    checks: r.verification.checks,
  };
};

/** ADR-034 §3.3, word for word. */
const WHO = {
  agency: "by the agency",
  client: "through a link sent to the address the agency registered for the client",
} as const;
const CHANGED = " The agency changed that address after the confirmation.";

const stateLine = (c: ListedConfirmationRow, current: number | null, withheld: boolean): string => {
  const version = ` · version ${String(c.receiptVersion)}${c.receiptVersion === current ? "" : " (an earlier version)"}`; // prettier-ignore
  const parts = [
    `${c.withdraws === null ? "Confirmed" : "Withdrawn"} ${WHO[c.as]}, ${at(c.confirmedAt)}`,
    // A confirmation without its signature shows its party, time and state only (`host_private`).
    withheld ? "" : version,
    withheld || c.signatures.length > 0 ? "" : " · not signed yet",
    ".",
    c.addressChangedSinceConfirmation && !withheld ? CHANGED : "",
  ];
  return parts.join("");
};

/** Why the current content has no signature, in the words of the receipt page (`SignatureNote.tsx`). */
const UNSIGNED: ReadonlyMap<unknown, string> = new Map([
  ["sandbox", "Sandbox actions are not signed"],
  ["held_for_review", "Not signed: held for review by Levyrail"],
  ["before_signing_started", "Not signed: issued before receipt signing started"],
  ["not_signed_yet", "Not signed yet"],
]);
const WITHHELD =
  "Signatures withheld from this pack: the receipt names the owner's own address. The owner can show the private pack.";

const versionOf = (jws: string): number => Number(part(jws, 1)["receipt_version"]);

/** The signature line, and the version that is the receipt's current one: none while its content is unsigned. */
const signatureOf = (
  receipt: ActionReceiptV1 | PublicReceiptV1,
  c: PackContent,
): { current: number | null; line: PackSummary["signature"] } => {
  if (c.signaturesWithheld) return { current: null, line: [{ text: WITHHELD }] };
  // The newest version comes first, its oldest signature first (ADR-018 §2): the newest one of it.
  const version = c.signatures[0] === undefined ? null : versionOf(c.signatures[0]);
  const newest = c.signatures.findLast((x) => versionOf(x) === version);
  const why = UNSIGNED.get(receipt.unsigned_reason) ?? "Not signed";
  if (newest === undefined || version === null) return { current: null, line: [{ text: why }] };
  const kid = { text: String(part(newest, 0)["kid"]), mono: true };
  // With signatures, only `null` says that the content shown is the signed one (ADR-018 §4).
  return receipt.unsigned_reason === null
    ? { current: version, line: [{ text: "Signed by Levyrail · key" }, kid, { text: `· Version ${String(version)}` }] } // prettier-ignore
    : { current: null, line: [{ text: `${why}${why.includes(":") ? ". This" : ": this"} receipt changed after Levyrail signed version ${String(version)} (key` }, kid, { text: ").", close: true }] }; // prettier-ignore
};

const joined = (parts: readonly string[]): string =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}`;

/** The text of `summary.pdf` for these files (docs/design/pdf/summary-pdf.md §2). */
export const actionSummary = (
  of: PackOf,
  { facts, ...c }: PackContent & { readonly facts: SummaryFacts },
  list: PackList,
): PackSummary => {
  const receipt = c.receipt as ActionReceiptV1 | PublicReceiptV1;
  const { status, rows, checks } =
    receipt.schema === "levyrail.public_receipt.v1" ? publicParts(receipt) : privateParts(receipt);
  const { current, line } = signatureOf(receipt, c);
  const sandbox = "sandbox" in receipt && receipt.sandbox;
  const has = (path: RegExp) => list.files.some((f) => path.test(f.path));
  const proofs = [
    ...(has(/^receipt\.jws$/) ? ["Levyrail's signature on the receipt"] : []),
    ...(has(/^confirmations\//) ? ["the signed confirmations"] : []),
    // The summary is only ever drawn for a list that is signed next.
    "the signed list of files",
    ...(has(/^anchors\/.*\.root$/) ? ["the receipt's place in a daily fingerprint on Base"] : []),
    ...(has(/^anchors\/.*\.tst$/) ? ["an EU time stamp on that fingerprint"] : []),
  ];
  return {
    receiptId: of.receiptId,
    documentId: summaryId(of, list.listed),
    stateAsOf: new Date(c.stateAsOf),
    title: sandbox ? `${receipt.type} · SANDBOX` : receipt.type,
    status,
    signature: line,
    publicUrl: facts.publicUrl,
    receipt: [
      { label: "Receipt", value: of.receiptId, mono: true },
      ...(sandbox ? [SANDBOX] : []),
      ...rows,
    ],
    checks: checks.map((x) => ({ check: x.check, result: x.result, checkedAt: at(x.checked_at) })),
    confirmations: (["agency", "client"] as const).map((party) => ({
      party: party === "agency" ? "Agency" : "Client",
      lines: facts.confirmations
        .filter((x) => x.as === party)
        .toReversed()
        .map((x) => stateLine(x, current, c.signaturesWithheld)),
    })),
    files: list.listed.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
    proof: `The proof is in the signed files of this pack, checked with an open verifier: ${joined(proofs)}.`,
  };
};
