// Linking a chat account to a person (docs/api-spec-v1.md §4.15; F2 spec §2): four session routes.
// Only a signed-in person links, confirms or revokes, never a key (a leaked key must not bind an
// attacker's chat account): the org and the user come from the session, never from the request
// (hard rule 2). A code reaches the database only as an HMAC; the rules on it (three open per user,
// one live identity per chat account and per user and provider) are the database's.
import {
  ChatIdentity,
  ChatIdentityList,
  ChatLink,
  CreateChatLinkRequest,
} from "@levyrail/contracts/api";
import {
  type ChatIdentity as StoredChatIdentity,
  type Db,
  chatIdentities,
  confirmChatIdentity,
  listChatIdentities,
  revokeChatIdentity,
  startChatLink,
  withOrg,
} from "@levyrail/db";
import { and, eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import type { Env } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, readBounded } from "./actions.js";
import { chatCodeHmac, newChatLinkCode } from "./chat-code.js";
import { signedInPerson } from "./person-session.js";

/** `{"provider":"telegram"}` and room to spare. */
const MAX_BODY = 1024;
/** Valid 10 minutes (§4.15). */
const CODE_TTL_SECONDS = 600;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface ChatRouteDeps {
  /** `LEVYRAIL_CHAT_CODE_KEY`, decoded: the HMAC key of link codes, at least 32 bytes. */
  readonly codeKey: Uint8Array;
}

function body(i: StoredChatIdentity): ChatIdentity {
  const out = ChatIdentity.safeParse({
    id: i.id,
    provider: i.provider,
    destination_label: i.destinationLabel,
    destination: i.destination,
    state: i.state,
    linked_at: i.linkedAt.toISOString(),
    revoked_at: i.revokedAt === null ? null : i.revokedAt.toISOString(),
  });
  // The answer must match its contract: a mismatch is an error, never a wrong body.
  if (!out.success) throw new Error("a chat identity does not match its contract");
  return out.data;
}

const notFound = (c: Context<Env>) => problemResponse(c, "not_found");

export function registerChatRoutes(app: Hono<Env>, deps: ApiDeps, chat: ChatRouteDeps): void {
  app.post("/v1/chat/links", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    const { orgId, userId } = state.session;

    const tooLarge = () => problemResponse(c, "validation_failed", { detail: "body too large" });
    if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY) return tooLarge();
    const raw = await readBounded(c.req.raw, MAX_BODY);
    if (raw === null) return tooLarge();
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
    const input = checkBody(CreateChatLinkRequest, json);
    if (input instanceof Response) return input;

    const code = newChatLinkCode();
    const started = await withOrg(deps.db, orgId, (tx) =>
      startChatLink(tx, {
        userId,
        provider: input.provider,
        codeHmac: chatCodeHmac(chat.codeKey, code),
        ttlSeconds: CODE_TTL_SECONDS,
      }),
    );
    if (started === "too_many_open") return problemResponse(c, "too_many_open_codes");
    const out = ChatLink.safeParse({ code, expires_at: started.expiresAt.toISOString() });
    if (!out.success) throw new Error("a chat link does not match its contract");
    return c.json(out.data, 201);
  });

  app.get("/v1/chat/identities", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: false });
    if (state instanceof Response) return state;
    if (Object.keys(c.req.queries()).length > 0)
      return problemResponse(c, "validation_failed", { detail: "unknown query parameter" });
    const { orgId, userId } = state.session;
    const rows = await withOrg(deps.db, orgId, (tx) => listChatIdentities(tx, { userId }));
    const out = ChatIdentityList.safeParse({ identities: rows.map(body) });
    if (!out.success) throw new Error("the chat identities do not match their contract");
    return c.json(out.data, 200);
  });

  /** One identity of the caller after a confirm or a revoke, in the same transaction. */
  const own = async (
    tx: Db,
    userId: string,
    id: string,
  ): Promise<StoredChatIdentity | undefined> => {
    const [row] = await tx
      .select({
        id: chatIdentities.id,
        provider: chatIdentities.provider,
        destinationLabel: chatIdentities.destinationLabel,
        destination: chatIdentities.destination,
        state: chatIdentities.state,
        linkedAt: chatIdentities.linkedAt,
        revokedAt: chatIdentities.revokedAt,
      })
      .from(chatIdentities)
      .where(and(eq(chatIdentities.id, id), eq(chatIdentities.userId, userId)));
    return row === undefined
      ? undefined
      : {
          ...row,
          provider: row.provider as StoredChatIdentity["provider"],
          state: row.state as StoredChatIdentity["state"],
        };
  };

  app.post("/v1/chat/identities/:id/confirm", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    const id = c.req.param("id");
    if (!UUID.test(id)) return notFound(c);
    const { orgId, userId } = state.session;
    const result = await withOrg(deps.db, orgId, async (tx) => {
      const outcome = await confirmChatIdentity(tx, { userId, identityId: id });
      return outcome === "live" ? await own(tx, userId, id) : outcome;
    });
    if (result === "conflict") return problemResponse(c, "identity_conflict");
    if (result === "not_found" || result === undefined) return notFound(c);
    return c.json(body(result), 200);
  });

  app.delete("/v1/chat/identities/:id", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    const id = c.req.param("id");
    if (!UUID.test(id)) return notFound(c);
    const { orgId, userId } = state.session;
    const result = await withOrg(deps.db, orgId, async (tx) => {
      const outcome = await revokeChatIdentity(tx, { userId, identityId: id });
      return outcome === "revoked" ? await own(tx, userId, id) : undefined;
    });
    return result === undefined ? notFound(c) : c.json(body(result), 200);
  });
}
