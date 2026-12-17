// The minimum role of a session route (ADR-017 §2.2, docs/api-spec-v1.md §6.3b): the least role the
// route needs, against the role of the session's user in the session's org. The roles are ordered
// `viewer` < `approver` < `admin` < `owner`. A role that is not one of the four is `viewer` upstream
// (`memberRole`), never a guess upward, so it fails closed here. The answer is `403 insufficient_role`
// with `required_role`, the least role the route needs; nothing has been read or written yet.
import type { Context } from "hono";
import { problemResponse } from "../problems.js";

export type MemberRole = "viewer" | "approver" | "admin" | "owner";

const RANK: Record<MemberRole, number> = { viewer: 0, approver: 1, admin: 2, owner: 3 };

/** True when `role` is at least `least`. A value that is not one of the four roles is never enough. */
export function roleAtLeast(role: string, least: MemberRole): boolean {
  return Object.hasOwn(RANK, role) && RANK[role as MemberRole] >= RANK[least];
}

/** `null` when the role is enough; otherwise the `403 insufficient_role` answer naming `least`. */
export function requireRole(c: Context, role: string, least: MemberRole): Response | null {
  return roleAtLeast(role, least)
    ? null
    : problemResponse(c, "insufficient_role", { required_role: least });
}
