/**
 * The members of the session's org and their roles (ADR-017, docs/api-spec-v1.md §6.3b), session
 * only:
 * - `GET /v1/members` (viewer and up) lists them, ordered by the server, exactly one `you`.
 * - `PUT /v1/members/{user_id}/role { role }` (owner only) sets one member's role; the same role
 *   again is `200` and changes nothing. Refusals: `403 insufficient_role`, `409 last_owner`, the
 *   generic `404`, `400 validation_failed`.
 * Answers are read exactly as C3's contract (`packages/contracts/src/api/members.ts`); an answer of
 * another shape is `ApiProblem` 200 `invalid_response` and nothing is shown from it. No org id is
 * ever sent: the org is the session's (hard rule 2).
 */
import { ApiProblem, type ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";
import { fillPath } from "./levyrail-api.js";

/** From least to most (ADR-017 §2.1). A closed set: an unknown role is an unreadable answer. */
export const MEMBER_ROLES = ["viewer", "approver", "admin", "owner"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export type Member = components["schemas"]["Member"];

export const MEMBERS_PATH = "/settings/members";

/**
 * Both member routes are `planned` (api-spec §6.3b): the screen, its link and its title exist only
 * when the build flag `VITE_MEMBERS` is "1", so the routes are never asked while it is off. Read
 * on each call, not at import.
 */
export const membersOn = (): boolean => import.meta.env.VITE_MEMBERS === "1";

export interface MembersApi {
  listMembers: () => Promise<readonly Member[]>;
  setMemberRole: (userId: string, role: MemberRole) => Promise<Member>;
}

/** A path that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

const unreadable = () => new ApiProblem({ status: 200, code: "invalid_response" });

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** Only these keys, each present (a `.strict()` object of zod). */
const hasExactly = (x: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(x).length === keys.length && keys.every((k) => Object.hasOwn(x, k));

// The UUID of zod's `z.uuid()`, as `Uuid` of the contract.
const UUID =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

export const isMemberRole = (x: unknown): x is MemberRole =>
  typeof x === "string" && (MEMBER_ROLES as readonly string[]).includes(x);

function isMember(x: unknown): x is Member {
  return (
    isObject(x) &&
    hasExactly(x, ["user_id", "display_name", "role", "you"]) &&
    typeof x["user_id"] === "string" &&
    UUID.test(x["user_id"]) &&
    (x["display_name"] === null || typeof x["display_name"] === "string") &&
    isMemberRole(x["role"]) &&
    typeof x["you"] === "boolean"
  );
}

/** `MembersResponse`: exactly one member is `you`, and no `user_id` twice. */
function readList(x: unknown): readonly Member[] {
  if (!isObject(x) || !hasExactly(x, ["members"]) || !Array.isArray(x["members"]))
    throw unreadable();
  const members: unknown[] = x["members"];
  if (!members.every(isMember)) throw unreadable();
  if (members.filter((m) => m.you).length !== 1) throw unreadable();
  if (new Set(members.map((m) => m.user_id)).size !== members.length) throw unreadable();
  return members;
}

export async function listMembers(client: ApiClient): Promise<readonly Member[]> {
  return readList(await client.request<unknown>("GET", route("/v1/members")));
}

/** The answer must be the member asked for; it carries the role now held. */
export async function setMemberRole(
  client: ApiClient,
  userId: string,
  role: MemberRole,
): Promise<Member> {
  // `fillPath` keeps the id in its segment, and refuses an empty id or a dot segment.
  const path = fillPath(route("/v1/members/{user_id}/role"), { user_id: userId });
  const answer = await client.request<unknown>("PUT", path, { role });
  if (!isMember(answer) || answer.user_id !== userId) throw unreadable();
  return answer;
}

export function createMembersApi(client: ApiClient): MembersApi {
  return {
    listMembers: () => listMembers(client),
    setMemberRole: (userId, role) => setMemberRole(client, userId, role),
  };
}
