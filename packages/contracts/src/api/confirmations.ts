import { z } from "zod";
import { EmailIn } from "./email.js";
import { ActionTypeName } from "./delegated.js";
import { OutRfc3339, Uuid, freeText } from "./common.js";
import { ConfirmationAnchor } from "./receipt-anchor.js";
import { ReceiptIssuer, ReceiptKid } from "./signed-receipt.js";

/**
 * Confirmations by agency and client (ADR-034 §3; docs/api-spec-v1.md §6.6j): a person's statement
 * "I have seen this receipt, and I confirm it", recorded and signed by Levyrail. It is not that
 * person's signature and adds no verification (rule 6, rule 10). All `planned`.
 */

/** A UUID in lower case, as signed. */
const LowerUuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** RFC 3339 UTC with exactly three fractional digits and `Z`, as every signed time (ADR-018 §2). */
const SignedTime = z.iso
  .datetime({ precision: 3 })
  .refine((t) => !t.startsWith("0000"), { message: "year 0001 or later, as both SDKs read it" });
/** 32 bytes in lower-case hex. */
const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const ConfirmationReceiptKind = z.enum(["action", "verification"]);
export const ConfirmationAs = z.enum(["agency", "client"]);
export type ConfirmationAs = z.infer<typeof ConfirmationAs>;
/**
 * How the statement was made: an agency person's session, or a link e-mailed to the address the
 * agency registered for the client. `email_link` is that link on a row written before the longer
 * name was used (ADR-034 §9); its signed bytes stay as they are.
 */
export const ConfirmationChannel = z.enum(["session", "email_link", "agency_registered_email"]);

export const CONFIRMATION_JWS_TYP = "levyrail-confirmation+jws";
/** The longest confirmation JWS: a 16 KiB payload with this header and the signature (ADR-018 §2, ADR-018a §2.4). */
export const MAX_CONFIRMATION_JWS = 22036;

/**
 * The signed payload, `levyrail.confirmation.v1` (ADR-034 §3.3): exactly these keys. No name,
 * address, user id or org id. `receipt_version` is the one integer, as in ADR-018 §2; it is `1` for
 * a verification. `withdraws` is set exactly on a withdrawal.
 */
export const ConfirmationPayload = z
  .object({
    iss: ReceiptIssuer,
    schema: z.literal("levyrail.confirmation.v1"),
    confirmation_id: LowerUuid,
    receipt_kind: ConfirmationReceiptKind,
    receipt_id: LowerUuid,
    receipt_version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    receipt_payload_sha256: Sha256Hex,
    as: ConfirmationAs,
    channel: ConfirmationChannel,
    withdraws: LowerUuid.nullable(),
    confirmed_at: SignedTime,
  })
  .strict()
  .superRefine((p, ctx) => {
    // an agency confirms in a session; a client only through the link (ADR-034 §3.2)
    if ((p.as === "agency") !== (p.channel === "session"))
      ctx.addIssue({
        code: "custom",
        path: ["channel"],
        message: "agency is session, client is email_link or agency_registered_email",
      });
    if (p.receipt_kind === "verification" && p.receipt_version !== 1)
      ctx.addIssue({
        code: "custom",
        path: ["receipt_version"],
        message: "a verification is version 1",
      });
    if (p.withdraws === p.confirmation_id)
      ctx.addIssue({
        code: "custom",
        path: ["withdraws"],
        message: "a row cannot withdraw itself",
      });
  });
export type ConfirmationPayload = z.infer<typeof ConfirmationPayload>;

/** Where a confirmation's signature stands; `pending` until the worker signs it (ADR-018a). */
export const ConfirmationSignatureStatus = z.enum(["pending", "signed"]);

/**
 * One confirmation or withdrawal, as `POST …/confirmations` answers it. Who made it is not in the
 * answer: the words are "Confirmed by the agency" (ADR-034 §3.3).
 */
const ConfirmationV1Fields = {
  id: Uuid,
  receipt_kind: ConfirmationReceiptKind,
  receipt_id: Uuid,
  receipt_version: z.number().int().min(1),
  as: ConfirmationAs,
  channel: ConfirmationChannel,
  withdraws: Uuid.nullable(),
  confirmed_at: OutRfc3339,
  signature_status: ConfirmationSignatureStatus,
};
const roleChannel = (c: { as: string; channel: string }): boolean =>
  (c.as === "agency") === (c.channel === "session");

