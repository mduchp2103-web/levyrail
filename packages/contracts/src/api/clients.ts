import { z } from "zod";
import { SessionResponse, VerifyResponse } from "./auth.js";
import { DisplayName } from "./branding.js";
import { Uuid } from "./common.js";

/**
 * The clients of an agency's account (ADR-005 §12; docs/api-spec-v1.md §6.3a). A session stays
 * bound to one client org; the person chooses another by replacing the session. Who may choose
 * what comes from the session, never from a body (hard rule 2): the one body that names a client
 * is the switch, and the server accepts only a client its credential already allows (spec §1.4).
 */

/** One client the session may choose; `current` marks the session's own. */
const SessionClient = z
  .object({
    id: Uuid,
    // the org's name as stored (as `org.name` of `GET /v1/session`)
    name: z.string(),
    current: z.boolean(),
  })
  .strict();

/**
 * `GET /v1/clients`: the account's clients where the session's person has a user, ordered by name
 * then id (the order is the database's). The session's own client is always one of them.
 */
export const ClientList = z
  .object({ clients: z.array(SessionClient) })
  .strict()
  .refine((l) => l.clients.filter((c) => c.current).length === 1, {
    message: "exactly one client is the session's own",
    path: ["clients"],
  })
  .refine((l) => new Set(l.clients.map((c) => c.id)).size === l.clients.length, {
    message: "a client is listed once",
    path: ["clients"],
  });
export type ClientList = z.infer<typeof ClientList>;

/** `POST /v1/session/client`: a malformed id is `400 validation_failed` (ADR-005 §12 item 6). */
export const SwitchClientRequest = z.object({ client_id: Uuid }).strict();
export type SwitchClientRequest = z.infer<typeof SwitchClientRequest>;

/**
 * The body of `GET /v1/session` for the **new** session, plus its new `csrf_token` (ADR-005 §12
 * item 3). `expires_at` is the old session's: a switch is not a renewal (item 4).
 */
export const SwitchClientResponse = SessionResponse.extend({
  csrf_token: VerifyResponse.shape.csrf_token,
}).strict();
export type SwitchClientResponse = z.infer<typeof SwitchClientResponse>;

/**
 * `POST /v1/clients`: the name only. The budget, its currency and the account come from the
 * server's configuration and the session (ADR-005 §12 items 9 and 10), never from the body.
 */
export const CreateClientRequest = z.object({ name: DisplayName }).strict();
export type CreateClientRequest = z.infer<typeof CreateClientRequest>;

/** `201`, and the same body on a replay (`200`, spec §1.6). The name as stored (NFC). */
export const CreatedClient = z.object({ id: Uuid, name: DisplayName }).strict();
export type CreatedClient = z.infer<typeof CreatedClient>;
