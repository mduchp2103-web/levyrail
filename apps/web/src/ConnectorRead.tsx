/**
 * A connector's one read, as the receipt shows it (docs/debut/f1-connectors-spec.md §4a, §6;
 * packages/contracts `ConnectorReadEvidence`): labelled lines, then the stored evidence behind a
 * disclosure. Every value is checked against the contract's closed sets and patterns; one the page
 * does not know is shown as `unrecognised`, never copied. A mismatch or an unknown is never worded
 * as a pass, and nothing here is coloured as good. The amount is the stored digit string in the
 * provider's minor unit (hard rule 1: never a JS number, nothing rounded).
 */
import { typeLine } from "./connector-lines.js";

export const PROVIDERS: Readonly<Record<string, string>> = {
  stripe: "Stripe",
  shopify: "Shopify",
  notion: "Notion",
  slack: "Slack",
  webflow: "Webflow",
  search_console: "Google Search Console",
  discord: "Discord",
  bluesky: "Bluesky",
  teams: "Microsoft Teams",
  mailchimp: "Mailchimp",
  woocommerce: "WooCommerce",
};

/** A mismatch: the check that failed (§4a). */
const FAILED: Readonly<Record<string, string>> = {
  wrong_parent: "the object belongs to another payment, order or page",
  status: "its status is not the expected one",
  currency: "the currency differs",
  amount: "the amount differs",
  object_older_than_token: "the object is older than this action's execution token",
  object_reused: "the object already verified another action",
  text: "the text differs",
  properties: "a property is absent or holds another value",
  title: "the title differs",
  author: "the sender is not the one the approval named",
};

/** An unknown: why no verdict could be reached. */
const UNKNOWN: Readonly<Record<string, string>> = {
  no_credential: "no working read-only key for this account",
  provider_unavailable: "the provider did not answer",
  read_failed: "the read failed",
  account_mismatch: "the key belongs to another account",
  invalid_plan: "the read plan was not valid",
  list_truncated: "the provider's answer was cut short",
  read_truncated: "the provider's answer was cut short",
  page_not_found: "the page was not found",
  pending: "the provider still shows it as pending",
  ambiguous: "more than one object could match",
  no_match: "no matching object was found",
  reported_not_in_payment: "the reported id is not among this payment's or order's refunds",
  reported_not_in_channel: "the reported message is not in this channel",
  same_second_as_token:
    "the object was made in the same second as the execution token, so it cannot be told from an earlier one",
  item_not_found: "the item was not found",
  not_published: "the item is not published",
  malformed: "the provider's answer could not be read",
  reported_missing: "the agent reported no id of what it created",
  scope_missing: "the key lacks a permission this action needs",
  credential_can_write:
    "the read was not made: the verifier bot holds a permission to write in this channel",
  clock_skew:
    "the store's clock and the time of the read were too far apart to trust the object's time, so its time proves nothing",
  // ADR-020 A2: an undo of a publication (Shopify) is proved only by an unpublish event after the token.
  no_unpublish_event:
    "no unpublish event was found for this object, so nothing shows that the undo hid it",
};

const MATCHED_BY: Readonly<Record<string, string>> = {
  reported: "the id the agent reported",
  search: "the one matching object made after the execution token",
};

const UNRECOGNISED = "unrecognised";
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const COUNT = /^(0|[1-9][0-9]{0,18})$/;

/** A stored value as shown: absent when null or missing, `unrecognised` when the page does not know it. */
function shown(value: unknown, known: (v: string) => string | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return UNRECOGNISED;
  return known(value) ?? UNRECOGNISED;
}
const from = (words: Readonly<Record<string, string>>) => (v: string) =>
  Object.hasOwn(words, v) ? words[v] : undefined;
const matching = (pattern: RegExp) => (v: string) => (pattern.test(v) ? v : undefined);