export const ConfirmationV1 = z
  .object(ConfirmationV1Fields)
  .strict()
  .refine(roleChannel, {
    path: ["channel"],
    message: "agency is session, client is email_link or agency_registered_email",
  });
export type ConfirmationV1 = z.infer<typeof ConfirmationV1>;

/** One signature of a confirmation; a re-signing after a revocation adds one (ADR-018a §2.7). */
const ConfirmationSignature = z
  .object({
    kid: ReceiptKid,
    jws: z
      .string()
      .max(MAX_CONFIRMATION_JWS)
      .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
    signed_at: OutRfc3339,
  })
  .strict();

/**
 * A row on the list: the row, its signatures once signed (`[]` while `pending`), and the
 * `levyrail.confirmation_anchor.v1` entries of those signatures (`[]` until anchored).
 */
export const ListedConfirmation = z
  .object({
    ...ConfirmationV1Fields,
    signatures: z.array(ConfirmationSignature).max(16),
    anchors: z.array(ConfirmationAnchor).max(16),
    /**
     * A client withdrawal whose link went to an address checked after the confirmation it withdraws
     * (ADR-034 §3.2, "Except through the address"). Not signed; false on every other row.
     */
    address_changed_since_confirmation: z.boolean(),
  })
  .strict()
  .superRefine((c, ctx) => {
    const fail = (path: string, message: string) => {
      ctx.addIssue({ code: "custom", path: [path], message });
    };
    if (!roleChannel(c))
      fail("channel", "agency is session, client is email_link or agency_registered_email");
    if (c.address_changed_since_confirmation && (c.as !== "client" || c.withdraws === null))
      fail("address_changed_since_confirmation", "only on a client withdrawal");
    if (c.signatures.length > 0 !== (c.signature_status === "signed"))
      fail("signatures", "signatures exactly when signature_status is signed");
    const kids = c.signatures.map((x) => x.kid);
    if (new Set(kids).size !== kids.length) fail("signatures", "one signature per kid");
    const anchored = c.anchors.map((x) => x.kid);
    if (new Set(anchored).size !== anchored.length) fail("anchors", "a signature is anchored once");
    for (const x of c.anchors) {
      if (x.confirmation_id !== c.id.toLowerCase())
        fail("anchors", "an entry names this row's confirmation");
      if (!kids.includes(x.kid)) fail("anchors", "an entry names one of this row's signatures");
    }
  });

const State = z.enum(["active", "withdrawn"]);
const ConfirmationState = z
  .object({ confirmation_id: Uuid, as: ConfirmationAs, status: State })
  .strict();

/**
 * `GET /v1/{actions|verifications}/{id}/confirmations` (ADR-034 §3.2, the signing amendment): every
 * row, oldest first, and one state per confirmation (not per withdrawal): `withdrawn` exactly when a
 * row's `withdraws` names it. No person, no address.
 */
export const ConfirmationList = z
  .object({
    data: z.array(ListedConfirmation).max(1000),
    state: z.array(ConfirmationState).max(1000),
  })
  .strict()
  .superRefine((l, ctx) => {
    const fail = (message: string) => {
      ctx.addIssue({ code: "custom", path: ["state"], message });
    };
    for (let i = 1; i < l.data.length; i++)
      if ((l.data[i]?.confirmed_at ?? "") < (l.data[i - 1]?.confirmed_at ?? ""))
        ctx.addIssue({ code: "custom", path: ["data", i], message: "oldest first" });
    const confirmations = l.data.filter((d) => d.withdraws === null);
    for (const w of l.data)
      if (w.withdraws !== null && !confirmations.some((c) => c.id === w.withdraws && c.as === w.as))
        fail("a withdrawal names a confirmation of the list, on its own side");
    const withdrawn = new Set(l.data.map((d) => d.withdraws).filter((w) => w !== null));
    if (l.state.length !== confirmations.length) fail("one state per confirmation");
    for (const c of confirmations) {
      const [st, ...more] = l.state.filter((x) => x.confirmation_id === c.id);
      if (st === undefined || more.length > 0) fail("one state per confirmation");
      else if (st.as !== c.as) fail("the state's side is the row's");
      else if ((st.status === "withdrawn") !== withdrawn.has(c.id))
        fail("withdrawn exactly when a withdrawal names it");
    }
  });
export type ConfirmationList = z.infer<typeof ConfirmationList>;

/**
 * One confirmation on a public receipt whose `signatures` is `[]` (`host_private`, ADR-037 §4): its
 * state only, never a JWS or an anchor entry, as `PublicReceiptV1.confirmations` carries it.
 */
