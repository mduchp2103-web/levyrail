// The client org's confirmation address (ADR-034 §3.2, "The client's address"; docs/api-spec-v1.md §6.6j):
//   PUT  /v1/client-org/confirmation-email         { email }  → stored unchecked, a 6-digit code e-mailed
//   POST /v1/client-org/confirmation-email/check   { code }   → checked
// Session only, with the CSRF header, `admin` of the client org and the agency (`not_agency_member`
// otherwise). The org and the person are the session's, never the request's (rules 2 and 16): the address
// is the org's own, and no request names a client.
//
// Order (spec §6.3b): the credential, the lock, the session tag and CSRF (`signedInPerson`), the
// per-session limit, the role, the person (the database decides it before it reads anything, so it is
// asked about an id no receipt has), the body, then, for the `PUT`, the two code-mail limits, and only
// then the function. A refused person uses up nothing of the 5 code mails per client org and the 3 per
// address an hour (ADR §3.2); a `PUT` that ends `unchanged` counts too.
//
// The code is six digits, never logged and never in an answer: it leaves only in the mail, after the
// commit, once. A send that fails or does not answer is not sent again (rule 5); the answer is the same
// `200`, and the admin sends the same address again (unchecked: a new code replaces the old).
import { randomUUID } from "node:crypto";
import {
  CheckConfirmationEmailRequest,
  ConfirmationEmailV1,
  PutConfirmationEmailRequest,
} from "@levyrail/contracts/api";
import {
  ConfirmationDbError,
  checkClientConfirmationEmail,
  clientConfirmationEmail,
  confirmReceiptAsAgency,
  setClientConfirmationEmail,
  withOrg,
} from "@levyrail/db";
import type { Context, Hono } from "hono";
import { type Env, credentialLimit } from "../auth.js";
import type { EmailSender } from "../auth/email-sender.js";
import { keyedHash, normalizeEmail } from "../auth/identity.js";
import { requireRole } from "../auth/member-role.js";
import { createCounter, positiveInt, refusal, tooMany } from "../auth/rate-limit.js";
import { emailFailureReason } from "../auth/resend-sender.js";
import {
  confirmationCodeHmac,
  confirmationCodeMessage,
  newConfirmationCode,
} from "../confirmation-email/code.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { parseBody } from "./actions.js";
import { signedInPerson } from "./person-session.js";

export interface ConfirmationEmailRouteDeps {
  /** The one sender of the API (the sign-in e-mail's). Absent → the `PUT` answers 503 and stores nothing. */
  readonly emailSender: EmailSender;
  /** Code mails per client org an hour (ADR-034 §3.2: 5). */
  readonly orgPerHour?: number;
  /** Code mails per address an hour, across all orgs (ADR-034 §3.2: 3). */
  readonly addressPerHour?: number;
  /** Budget for one counter write, ms (default 2 000). */
  readonly hitTimeoutMs?: number;
}

const HOUR = 3600;
/** What the table accepts (`client_confirmation_emails_shape`): printable ASCII, 3 to 254 characters. */
const STORABLE = /^[!-~]{3,254}$/;
/**
 * No display-name or list syntax: a provider can read `a<victim@x.test>` or `a@x.test,b@y.test` as other
 * addresses than the string, and each prefix would be a bucket of its own for the per-address limit.
 */
