// The `anchors` field of a receipt (ADR-023 §4.1, docs/api-spec-v1.md §6.6e). It is added to the
// answer of a route and is not part of the projection that the evidence pack shares: a pack has its
// own `anchors/` files.
import { type ReceiptAnchor, ReceiptAnchors } from "@levyrail/contracts/api";
import { type Db, anchorEntries, receiptSignaturesPublic } from "@levyrail/db";

type Served = readonly { readonly receipt_version: number; readonly kid: string }[];

/**
 * One entry for each of the served `signatures` that is in a day's batch, in their order; `[]` means
 * not anchored yet. `{}` (no field) when the receipt serves no signature list, when its public view may
 * hold none (`receipt_signatures_public`, ADR-037 §4), and when the read fails: a failure is reported
 * without detail and never reads as "not anchored yet", and the receipt is still served. `tx` is the
 * receipt's own snapshot, and this is its last read: one that fails ends the transaction.
 */
export async function receiptAnchors(
  tx: Db,
  actionId: string,
  signatures: Served | undefined,
  audience: "public" | "private",
  onError: () => void,
): Promise<{ anchors?: ReceiptAnchor[] }> {
  if (signatures === undefined) return {};
  try {
    if (audience === "public" && !(await receiptSignaturesPublic(tx, actionId))) return {};
    if (signatures.length === 0) return { anchors: [] };
    const { receipt } = await anchorEntries(tx, { kind: "action", receiptId: actionId });
    return {
      anchors: ReceiptAnchors.parse(
        signatures.flatMap((s) =>
          receipt.filter(
            (a) =>
              "receipt_version" in a && a.receipt_version === s.receipt_version && a.kid === s.kid,
          ),
        ),
      ),
    };
  } catch {
    onError();
    return {};
  }
}
