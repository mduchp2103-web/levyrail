import { z } from "zod";
import { VerifyResponse } from "./auth.js";

/**
 * A customer's second step at sign-in (ADR-041, **proposed**; its acceptance is the maintainer's
 * and no route is merged before it, hard rule 8). These are the bodies of its routes, `planned`:
 * none is in the OpenAPI document until it is live (ADR-041 §2.3). Behaviour is C2's.
 *
 * Every request names no person, user, org or account: the person comes from the session or from
 * the ticket and its browser cookie, the account from the session (hard rule 2).
 *
 * **Open, for the ADR (C14's list, 8178234269, point 22):** whether the first step answers `200`
 * with the ticket in the body (the draft) or `403 second_step_required` with the challenge in a
 * `__Host-` cookie only. If the `403` wins, `VerifyOrSecondStepResponse` and every `ticket` field
 * below go. The problem code `invalid_second_step` joins `src/problem.ts` (not C3's file) when the
 * ADR is accepted. Names the ADR does not give (`secret`, `otpauth_url`, `recovery_codes`,
 * `session`, and the answers of `disable` and of the requirement) are C3's proposal for it.
 */

const BASE32 = "[A-Z2-7]";

/** Six ASCII digits: a code of the authenticator app (RFC 6238, ADR-041 §2.2). */
const AppCode = z.string().regex(/^[0-9]{6}$/);

/**
 * A recovery code (ADR-041 §2.5): 12 characters of base 32 (60 random bits), shown in groups of
 * four. Typed with both dashes or none; upper case, as shown.
 */
const RecoveryCodeIn = z
  .string()
  .regex(new RegExp(`^(${BASE32}{4}-${BASE32}{4}-${BASE32}{4}|${BASE32}{12})$`));
/** As the server shows it, once: `XXXX-XXXX-XXXX`. */
const RecoveryCodeOut = z.string().regex(new RegExp(`^${BASE32}{4}-${BASE32}{4}-${BASE32}{4}$`));

/**
 * The one field that takes either (ADR-041 §2.5: "the same field as the app code"). A code of
 * another form is `400 validation_failed`; every refusal of a well-formed code is the one
 * `400 invalid_second_step` (§2.4 item 6).
 */
export const SecondStepCode = z.union([AppCode, RecoveryCodeIn]);
export type SecondStepCode = z.infer<typeof SecondStepCode>;

/** Any string up to 256 characters in a request: a bad one is `400 invalid_second_step`. */
const TicketIn = z.string().max(256);

/** 32 random bytes, base64url without padding (ADR-041 §2.4 item 3). */
const Ticket = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/**
 * What a verify route of the first step (`magic-link/verify`, `sign-in-code/verify`) answers in
 * place of a session for a person who has the step on (`required`), or who must set one up
 * (`setup`, ADR-041 §2.7). The ticket is in the body only, never in a URL; its browser cookie
 * `__Host-levyrail_second_step` comes with it. It names no person, org or session.
 */
export const SecondStepTicketResponse = z
  .object({ second_step: z.enum(["required", "setup"]), ticket: Ticket })
  .strict();
export type SecondStepTicketResponse = z.infer<typeof SecondStepTicketResponse>;

/** A verify route of the first step answers one or the other, never a mix (both are strict). */
export const VerifyOrSecondStepResponse = z.union([VerifyResponse, SecondStepTicketResponse]);
export type VerifyOrSecondStepResponse = z.infer<typeof VerifyOrSecondStepResponse>;

/**
 * `POST /v1/auth/second-step/verify` (§2.4 item 5): no session. Any string as the ticket: a
 * malformed one is the same `400 invalid_second_step` as an unknown, expired or used one. The
 * answer is `VerifyResponse`, with the cookies of the first step.
 */
export const SecondStepVerifyRequest = z
  .object({ ticket: TicketIn, code: SecondStepCode })
  .strict();
export type SecondStepVerifyRequest = z.infer<typeof SecondStepVerifyRequest>;

/**
 * `POST /v1/auth/second-step/setup` (§2.3, §2.7): from a session, with `code` when a step is
 * already on (none in the 15 minutes after a recovery sign-in); or from a `setup` ticket, with
 * `ticket` and no session. Never both.
 */
