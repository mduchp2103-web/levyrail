import { MEMBER_ROLES, type MemberRole } from "../schema.js";

/**
 * Reads a role from a credential lookup (ADR-017 §2.1). The column's check allows only the four
 * roles; anything else (null, a missing column, an unknown word) is read as `viewer`, the least
 * role, and never as a guess upward: it fails closed like the lock mapping of 0043.
 */
export const memberRole = (v: unknown): MemberRole =>
  typeof v === "string" && (MEMBER_ROLES as readonly string[]).includes(v)
    ? (v as MemberRole)
    : "viewer";
