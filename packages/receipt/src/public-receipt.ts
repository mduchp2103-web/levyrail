// The public receipt (ADR-005 §2.11, docs/api-spec-v1.md §6.6 and §6.6.1): what anyone with the
// link may read about an action. It is built by COPYING an allowlist of fields out of the private
// receipt, never by deleting fields from it, so a field added to the private receipt later can
// never leak here. Anything that is not a verified, public, real action is null (the route's
// generic 404): fail closed.
import { type ActionReceiptV1, PublicReceiptV1 } from "@levyrail/contracts/api";

const CMS = "cms.publish_post";
const LABEL = /^[a-z][a-z0-9_]{0,63}$/;
const POST_ID = /^\d{1,20}$/;
const TITLE_MAX = 500;

type Check = PublicReceiptV1["verification"]["checks"][number];
type Amount = ActionReceiptV1["cost"]["lines"][number]["amount"];
type Total = ActionReceiptV1["cost"]["total"];

/** Evidence is read as unknown: the union includes the erased variant (`null`). */
const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const field = (o: Record<string, unknown> | null, key: string): unknown =>
  o !== null && Object.hasOwn(o, key) ? o[key] : undefined;

/** The host part of a generic target's `host`, without a port. The contract decides if it is public. */
const hostWithoutPort = (host: string): string => host.replace(/:[0-9]{1,5}$/, "");

/**
 * The link of a public page read, rebuilt as `https://` + host (+ `:port` if not 443) + path: no
 * userinfo, query or fragment. Null when the stored URL is not an https URL.
 */
