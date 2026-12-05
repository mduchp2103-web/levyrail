import type { Json } from "@levyrail/contracts";
import { type Adapter, AdapterPayloadError } from "@levyrail/actions-core";
import { type Obj, length, zeroCostEstimate } from "./common.js";

export const GMAIL_SEND_MESSAGE_PAYLOAD_SCHEMA = "levyrail.gmail_send_message.v1";

/** Closed list (spec §2). The API answers each with `422 invalid_payload`. */
export const GMAIL_SEND_MESSAGE_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_to",
  "invalid_subject",
  "invalid_body_hash",
] as const;
export type GmailSendMessageErrorCode = (typeof GMAIL_SEND_MESSAGE_ERROR_CODES)[number];

const fail = (code: GmailSendMessageErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("unknown_field", `${path}.${k}`);
}

const MAX_RECIPIENTS = 20;
const MAX_SUBJECT = 200;
const HASH = /^[0-9a-f]{64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const LOCAL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/;
const DOMAIN =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** A plain address: no display name, no list, ASCII only (an international domain is punycode). */
function isAddress(v: Json | undefined): v is string {
  if (typeof v !== "string" || v.length > 254) return false;
  const parts = v.split("@");
  const [local, domain] = parts;
  return parts.length === 2 && LOCAL.test(local ?? "") && DOMAIN.test(domain ?? "");
}

/**
 * `gmail.send_message` (spec §2, §9 D5): at the debut Gmail has **no live read**: the adapter has
 * no verification plan and no observe or verify capability, so an action of this type ends
 * `self_reported` and never `VERIFIED` (hard rule 6). The body is never in the payload, only its
 * SHA-256, so the approver sees a summary and the ledger holds no customer text.
 */
export const gmailSendMessageAdapter: Adapter = {
  types: ["gmail.send_message"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: false, verify: false, report_cost: false },
  prepare(payload) {
    onlyKeys(payload, ["to", "subject", "body_sha256"], "$");
    for (const k of ["to", "subject", "body_sha256"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const to = payload.to;
    if (!Array.isArray(to) || to.length === 0 || to.length > MAX_RECIPIENTS)
      return fail("invalid_to", "$.to");
    const seen = new Set<string>();
    for (const [i, a] of to.entries()) {
      if (!isAddress(a) || seen.has(a.toLowerCase())) fail("invalid_to", `$.to[${i}]`);
      seen.add((a as string).toLowerCase());
    }
    const subject = payload.subject;
    if (
      typeof subject !== "string" ||
      subject.trim() === "" ||
      length(subject) > MAX_SUBJECT ||
      CONTROL.test(subject)
    )
      fail("invalid_subject", "$.subject");
    const hash = payload.body_sha256;
    if (typeof hash !== "string" || !HASH.test(hash)) fail("invalid_body_hash", "$.body_sha256");
    return {
      payload_schema: GMAIL_SEND_MESSAGE_PAYLOAD_SCHEMA,
      payload: { to, subject: subject as string, body_sha256: hash as string },
      target: {
        host: "gmail.googleapis.com",
        url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan: () => [],
};
