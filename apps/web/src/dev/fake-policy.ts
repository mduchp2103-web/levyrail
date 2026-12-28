/**
 * Local development only, like fake-screens.ts: the policy (api-spec §4.5, §4.5a) and the report
 * branding (§4.12a) of each fake workspace. The org is the signed-in one, never a request field
 * (hard rule 2); none of these routes takes an id, so another workspace's rows cannot be named.
 */
import { ApiProblem, type Problem } from "../api.js";
import type { ReportBranding } from "../branding.js";
import type { PolicyDocument, PolicyVersion, PublishedPolicy } from "../policy.js";
import type { PolicyPreview, PreviewRow } from "../policy-preview.js";

export interface FakePolicyOrg {
  readonly orgId: string;
  readonly policy: PolicyVersion;
  /** `null` until the workspace saves one. */
  readonly branding: ReportBranding | null;
  /** The one past action the preview shows: the fake decides nothing, it only shows the shapes. */
  readonly replayed: Pick<PreviewRow, "action_id" | "type" | "created_at" | "decision_then">;
}
type Answer = (id: string, body: unknown) => Promise<unknown>;

type FieldError = { readonly path: string; readonly message: string };

const problem = (status: number, code: string, detail?: string) =>
  new ApiProblem({ status, code, ...(detail === undefined ? {} : { detail }) });
/**
 * A `validation_failed` always names its fields (api-spec §1.7, `Problem.errors`). The entries are
 * approximate: one per field here, where the real API lists zod's issues (an unknown key is one
 * `unrecognized_keys` entry at "$"). No screen reads `errors[].path`.
 */
function invalid(errors: readonly FieldError[]): ApiProblem {
  const answer: Problem & { errors: readonly FieldError[] } = {
    status: 400,
    code: "validation_failed",
    errors,
  };
  return new ApiProblem(answer);
}
const later = <T>(answer: () => T): Promise<T> => Promise.resolve().then(answer);
const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const textOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";
const EFFECTS = ["ALLOW", "DENY", "REQUIRE_APPROVAL"];
const BRANDING = ["display_name", "logo_url", "accent_color", "footer_text"] as const;

function isDocument(x: unknown): x is PolicyDocument {
  return (
    isObject(x) &&
    x.schema === "levyrail.policy.v1" &&
    (x.default === "REQUIRE_APPROVAL" || x.default === "DENY") &&
    Array.isArray(x.rules) &&
    x.rules.every(
      (r) =>
        isObject(r) &&
        typeof r.id === "string" &&
        typeof r.effect === "string" &&
        EFFECTS.includes(r.effect) &&
        (r.when === undefined || isObject(r.when)),
    )
  );
}

/** The real server validates (ADR-008 §2.3); the fake only refuses what it cannot store. */
function draft(body: unknown): PolicyDocument {
  const document = isObject(body) ? body.document : undefined;
  if (!isDocument(document))
    throw problem(
      422,
      "invalid_policy",
      "rules must be a list of rules with an id, an effect and an optional when; the document also needs its schema and a default",
    );
  return document;
}

/** Requests are closed (api-spec §1.5): a top-level field not in `known` is a 400. */
function closed(body: unknown, known: readonly string[]): void {
  const unknown = isObject(body) ? Object.keys(body).filter((k) => !known.includes(k)) : [];
  if (unknown.length > 0)
    throw invalid(unknown.map((k) => ({ path: `/${k}`, message: "unknown field" })));
}

