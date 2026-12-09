/**
 * Local development only, like fake-screens.ts: the policy (api-spec §4.5, §4.5a) and the report
 * branding (§4.12a) of each fake workspace. The org is the signed-in one, never a request field
 * (hard rule 2); none of these routes takes an id, so another workspace's rows cannot be named.
 */
import { ApiProblem } from "../api.js";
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

const problem = (status: number, code: string, detail?: string) =>
  new ApiProblem({ status, code, ...(detail === undefined ? {} : { detail }) });
const later = <T>(answer: () => T): Promise<T> => Promise.resolve().then(answer);
const textOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

/** The real server validates (ADR-008 §2.3); the fake only refuses what it cannot store. */
function draft(body: unknown): PolicyDocument {
  const document = (body as { document?: PolicyDocument } | undefined)?.document;
  if (document === undefined || !Array.isArray(document.rules))
    throw problem(422, "invalid_policy", "rules must be a list");
  return document;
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
          const document = draft(body);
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
          const denied = draft(body).rules.some((r) => r.effect === "DENY");
          const then = replayed.decision_then;
          const decision = denied ? "DENY" : then;
          return {
            data: [
              {
                ...replayed,
                decision_draft: decision,
                matched_rule_ids: denied ? ["fake-rule"] : [],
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
          const b: Record<string, unknown> =
            typeof body === "object" && body !== null ? { ...body } : {};
          const { display_name, logo_url, accent_color, footer_text } = b;
          if (
            typeof display_name !== "string" ||
            !textOrNull(logo_url) ||
            !textOrNull(accent_color) ||
            !textOrNull(footer_text)
          )
            throw problem(400, "validation_failed");
          // Only the four fields are kept: an org or any other key in the body is ignored.
          const branding: ReportBranding = {
            display_name,
            logo_url,
            accent_color,
            footer_text,
            updated_at: now().toISOString(),
          };
          o.branding = branding;
          return structuredClone(branding);
        }),
    ],
  ];
}