export const PublicConfirmation = z
  .object({
    as: ConfirmationAs,
    confirmed_at: OutRfc3339,
    status: State,
    /** Its withdrawal went through an address changed after it; only on a withdrawn client one. */
    address_changed_since_confirmation: z.boolean(),
  })
  .strict()
  .refine(
    (c) => !c.address_changed_since_confirmation || (c.as === "client" && c.status === "withdrawn"),
    {
      path: ["address_changed_since_confirmation"],
      message: "only on a withdrawn client confirmation",
    },
  );

/**
 * `POST …/confirmations`: confirm as the agency, or withdraw an agency confirmation. `receipt_version`
 * is the version the person saw; when it is not the current one, the answer is
 * `409 receipt_version_changed` (ADR-034 §3.2). A withdrawal takes no version.
 */
export const CreateConfirmationRequest = z.union([
  z
    .object({
      as: z.literal("agency"),
      receipt_version: z.number().int().min(1).max(2_147_483_647).optional(),
    })
    .strict(),
  z.object({ withdraws: Uuid }).strict(),
]);
export type CreateConfirmationRequest = z.infer<typeof CreateConfirmationRequest>;

/** `POST …/confirmation-requests` takes an empty object: the client is the receipt's own org. */
export const CreateConfirmationLinkRequest = z.object({}).strict();

/** A request e-mailed to the client org's checked address; the address is not in the answer. */
export const ConfirmationLinkRequestV1 = z
  .object({
    id: Uuid,
    receipt_kind: ConfirmationReceiptKind,
    receipt_id: Uuid,
    status: z.enum(["open", "used", "expired", "voided"]),
    created_at: OutRfc3339,
    expires_at: OutRfc3339,
  })
  .strict();
export type ConfirmationLinkRequestV1 = z.infer<typeof ConfirmationLinkRequestV1>;

/** The client org's confirmation address (`admin` only), as every address the API takes (spec §6.1). */
export const PutConfirmationEmailRequest = z.object({ email: EmailIn }).strict();
export const CheckConfirmationEmailRequest = z
  .object({ code: z.string().regex(/^[0-9]{6}$/) })
  .strict();
export const ConfirmationEmailV1 = z
  .object({
    email: z.string().max(254).nullable(),
    status: z.enum(["none", "unchecked", "checked"]),
  })
  .strict()
  .refine((e) => (e.email === null) === (e.status === "none"), {
    message: "an address exactly when status is not none",
  });
export type ConfirmationEmailV1 = z.infer<typeof ConfirmationEmailV1>;

/**
 * The link token: 128 random bits in base64url, 22 characters. It arrives in the URL fragment and
 * is sent only in a `POST` body (ADR-034 §3.2).
 */
export const ConfirmationToken = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
export const ConfirmationViewRequest = z.object({ token: ConfirmationToken }).strict();
/** The click takes the token only (ADR-034 §3.2, step 4). */
export const ConfirmationConfirmRequest = z.object({ token: ConfirmationToken }).strict();

/**
 * `POST /public/confirmations/view`: the link page's own allowlist (ADR-034 §3.2). Never the
 * payload, cost, policy, user, agent or key ids, or the address. It shows the version the click
 * would act on: the current one, or the confirmed one when `client_confirmed_version` is set.
 */
export const ConfirmationViewV1 = z
  .object({
    type: ActionTypeName,
    /** Only a `VERIFIED`, signed receipt can be confirmed (ADR-034 §3.2). */
    verdict: z.literal("VERIFIED"),
    checks: z
      .array(
        z
          .object({
            check: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
            result: z.enum(["pass", "fail", "unknown"]),
            checked_at: OutRfc3339,
          })
          .strict(),
      )
      .min(1)
      .max(64),
    /** The shown version is always signed: it was when it was confirmed, and it stays so. */
    signature_status: z.literal("signed"),
    agency_display_name: freeText(200),
    /** The version of the receipt's active client confirmation, or `null` (§3.2 step 5). */
    client_confirmed_version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable(),
  })
  .strict();
export type ConfirmationViewV1 = z.infer<typeof ConfirmationViewV1>;

/**
 * `POST /public/confirmations/confirm`: what was recorded, a confirmation or (`withdrawn`) a
 * withdrawal, with no id, as every answer of the link page; the JWS follows from the worker.
 */
export const ConfirmationConfirmedV1 = z
  .object({ as: z.literal("client"), withdrawn: z.boolean(), confirmed_at: OutRfc3339 })
  .strict();
