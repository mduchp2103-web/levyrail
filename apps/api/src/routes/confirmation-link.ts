// The client's link (ADR-034 §3.2 steps 3 to 6, docs/api-spec-v1.md §6.6j):
//   POST /public/confirmations/view and POST /public/confirmations/confirm, `{ "token" }` each.
// No credential: no header or cookie is read. The token is the authority, and the tenant, the receipt
// and what a click does come from the database's own lookup of the token's hash, never from the request
// (hard rule 2). The per-IP limit of `/public/*` (app.ts) runs before both.
// The token is a bearer secret: it is hashed here and reaches no query, log line, error or answer. Every
// token that opens nothing (foreign, used, expired, voided, of a receipt with a newer version) is the
// same generic 404, byte for byte; no answer holds an id, and none that is given here is stored.
import { createHash } from "node:crypto";
import { problem } from "@levyrail/contracts";
import {
  ConfirmationConfirmRequest,
  ConfirmationConfirmedV1,
  ConfirmationViewRequest,
  ConfirmationViewV1,
} from "@levyrail/contracts/api";
import { ConfirmationDbError, confirmByLink, viewConfirmationLink } from "@levyrail/db";
import { confirmationAgencyName } from "@levyrail/notify";
import type { Context, Hono } from "hono";
import type { Env } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse, sendProblem } from "../problems.js";
import { checkBody, notFound, readBounded } from "./actions.js";

/** `{ "token": "<22 characters>" }` with room for spaces. */
const MAX_BODY = 1024;
const NO_STORE = { "Cache-Control": "no-store" } as const;

/** As the worker stores it: the SHA-256 (hex) of the 22 ASCII characters (ADR-034 §3.2 step 2). */
const hashOf = (token: string): string => createHash("sha256").update(token, "ascii").digest("hex");

type LinkBody = typeof ConfirmationViewRequest | typeof ConfirmationConfirmRequest;

/** The hash of the body's token, or the 400 of a body that is not `{ "token" }`. */
async function tokenHashOf(c: Context<Env>, schema: LinkBody): Promise<string | Response> {
  const invalid = (detail: string) => problemResponse(c, "validation_failed", { detail });
  const raw = await readBounded(c.req.raw, MAX_BODY);
  if (raw === null) return invalid("body too large");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return invalid("body is not JSON");
  }
  const body = checkBody(schema, json);
  return body instanceof Response ? body : hashOf(body.token);
}

export function registerConfirmationLinkRoutes(app: Hono<Env>, deps: ApiDeps): void {
  /** One route: `act` answers for the token's hash, or null when that token opens nothing. */
  const route = (
    name: "view" | "confirm",
    schema: LinkBody,
    act: (tokenHash: string) => Promise<Response | null>,
  ) => {
    app.post(`/public/confirmations/${name}`, async (c) => {
      const answer = async (): Promise<Response> => {
        const hash = await tokenHashOf(c, schema);
        if (hash instanceof Response) return hash;
        try {
          return (await act(hash)) ?? notFound();
        } catch (e) {
          // Never the error itself. A confirm that ends here may have been recorded, and it is not
          // tried again (hard rule 5): the page tells the person so.
          const code = e instanceof ConfirmationDbError ? (e.code ?? "no answer") : "unexpected";
          deps.logger?.error(`confirmation link: ${name} failed (${code})`);
          return sendProblem(problem("internal"));
        }
      };
      const r = await answer();
      r.headers.set("Cache-Control", NO_STORE["Cache-Control"]);
      return r;
    });
  };

  // Opening the link changes nothing, so a mail scanner that opens it does not either.
  route("view", ConfirmationViewRequest, async (hash) => {
    const v = await viewConfirmationLink(deps.db, hash);
    if (v === null) return null;
    const out: ConfirmationViewV1 = ConfirmationViewV1.parse({
      type: v.type,
      // the function finds only a receipt that is VERIFIED and signed, or was when it was confirmed
      verdict: "VERIFIED",
      checks: v.checks.map((k) => ({
        check: k.check,
        result: k.result,
        checked_at: k.checkedAt,
      })),
      signature_status: "signed",
      // by the e-mail's rule: a name that reads like a link is withheld (audit A4-2)
      agency_display_name: confirmationAgencyName(v.agencyName),
      client_confirmed_version: v.clientConfirmedVersion,
      ...(v.targetHost === null ? {} : { target_host: v.targetHost }),
    });
    return Response.json(out, { status: 200 });
  });

  // The click: the confirmation or the withdrawal, its event and the token's use commit together.
  route("confirm", ConfirmationConfirmRequest, async (hash) => {
    const done = await deps.db.transaction((tx) => confirmByLink(tx, hash));
    if (done === null) return null;
    const out = ConfirmationConfirmedV1.parse({
      as: "client",
      withdrawn: done.withdrawn,
      confirmed_at: done.confirmedAt.toISOString(),
    });
    return Response.json(out, { status: 201 });
  });
}
