/**
 * The clients of an agency account (ADR-005 §12, docs/api-spec-v1.md §6.3a), session only:
 * - `GET /v1/clients` lists the clients the session's person may switch to, exactly one of them
 *   `current`. It is the only route that names client ids, so the client sends the CSRF token on
 *   this read too (`CSRF_READ` in api.ts).
 * - `POST /v1/clients { name }` adds a client. `Idempotency-Key` is required: the caller makes one
 *   key per client to add and sends it again on every retry, so a retry adds no second client.
 *   It does not switch.
 * - `POST /v1/session/client { client_id }` replaces the session with one bound to that client
 *   and answers as a sign-in does. The client id is the only tenant id a request names (api-spec
 *   §1.4), and only here.
 * An answer of another shape is unreadable: `ApiProblem` 200 `invalid_response`, and nothing is
 * shown from it. For a switch that means the outcome is unknown: the caller asks `GET /v1/session`
 * which client the session is in now, and never sends the switch again by itself.
 */
import { ApiProblem, type ApiClient } from "./api.js";
import { isSignedIn, type SignedIn } from "./Callback.js";
import type { components, paths } from "./generated/openapi.js";

export type ClientList = components["schemas"]["ClientList"];
export type Client = ClientList["clients"][number];
export type CreatedClient = components["schemas"]["CreatedClient"];

export interface ClientsApi {
  listClients(): Promise<readonly Client[]>;
  addClient(name: string, idempotencyKey: string): Promise<CreatedClient>;
  switchClient(clientId: string): Promise<SignedIn>;
}

/** A path that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const unreadable = () => new ApiProblem({ status: 200, code: "invalid_response" });

function isClient(x: unknown): x is Client {
  return (
    isObject(x) &&
    typeof x["id"] === "string" &&
    x["id"] !== "" &&
    typeof x["name"] === "string" &&
    typeof x["current"] === "boolean"
  );
}

/** A list with exactly one current client and no id twice (ADR-005 §12 item 8). */
function readList(x: unknown): readonly Client[] {
  if (!isObject(x) || !Array.isArray(x["clients"])) throw unreadable();
  const clients: unknown[] = x["clients"];
  if (!clients.every(isClient)) throw unreadable();
  if (clients.filter((c) => c.current).length !== 1) throw unreadable();
  if (new Set(clients.map((c) => c.id)).size !== clients.length) throw unreadable();
  return clients;
}

export function createClientsApi(client: ApiClient): ClientsApi {
  return {
    listClients: async () => readList(await client.request<unknown>("GET", route("/v1/clients"))),
    addClient: async (name, idempotencyKey) => {
      const answer = await client.request<unknown>(
        "POST",
        route("/v1/clients"),
        { name },
        { idempotencyKey },
      );
      if (!isObject(answer) || typeof answer["id"] !== "string" || answer["id"] === "")
        throw unreadable();
      if (typeof answer["name"] !== "string") throw unreadable();
      return { id: answer["id"], name: answer["name"] };
    },
    switchClient: async (clientId) => {
      const answer = await client.request<unknown>("POST", route("/v1/session/client"), {
        client_id: clientId,
      });
      // The new session must be the one asked for; anything else is an unknown outcome.
      if (!isSignedIn(answer) || answer.org.id !== clientId) throw unreadable();
      return answer;
    },
  };
}