function rebuiltLink(stored: unknown): { host: string; link: string } | null {
  if (typeof stored !== "string") return null;
  let url: URL;
  try {
    url = new URL(stored);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  // (the URL parser already drops the default port 443)
  const port = url.port === "" ? "" : `:${url.port}`;
  return { host: url.hostname, link: `https://${url.hostname}${port}${url.pathname}` };
}

/** A money value, copied field by field. */
function amountOf(a: Amount): Amount {
  switch (a.state) {
    case "known":
      return {
        state: "known",
        amount_micros: a.amount_micros,
        basis: a.basis,
        ...(a.level === undefined ? {} : { level: a.level }),
        ...(a.exact === undefined ? {} : { exact: { num: a.exact.num, den: a.exact.den } }),
      };
    case "pending":
      return {
        state: "pending",
        ...(a.reserved_micros === undefined ? {} : { reserved_micros: a.reserved_micros }),
      };
    case "not_applicable":
      return { state: "not_applicable", note: a.note };
  }
}
function totalOf(t: Total): Total {
  const exact = t.exact === undefined ? {} : { exact: { num: t.exact.num, den: t.exact.den } };
  return t.state === "known"
    ? { state: "known", amount_micros: t.amount_micros, ...exact }
    : { state: "pending", known_micros: t.known_micros, ...exact };
}

/**
 * The checks the public page can show beside the two page reads: `rest_readback` of a CMS post and
 * nothing else (ADR-005 §2.11). The publication route asks the same question before it mints a
 * link (finding C4-F6), so the two cannot drift on which checks count (the address and evidence rules stay in
 * the projection): a check this does not name is never shown.
 */
export function isProjectedCheck(check: string, cms: boolean): boolean {
  return check === "http_check" || check === "public_url" || (cms && check === "rest_readback");
}

export const CMS_TYPE = CMS;

/**
 * The public receipt of `r`, or null. The caller (the public route) has found the action through
 * `public_receipt_action`, which already holds the gates; they are checked again here on what the
 * receipt says, so a receipt that does not hold them is never shown.
 */
export function projectPublicReceipt(r: ActionReceiptV1): PublicReceiptV1 | null {
  const cms = r.type === CMS;
  if (r.sandbox) return null;
  if (r.execution.status !== "SUCCEEDED" || r.execution.closed_at === null) return null;
  if (r.evidence_level !== "verified" || r.verification.status !== "VERIFIED") return null;
  if (r.snapshot.erased_at != null) return null;
  if (r.authorization.status !== "AUTHORIZED") return null;
  const approval = r.authorization.approval;
  if (approval !== null && approval.decision !== "approve") return null;

  // Every cited row passed; every row that has an address class has `public`; no `connector_read`
  // row and no erased row (ADR-005 §2.11, clarification 10/12).
  const results = r.verification.results;
  for (const x of results) {
    // (read as a plain string: a check this file does not name is refused, never shown)
    const check: string = x.check;
    if (x.result !== "pass" || x.evidence === null) return null;
    if (check === "http_check" || check === "public_url") {
      if (field(record(x.evidence), "address_class") !== "public") return null;
    } else if (!isProjectedCheck(check, cms)) return null;
  }

  const checks: Check[] = [];
  let link: { host: string; link: string } | null = null;
  let postId: string | undefined;
  let contentMatch = false;
  for (const x of results) {
    const e = record(x.evidence);
    const base = { check: x.check, result: "pass" as const, checked_at: x.checked_at };
    if (x.check === "http_check") checks.push(base);
    else if (x.check === "public_url") {
      const rebuilt = cms ? rebuiltLink(field(e, "url")) : null;
      if (rebuilt !== null && link === null) link = rebuilt;
      checks.push(rebuilt === null ? base : { ...base, url: rebuilt.link });
    } else if (x.check === "rest_readback") {
      const matched = field(record(field(e, "checks")), "content") === true;
      const post = field(e, "post_id");
      if (typeof post === "string" && POST_ID.test(post) && postId === undefined) postId = post;
      contentMatch ||= matched;
      checks.push({ ...base, content_match: matched });
    }
  }
  if (checks.length === 0) return null;

  const target = (): PublicReceiptV1["target"] | undefined => {
    if (cms) {
      // The receipt's `target.host` (ADR-018a §2.5), when it has one: the signed host, or with
      // nothing signed the payload builder's (R10-F2), the same value either way. The link stays a
      // link, shown only while it is on that host (the contract requires it); a receipt with no
      // public site host keeps showing the host of its link.
      const signed = r.target.kind === "cms_post" ? r.target.host : undefined;
      if (signed !== undefined)
        return {
          host: signed,
          ...(postId === undefined ? {} : { post_id: postId }),
          ...(link !== null && link.host === signed ? { link: link.link } : {}),
        };
      return link === null
        ? undefined
        : {
            host: link.host,
            ...(postId === undefined ? {} : { post_id: postId }),
            link: link.link,
          };
    }
    const t = r.target;
    return t.kind === "generic" && t.host !== undefined
      ? { host: hostWithoutPort(t.host) }
      : undefined;
  };

  const title = field(record(r.snapshot.content), "title");
  const shownTitle =
    cms &&
    contentMatch &&
    typeof title === "string" &&
    title.length >= 1 &&
    title.length <= TITLE_MAX
      ? title
      : undefined;

  const cmsParts = (): Partial<PublicReceiptV1> => ({
    authorization: {
      status: "AUTHORIZED",
      approval:
        approval === null
          ? null
          : {
              decision: "approve",
              decided_at: approval.decided_at,
              approved_by: "client_approver",
            },
    },
    execution: {
      status: "SUCCEEDED",
      closed_at: r.execution.closed_at ?? "",
      attempts: r.execution.attempts.map((a) => ({ started_at: a.started_at, outcome: a.outcome })),
    },
    cost: {
      currency: r.cost.currency,
      lines: r.cost.lines.map((l) => ({
        kind: l.kind,
        cost_status: l.cost_status,
        amount: amountOf(l.amount),
      })),
      total: totalOf(r.cost.total),
    },
    events: r.events.map((e) => ({
      seq: e.seq,
      axis: e.axis,
      from: e.from,
      to: e.to,
      actor: { kind: e.actor.kind },
      source: e.source,
      // a code the server wrote, never a person's text
      reason:
        e.actor.kind === "system" && e.reason !== null && LABEL.test(e.reason) ? e.reason : null,
      occurred_at: e.occurred_at,
    })),
  });

  const build = (withTarget: boolean): unknown => {
    const t = withTarget ? target() : undefined;
    return {
      schema: "levyrail.public_receipt.v1",
      action_id: r.action_id,
      type: r.type,
      snapshot: cms
        ? {
            hash: r.snapshot.hash,
            schema: "levyrail.cms_publish.v1",
            ...(shownTitle === undefined ? {} : { title: shownTitle }),
          }
        : { hash: r.snapshot.hash },
      ...(t === undefined ? {} : { target: t }),
      verification: {
        ...(cms ? { status: "VERIFIED" } : {}),
        // without a target, no check names a link either
        checks: withTarget
          ? checks
          : checks.map((c) => ({
              check: c.check,
              result: c.result,
              checked_at: c.checked_at,
              ...(c.content_match === undefined ? {} : { content_match: c.content_match }),
            })),
      },
      ...(cms ? cmsParts() : {}),
      // Both or neither (ADR-018 §4); a public receipt is never a sandbox action's.
      ...(r.signatures === undefined || r.unsigned_reason === undefined
        ? {}
        : {
            signatures: r.signatures.map((x) => ({
              receipt_version: x.receipt_version,
              kid: x.kid,
              jws: x.jws,
              signed_at: x.signed_at,
            })),
            unsigned_reason: r.unsigned_reason,
          }),
    };
  };

  // The contract decides what is public (a host, a link): a target it refuses is left out.
  const first = PublicReceiptV1.safeParse(build(true));
  if (first.success) return first.data;
  const second = PublicReceiptV1.safeParse(build(false));
  return second.success ? second.data : null;
}
