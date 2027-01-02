// The public receipt (ADR-005 §2.11, docs/api-spec-v1.md §6.6): `GET /public/receipts/{public_id}`.
// No credential: no header or cookie is read, and the tenant comes from the database's own
// lookup of the id (`public_receipt_action`, run with no org in the session), never from the
// request. The per-IP limit of `/public/*` (app.ts) runs before it. Every refusal is the same
// generic 404, byte for byte; every answer is `Cache-Control: no-store`. The public id is a
// bearer link: it never reaches a log line, an error or an answer other than the one it opens.
import { problem } from "@levyrail/contracts";
import type { PublicReceiptV1 } from "@levyrail/contracts/api";
import { findPublicReceiptAction, readUndoneAt, withOrgSnapshot } from "@levyrail/db";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { sendProblem } from "../problems.js";
import { projectPublicReceipt } from "../public-receipt.js";
import { receiptAnchors } from "../receipt-anchors.js";
import { buildReceipt } from "../receipt-json.js";
import { notFound } from "./actions.js";

const NO_STORE = { "Cache-Control": "no-store" } as const;

/** The one refusal: the generic 404, with no-store. */
const refused = (): Response => {
  const r = notFound();
  r.headers.set("Cache-Control", NO_STORE["Cache-Control"]);
  return r;
};

export function registerPublicReceiptRoute(app: Hono<Env>, deps: ApiDeps): void {
  const currency = deps.costCurrency ?? "USD";

  app.get("/public/receipts/:public_id", async (c) => {
    const id = c.req.param("public_id");
    // Only the length and a NUL are checked before the database (no branch on the format).
    if (id.length !== 22 || id.includes("\0")) return refused();
    let body: PublicReceiptV1 | null;
    try {
      const found = await findPublicReceiptAction(deps.db, id);
      if (found === null) return refused();
      const { orgId, actionId } = found;
      body = await withOrgSnapshot(deps.db, orgId, async (tx) => {
        // The undo first: a signing read that fails ends the transaction, and the receipt is still served.
        const undoneAt = await readUndoneAt(tx, orgId, actionId);
        const receipt = await buildReceipt(
          tx,
          orgId,
          actionId,
          currency,
          deps.receiptIssuer ?? null,
          () => {
            deps.logger?.error("public receipt: the signing fields could not be read");
          },
        );
        const shown = projectPublicReceipt(receipt);
        if (shown === null) return null;
        const anchors = await receiptAnchors(tx, actionId, shown.signatures, "public", () => {
          deps.logger?.error("public receipt: the anchors could not be read");
        });
        // ADR-020 §13 A6, ADR-023 §4.1: unsigned, and not part of the projection that the evidence pack shares.
        return { ...shown, ...anchors, undone: undoneAt && { at: undoneAt.toISOString() } };
      });
    } catch {
      // The driver's error names the query and its parameters, the public id among them: neither
      // the error nor its message is logged or passed on, and the answer names no `instance`.
      deps.logger?.error("public receipt: the read failed");
      return sendProblem(problem("internal"), NO_STORE);
    }
    if (body === null) return refused();
    return c.json(body, 200, NO_STORE);
  });
}