/** The row's result each verdict must sit beside (the contract's `superRefine`, receipt.ts). */
const RESULT_OF: Readonly<Record<string, string>> = {
  pass: "pass",
  mismatch: "fail",
  unknown: "unknown",
};

/**
 * The read's result in words. The row's result is what the receipt stands on, and the page does
 * not parse the receipt with the contract: a verdict that disagrees with it is `unrecognised`, so
 * the evidence alone never makes the page say more than the result does (C7 at 14311b94).
 */
function result(e: Readonly<Record<string, unknown>>, rowResult: string): string {
  const verdict = e["verdict"];
  if (typeof verdict !== "string" || !Object.hasOwn(RESULT_OF, verdict)) return UNRECOGNISED;
  if (RESULT_OF[verdict] !== rowResult) return UNRECOGNISED;
  switch (verdict) {
    case "pass":
      return "Pass: what was read matches this action";
    case "mismatch":
      return `Mismatch: ${shown(e["failed"], from(FAILED)) ?? UNRECOGNISED}. A person settles it; nothing is resent.`;
    case "unknown":
      return `Unknown: ${shown(e["error"], from(UNKNOWN)) ?? UNRECOGNISED}`;
    default:
      return UNRECOGNISED;
  }
}

function amount(e: Readonly<Record<string, unknown>>): string | null {
  const minor = shown(e["amount_minor"], matching(COUNT));
  const currency = shown(e["currency"], matching(/^[A-Z]{3}$/));
  if (minor === null && currency === null) return null;
  if (minor === null || currency === null || minor === UNRECOGNISED || currency === UNRECOGNISED)
    return UNRECOGNISED;
  return `${minor} ${currency}, in minor units as stored`;
}

export function ConnectorRead({
  evidence,
  result: rowResult,
  type,
}: {
  evidence: Readonly<Record<string, unknown>>;
  /** The result of the verification row this evidence belongs to. */
  result: string;
  /** The receipt's action type: some types carry a closed line about what a pass does not prove. */
  type?: string;
}) {
  const time = matching(RFC3339);
  const lines: [string, string | null][] = [
    ["Read from", shown(evidence["provider"], from(PROVIDERS)) ?? UNRECOGNISED],
    ["Result", result(evidence, rowResult)],
    ["Object", shown(evidence["object_id"], matching(/^[\x21-\x7e]{1,255}$/))],
    ["Status", shown(evidence["object_status"], matching(/^[a-z0-9_-]{1,32}$/))],
    ["Amount", amount(evidence)],
    ["Found by", shown(evidence["matched_by"], from(MATCHED_BY))],
    ["Properties checked", shown(evidence["properties_checked"], matching(/^[0-9]{1,2}$/))],
    ["Errors found", shown(evidence["errors_count"], matching(COUNT))],
    ["Warnings found", shown(evidence["warnings_count"], matching(COUNT))],
    ["Created", shown(evidence["created_at"], time)],
    ["Last edited", shown(evidence["last_edited_time"], time)],
    ["Posted", shown(evidence["posted_at"], time)],
    ["Submitted", shown(evidence["submitted_at"], time)],
    ["Downloaded by Google", shown(evidence["downloaded_at"], time)],
    ["Read at", shown(evidence["fetched_at"], time)],
  ];
  return (
    <>
      <div role="group" aria-label="What the read found">
        <dl>
          {lines
            .filter((l): l is [string, string] => l[1] !== null)
            .map(([term, value]) => (
              <div key={term}>
                <dt>{term}</dt>
                <dd>
                  {term === "Object" && value !== UNRECOGNISED ? <code>{value}</code> : value}
                </dd>
              </div>
            ))}
        </dl>
        {rowResult === "pass" && typeLine(type) !== null && <p>{typeLine(type)}</p>}
      </div>
      <details>
        <summary>Show stored evidence</summary>
        <pre role="region" tabIndex={0} aria-label="Evidence">
          {JSON.stringify(evidence, null, 2)}
        </pre>
      </details>
    </>
  );
}