export const SecondStepSetupRequest = z
  .object({ code: SecondStepCode.optional(), ticket: TicketIn.optional() })
  .strict()
  .refine((r) => r.code === undefined || r.ticket === undefined, {
    message: "a code from a session, or a setup ticket, not both",
  });
export type SecondStepSetupRequest = z.infer<typeof SecondStepSetupRequest>;

/** 160 random bits of base 32 (§2.3). */
const Secret = z.string().regex(new RegExp(`^${BASE32}{32}$`));

/**
 * The pending secret and its `otpauth://` address, answered once (§2.3). The page draws the QR
 * from the address itself; no outside service sees it. The address carries the same secret.
 */
export const SecondStepSetupResponse = z
  .object({ secret: Secret, otpauth_url: z.string().startsWith("otpauth://totp/") })
  .strict()
  .refine(
    (r) => {
      const q = r.otpauth_url.indexOf("?");
      if (q <= 0) return false;
      const params = new URLSearchParams(r.otpauth_url.slice(q + 1));
      const secrets = params.getAll("secret");
      // the app must make the codes the server takes (§2.2): SHA-1, 6 digits, 30 seconds
      const fixed: [string, string][] = [
        ["algorithm", "SHA1"],
        ["digits", "6"],
        ["period", "30"],
      ];
      const fits = fixed.every(([k, v]) => params.getAll(k).every((x) => x === v));
      return secrets.length === 1 && secrets[0] === r.secret && fits;
    },
    {
      message: "the address carries the same secret once, and no other algorithm, digits or period",
      path: ["otpauth_url"],
    },
  );
export type SecondStepSetupResponse = z.infer<typeof SecondStepSetupResponse>;

/**
 * `POST /v1/auth/second-step/confirm` (§2.3): the six digits of the pending secret; a recovery
 * code never confirms a new app. `ticket` only for a `setup` ticket.
 */
export const SecondStepConfirmRequest = z
  .object({ code: AppCode, ticket: TicketIn.optional() })
  .strict();
export type SecondStepConfirmRequest = z.infer<typeof SecondStepConfirmRequest>;

/** Ten distinct recovery codes, shown once (§2.5). */
const RecoveryCodes = z
  .array(RecoveryCodeOut)
  .length(10)
  .refine((c) => new Set(c).size === c.length, { message: "ten distinct codes" });

/**
 * The new set; `session` only when a `setup` ticket confirmed, because the session is made then
 * (§2.7). Its cookies come with it, as after the first step.
 */
export const SecondStepConfirmResponse = z
  .object({ recovery_codes: RecoveryCodes, session: VerifyResponse.optional() })
  .strict();
export type SecondStepConfirmResponse = z.infer<typeof SecondStepConfirmResponse>;

/**
 * The body of `POST /v1/auth/second-step/disable` and `POST /v1/auth/second-step/recovery-codes`
 * (§2.3): a current code, app or recovery.
 */
export const SecondStepCodeRequest = z.object({ code: SecondStepCode }).strict();
export type SecondStepCodeRequest = z.infer<typeof SecondStepCodeRequest>;

/** `POST /v1/auth/second-step/recovery-codes`: a new set; every older code is void. */
export const SecondStepRecoveryCodesResponse = z.object({ recovery_codes: RecoveryCodes }).strict();
export type SecondStepRecoveryCodesResponse = z.infer<typeof SecondStepRecoveryCodesResponse>;

/**
 * `GET /v1/auth/second-step` (§2.3): nothing of any secret. Also proposed as the answer of
 * `disable`. Whether turning the step off voids the recovery codes is for the ADR (§2.3, C1's
 * data); this shape does not assume it.
 */
export const SecondStepStatus = z
  .object({ enabled: z.boolean(), recovery_codes_left: z.number().int().min(0).max(10) })
  .strict();
export type SecondStepStatus = z.infer<typeof SecondStepStatus>;

/**
 * `PUT /v1/account/two-step-requirement` (§2.7): the holder of the session's account, with a
 * current code so a stolen session cannot lift it. The account is the session's, never named.
 */
export const TwoStepRequirementRequest = z
  .object({ required: z.boolean(), code: SecondStepCode })
  .strict();
export type TwoStepRequirementRequest = z.infer<typeof TwoStepRequirementRequest>;

export const TwoStepRequirementResponse = z.object({ required: z.boolean() }).strict();
export type TwoStepRequirementResponse = z.infer<typeof TwoStepRequirementResponse>;
