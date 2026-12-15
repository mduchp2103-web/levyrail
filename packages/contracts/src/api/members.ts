// Roles in a client org (ADR-017; docs/api-spec-v1.md §6.3b). A role is per client org and is the
// role of the credential's user, read on every request (ADR-017 §2.1). Who a member is comes from
// the session, never from a body (hard rule 2): the one body is the new role.
import { z } from "zod";
import { Uuid } from "./common.js";

/**
 * The four roles, from least to most (ADR-017 §2.1). A closed set: a role added later is denied
 * until a decision adds it (ADR-017 §2.6), and a client that meets an unknown one has an old copy.
 */
export const MEMBER_ROLES = ["viewer", "approver", "admin", "owner"] as const;
export const MemberRole = z.enum(MEMBER_ROLES);
export type MemberRole = z.infer<typeof MemberRole>;

/**
 * A member: a user of the session's org that has a person (a legacy row with none is not one,
 * ADR-017 §2.1). No e-mail address until ADR-017a decides who may read it (ADR-017 §3 item 6).
 */
export const Member = z
  .object({
    user_id: Uuid,
    // as `user.display_name` of `GET /v1/session`: text, or null for a user with no name
    display_name: z.string().nullable(),
    role: MemberRole,
    // `true` for the session's own user only
    you: z.boolean(),
  })
  .strict();
export type Member = z.infer<typeof Member>;

/** `GET /v1/members`: ordered by `display_name` (nulls last), then by `user_id`. */
export const MembersResponse = z
  .object({ members: z.array(Member) })
  .strict()
  .refine((l) => l.members.filter((m) => m.you).length === 1, {
    message: "exactly one member is the session's own user",
    path: ["members"],
  })
  .refine((l) => new Set(l.members.map((m) => m.user_id)).size === l.members.length, {
    message: "a member is listed once",
    path: ["members"],
  });
export type MembersResponse = z.infer<typeof MembersResponse>;

/** `PUT /v1/members/{user_id}/role`: the new role only. The org is the session's (ADR-017 §2.4). */
export const SetMemberRoleRequest = z.object({ role: MemberRole }).strict();
export type SetMemberRoleRequest = z.infer<typeof SetMemberRoleRequest>;