const BARE = /^[^<>()[\]\\,;:"]+$/;
/** A lock or statement timeout, or a serialisation failure: nothing was written, try again. */
const BUSY = new Set(["55P03", "57014", "40001", "40P01"]);
const NO_STORE = { "Cache-Control": "no-store" } as const;

type Person = "ok" | Response;

export function registerConfirmationEmailRoutes(
  app: Hono<Env>,
  deps: ApiDeps,
  mail: ConfirmationEmailRouteDeps | undefined,
): void {
  // Without the session secret nobody can be signed in: the routes exist and refuse everyone
  // (`signedInPerson`), so the secret is read only after a session was found.
  const secretOf = (): string => {
    if (deps.session === undefined) throw new Error("no session secret");
    return deps.session.sessionSecret;
  };
  const clock = () => (deps.now ?? (() => new Date()))();
  const counter = (max: number) =>
    createCounter(deps.db, {
      windowSeconds: HOUR,
      max,
      budgetMs: positiveInt("hitTimeoutMs", mail?.hitTimeoutMs ?? 2_000),
      clock,
    });
  const perOrg = counter(positiveInt("orgPerHour", mail?.orgPerHour ?? 5));
  const perAddress = counter(positiveInt("addressPerHour", mail?.addressPerHour ?? 3));

  /** The database's own answers for a person who may not (the same words for every route). */
  const refuse = (c: Context<Env>, why: "insufficient_role" | "not_agency_member"): Response =>
    why === "insufficient_role"
      ? problemResponse(c, "insufficient_role", { required_role: "admin" })
      : problemResponse(c, "not_agency_member");

  /** `ok`, or the answer of a person who is not of the agency, decided before the body is read. */
  const person = async (c: Context<Env>, orgId: string, userId: string): Promise<Person> => {
    // The function decides the person before it looks for a receipt, so it is asked about an id that no
    // receipt has (as C16's confirmation routes do): `not_found` is "the person may go on".
    const said = await withOrg(deps.db, orgId, (tx) =>
      confirmReceiptAsAgency(tx, {
        userId,
        kind: "action",
        receiptId: randomUUID(),
        withdraws: null,
      }),
    );
    if (said.outcome === "recorded") throw new Error("a confirmation of an unknown receipt");
    if (said.outcome === "insufficient_role" || said.outcome === "not_agency_member")
      return refuse(c, said.outcome);
    if (said.outcome !== "not_found") throw new Error("unexpected answer for an unknown receipt");
    return "ok";
  };

  const busy = (c: Context<Env>, e: unknown): Response | null =>
    e instanceof ConfirmationDbError && e.code !== undefined && BUSY.has(e.code)
      ? problemResponse(c, "service_unavailable", {}, { "Retry-After": "1" })
      : null;

  const answer = (email: string, status: "unchecked" | "checked") => {
    const out = ConfirmationEmailV1.safeParse({ email, status });
    // The answer must match its contract: a mismatch is an error, never a wrong body.
    if (!out.success) throw new Error("the confirmation address does not match its contract");
    return out.data;
  };

  app.put("/v1/client-org/confirmation-email", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    const limited = await credentialLimit(deps, `session:${state.sessionId}`);
    if (limited !== null) return limited;
    const refused = requireRole(c, state.session.role, "admin");
    if (refused !== null) return refused;
    const { orgId, userId } = state.session;
    try {
      const who = await person(c, orgId, userId);
      if (who !== "ok") return who;
    } catch (e) {
      const b = busy(c, e);
      if (b !== null) return b;
      throw e;
    }
    // No sender is configured: the code could not be sent, so nothing is stored (the route exists and
    // refuses, after the person: a person who may not is told so first).
    if (mail === undefined)
      return problemResponse(c, "service_unavailable", {}, { "Retry-After": "60" });

    const body = await parseBody(c, PutConfirmationEmailRequest);
    if (body instanceof Response) return body;
    const email = normalizeEmail(body.email);
    if (email === null || !STORABLE.test(email) || !BARE.test(email))
      return problemResponse(c, "validation_failed", {
        detail:
          'the address is printable ASCII, 3 to 254 characters, with one @ and none of < > ( ) [ ] \\ , ; : "',
      });

    // The limits come after the person and the body and before the function: nothing is sent or
    // written over them. Each is its own bucket (not the sign-in's), so no `admin` can use up a stranger's
    // sign-in e-mails.
    for (const [count, bucket] of [
      [perOrg, `confirm_code_org:${orgId}`],
      [
        perAddress,
        `confirm_code_addr:${keyedHash(secretOf(), "email", `confirmation-code\n${email}`)}`,
      ],
    ] as const) {
      const hit = await count(bucket);
      if (hit === "error" || hit === "late") {
        deps.logger?.error("confirmation address: rate-limit counter unavailable");
        return refusal("service_unavailable", { "Retry-After": "5" });
      }
      if (!hit.allowed) return tooMany(hit, clock(), HOUR);
    }

    const code = newConfirmationCode();
    let outcome: Awaited<ReturnType<typeof setClientConfirmationEmail>>;
    try {
      const codeHmac = confirmationCodeHmac(secretOf(), orgId, code);
      outcome = await withOrg(deps.db, orgId, (tx) =>
        setClientConfirmationEmail(tx, { userId, email, codeHmac }),
      );
    } catch (e) {
      const b = busy(c, e);
      if (b !== null) return b;
      throw e;
    }
    if (outcome === "insufficient_role" || outcome === "not_agency_member")
      return refuse(c, outcome);
    if (outcome === "unchanged") return c.json(answer(email, "checked"), 200, NO_STORE);

    // `set`: the row is committed. Once, after the commit; never again after an unknown outcome.
    try {
      await mail.emailSender.send(confirmationCodeMessage(email, code));
    } catch (e) {
      deps.logger?.error(`confirmation address: code e-mail not sent: ${emailFailureReason(e)}`);
    }
    return c.json(answer(email, "unchecked"), 200, NO_STORE);
  });

  app.post("/v1/client-org/confirmation-email/check", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    const limited = await credentialLimit(deps, `session:${state.sessionId}`);
    if (limited !== null) return limited;
    const refused = requireRole(c, state.session.role, "admin");
    if (refused !== null) return refused;
    const { orgId, userId } = state.session;
    try {
      const who = await person(c, orgId, userId);
      if (who !== "ok") return who;
    } catch (e) {
      const b = busy(c, e);
      if (b !== null) return b;
      throw e;
    }

    const body = await parseBody(c, CheckConfirmationEmailRequest);
    if (body instanceof Response) return body;
    try {
      const codeHmac = confirmationCodeHmac(secretOf(), orgId, body.code);
      // Committed on `code_invalid` too: that is where the attempt is counted (one answer for a wrong,
      // an expired and an exhausted code).
      const result = await withOrg(deps.db, orgId, async (tx) => {
        const checked = await checkClientConfirmationEmail(tx, { userId, codeHmac });
        if (checked !== "checked") return { checked } as const;
        return { checked, now: await clientConfirmationEmail(tx, userId) } as const;
      });
      if (result.checked === "code_invalid") return problemResponse(c, "code_invalid");
      if (result.checked !== "checked") return refuse(c, result.checked);
      if (result.now.outcome !== "ok" || result.now.email === null)
        throw new Error("a checked address that cannot be read back");
      return c.json(answer(result.now.email, "checked"), 200, NO_STORE);
    } catch (e) {
      const b = busy(c, e);
      if (b !== null) return b;
      throw e;
    }
  });
}
