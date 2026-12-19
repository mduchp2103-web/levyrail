import type { ApiClient } from "./api.js";
import { ApiProblem } from "./api.js";
import { type ConnectorAccount, isConnectorAccount } from "./connectors.js";
import type { paths } from "./generated/openapi.js";

/*
 * Mailchimp connect (spec §6.6g, docs/connectors/mailchimp.md §5). Mailchimp issues no read-only
 * key, so the person pastes the key, acknowledges that it can write, and names the audiences an
 * agent may draft for. The checks below mirror `MailchimpConnectRequest` in
 * `@levyrail/contracts/api` (a test holds them equal); they are copied so that zod stays out of
 * the dashboard's first chunk. The server checks the body again and is the authority.
 */

/** The key: 32 lower-case hex, a hyphen, the data center (`us` and one or two digits). */
export const MAILCHIMP_KEY = /^[0-9a-f]{32}-us[0-9]{1,2}$/;
/** One audience id. */
export const AUDIENCE_ID = /^[0-9a-z]{1,20}$/;
/** At most this many audiences. */
export const AUDIENCES_MAX = 20;
/** The label: 1 to 80 characters, no control character. */
// eslint-disable-next-line no-control-regex -- the control characters are what it refuses
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Docs/connectors/mailchimp.md §5 guard 5, verbatim: shown before the person can connect. */
export const GUARD_5 =
  "Mailchimp issues no read-only key. Levyrail only reads one campaign at a time and never writes, but the key itself can do more than that, including sending email to your audiences; revoke it in Mailchimp to remove the access.";

export interface MailchimpConnectBody {
  readonly label: string;
  readonly secret: string;
  readonly audience_ids: readonly string[];
  readonly writes_acknowledged: true;
}

export interface MailchimpConnectApi {
  /** `POST /v1/connectors/mailchimp/connect`: the stored account, which holds no key. */
  readonly connectMailchimp: (body: MailchimpConnectBody) => Promise<ConnectorAccount>;
}

/** The audience ids as typed: split on commas, spaces and new lines, empty parts dropped. */
export const audienceIds = (typed: string): string[] =>
  typed.split(/[\s,]+/).filter((id) => id !== "");

/**
 * What is wrong with the form before anything is sent, or null. Never repeats the key back.
 */
export function formProblem(form: {
  label: string;
  secret: string;
  audiences: string;
  acknowledged: boolean;
}): string | null {
  const label = form.label.trim();
  if (label === "" || label.length > 80 || CONTROL.test(label))
    return "Give the connection a name of 1 to 80 characters.";
  if (!MAILCHIMP_KEY.test(form.secret.trim()))
    return "That does not look like a Mailchimp API key: 32 letters and digits, a hyphen, then the data center, such as us21.";
  const ids = audienceIds(form.audiences);
  if (ids.length === 0) return "Name at least one audience id.";
  if (ids.length > AUDIENCES_MAX) return `Name at most ${String(AUDIENCES_MAX)} audience ids.`;
  if (!ids.every((id) => AUDIENCE_ID.test(id)))
    return "An audience id is lower-case letters and digits only, up to 20 characters.";
  if (new Set(ids).size !== ids.length) return "An audience id is named twice.";
  if (!form.acknowledged) return "Tick the box to say you read the note about the key.";
  return null;
}

/** A path that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

export async function connectMailchimp(
  client: ApiClient,
  body: MailchimpConnectBody,
): Promise<ConnectorAccount> {
  const answer = await client.request<unknown>(
    "POST",
    route("/v1/connectors/mailchimp/connect"),
    body,
  );
  if (!isConnectorAccount(answer) || answer.provider !== "mailchimp" || answer.revoked_at !== null)
    throw new ApiProblem({ status: 201, code: "invalid_response" });
  return answer;
}

export function createMailchimpConnectApi(client: ApiClient): MailchimpConnectApi {
  return { connectMailchimp: (body) => connectMailchimp(client, body) };
}
