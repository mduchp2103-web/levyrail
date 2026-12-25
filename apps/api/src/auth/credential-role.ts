// The role of the person behind a credential (ADR-017 §2.2): a person key carries its user's role
// as read at use; a credential that does not carry it (a session mapped to the same shape) is
// looked up in `users` for its own org. A missing or unknown role is `viewer` (`memberRole`), so the
// refusal below it fails closed.
import { type VerifiedApiKey, memberRole, users, withOrgSnapshot } from "@levyrail/db";
import { eq } from "drizzle-orm";
import type { ApiDeps } from "../deps.js";

export async function credentialRole(deps: ApiDeps, key: VerifiedApiKey): Promise<string> {
  if (key.role !== undefined) return key.role;
  const userId = key.userId;
  if (userId === undefined) return "viewer";
  const rows = await withOrgSnapshot(deps.db, key.orgId, (tx) =>
    tx.select({ role: users.role }).from(users).where(eq(users.id, userId)),
  );
  return memberRole(rows[0]?.role);
}