/** Requests are strict (api-spec §1.5): an unknown or missing field is refused. */
function brandingBody(body: unknown): Omit<ReportBranding, "updated_at"> {
  if (!isObject(body)) throw invalid([{ path: "", message: "must be an object" }]);
  const errors: FieldError[] = Object.keys(body)
    .filter((k) => !(BRANDING as readonly string[]).includes(k))
    .map((k) => ({ path: `/${k}`, message: "unknown field" }));
  const { display_name: name, logo_url: logo, accent_color: accent, footer_text: footer } = body;
  for (const k of BRANDING) if (!(k in body)) errors.push({ path: `/${k}`, message: "required" });
  const text = typeof name === "string" && name.trim() !== "";
  if ("display_name" in body && !text)
    errors.push({ path: "/display_name", message: "must be a non-blank string" });
  for (const [k, v] of [
    ["logo_url", logo],
    ["accent_color", accent],
    ["footer_text", footer],
  ] as const)
    if (k in body && !textOrNull(v))
      errors.push({ path: `/${k}`, message: "must be a string or null" });
  if (errors.length > 0 || !text || !textOrNull(logo) || !textOrNull(accent) || !textOrNull(footer))
    throw invalid(errors);
  return { display_name: name, logo_url: logo, accent_color: accent, footer_text: footer };
}
/** Routes in the shape of fake-client.ts; `signedIn` is the org of the session, or null. */
export function fakePolicyRoutes(
  seed: readonly FakePolicyOrg[],
  signedIn: () => string | null,
  now: () => Date,
): [string, RegExp, Answer][] {
  const orgs: { -readonly [K in keyof FakePolicyOrg]: FakePolicyOrg[K] }[] = seed.map((o) =>
    structuredClone(o),
  );
  const org = () => {
    const found = orgs.find((o) => o.orgId === signedIn());
    if (found === undefined) throw problem(401, "unauthorized");
    return found;
  };

  return [
    ["GET", /^\/v1\/policy$/, () => later(() => structuredClone(org().policy))],
    [
      "POST",
      /^\/v1\/policy\/versions$/,
      (_, body) =>
        later(() => {
          const o = org();
          closed(body, ["document"]);
          // Stored as a copy: a caller changing the object it sent does not change the policy.
          const document = structuredClone(draft(body));
          const version = (o.policy.version ?? 0) + 1;
          o.policy = {
            version,
            document_hash: String(version).repeat(64).slice(0, 64),
            created_at: now().toISOString(),
            document,
          };
          return {
            version,
            document_hash: o.policy.document_hash,
            created_at: o.policy.created_at,
          } satisfies PublishedPolicy;
        }),
    ],
    [
      // `PUT /v1/policy` (ADR-026 §2.5): the same publish, refused when `if_version` is not the
      // active version (R10-F3).
      "PUT",
      /^\/v1\/policy$/,
      (_, body) =>
        later(() => {
          const o = org();
          closed(body, ["if_version", "document"]);
          const ifVersion = (body as { if_version?: unknown }).if_version;
          if (ifVersion !== o.policy.version) throw problem(409, "policy_version_conflict");
          const document = structuredClone(draft(body));
          const version = (o.policy.version ?? 0) + 1;
          o.policy = {
            version,
            document_hash: String(version).repeat(64).slice(0, 64),
            created_at: now().toISOString(),
            document,
          };
          return {
            version,
            document_hash: o.policy.document_hash,
            created_at: o.policy.created_at,
          } satisfies PublishedPolicy;
        }),
    ],
    [
      "POST",
      /^\/v1\/policy\/preview$/,
      (_, body) =>
        later(() => {
          const { replayed } = org();
          // The request is closed (api-spec §4.5a): only document and period_days.
          closed(body, ["document", "period_days"]);
          const days = isObject(body) ? body.period_days : undefined;
          if (days !== 7 && days !== 30)
            throw invalid([{ path: "/period_days", message: "must be 7 or 30" }]);
          const denying = draft(body)
            .rules.filter((r) => r.effect === "DENY")
            .map((r) => r.id);
          const denied = denying.length > 0;
          const then = replayed.decision_then;
          const decision = denied ? "DENY" : then;
          return {
            data: [
              {
                ...replayed,
                sandbox: false,
                decision_draft: decision,
                matched_rule_ids: denying,
              },
            ],
            totals: [{ then, draft: decision, count: 1 }],
            require_approval_net:
              Number(decision === "REQUIRE_APPROVAL") - Number(then === "REQUIRE_APPROVAL"),
            more: false,
          } satisfies PolicyPreview;
        }),
    ],
    [
      "GET",
      /^\/v1\/report\/branding$/,
      () => later(() => ({ branding: structuredClone(org().branding) })),
    ],
    [
      "PUT",
      /^\/v1\/report\/branding$/,
      (_, body) =>
        later(() => {
          const o = org();
          const branding: ReportBranding = {
            ...brandingBody(body),
            updated_at: now().toISOString(),
          };
          o.branding = branding;
          return structuredClone(branding);
        }),
    ],
  ];
}
