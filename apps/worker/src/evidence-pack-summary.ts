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

/** Hard rule 6, as the page's `evidenced`: at least one result, and every one passes on stored evidence (`{}` is none). */
const evidenced = (r: ActionReceiptV1): boolean =>
  r.verification.results.length > 0 &&
  r.verification.results.every(
    (x) => x.result === "pass" && Object.keys(x.evidence ?? {}).length > 0,
  );

const targetOf = (r: ActionReceiptV1): Row[] => {
  const t = r.target;
  if (t.kind === "cms_post") {
    const host = t.host === undefined ? "" : `${t.host}, `;
    return [{ label: "Target", value: `${host}site ${t.site_id}, post ${t.post_id}, draft version ${t.draft_version}` }]; // prettier-ignore
  }
  const named = (r.snapshot.content as { target?: { host?: unknown; url?: unknown } } | null)
    ?.target;
  const [host, url] = [t.host ?? named?.host, t.url ?? named?.url];
  const label = r.authorization.status === "AUTHORIZED" ? "Target (as approved)" : "Target (as proposed)"; // prettier-ignore
  return [
    ...(typeof host === "string" ? [{ label, value: host }] : []),
    ...(typeof url === "string" ? [{ label: "URL", value: url }] : []),
  ];
};

/** Hard rule 7: a pending total is a word, never a figure; a reconciled one only when every line is. */
const costOf = (cost: ActionReceiptV1["cost"]): Row => {
  const { total, lines, currency } = cost;
  if (total.state === "pending") return { label: "Cost", value: "Pending" };
  const known = lines.flatMap((l) => (l.amount.state === "known" ? [{ ...l.amount, status: l.cost_status }] : [])); // prettier-ignore
  if (known.length === 0) return { label: "Cost", value: "Not applicable" };
  const reported = known.some((a) => a.basis === "customer_reported");
  return {
    label: known.every((a) => a.status === "RECONCILED") ? "Cost, reconciled" : "Cost, metered (not reconciled)", // prettier-ignore
    value: `${money(total.amount_micros, currency)}${reported ? " (self-reported by the customer)" : ""}`,
  };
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
    checks: r.verification.results,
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
    c.addressChangedSinceConfirmation ? CHANGED : "",
  ];
  return parts.join("");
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
  // The newest version comes first (ADR-018 §2).
  const [newest] = c.signatures;
  const version = newest === undefined ? null : Number(part(newest, 1)["receipt_version"]);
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
    title: receipt.type,
    status,
    signature:
      newest === undefined
        ? c.signaturesWithheld
          ? [{ text: "Signatures withheld from this pack" }]
          : [{ text: "Not signed" }]
        : [
            { text: "Signed by Levyrail · key" },
            { text: String(part(newest, 0)["kid"]), mono: true },
            { text: `· Version ${String(version)}` },
          ],
    publicUrl: facts.publicUrl,
    receipt: [{ label: "Receipt", value: of.receiptId, mono: true }, ...rows],
    checks: checks.map((x) => ({ check: x.check, result: x.result, checkedAt: at(x.checked_at) })),
    confirmations: (["agency", "client"] as const).map((party) => ({
      party: party === "agency" ? "Agency" : "Client",
      lines: facts.confirmations
        .filter((x) => x.as === party)
        .toReversed()
        .map((x) => stateLine(x, version, c.signaturesWithheld)),
    })),
    files: list.listed.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
    proof: `The proof is in the signed files of this pack, checked with an open verifier: ${joined(proofs)}.`,
  };
};
