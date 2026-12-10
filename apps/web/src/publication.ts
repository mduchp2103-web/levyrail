/**
 * Publication of a receipt (docs/api-spec-v1.md §6.6, ADR-005 §2.11): `POST
 * /v1/actions/{id}/publication`, session only, CSRF from the client. The body is `{ public }` and
 * nothing else: which org and user is never a parameter (hard rule 2). A 200 that is not a
 * `PublicationResponse` for this action is an unreadable answer, and no link is shown from it.
 */
import { ApiProblem, type ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";
import { fillPath } from "./levyrail-api.js";

export type Publication = components["schemas"]["PublicationResponse"];

export interface PublicationApi {
  setPublication(actionId: string, isPublic: boolean): Promise<Publication>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

/** 128 random bits in base64url (spec §6.6): 22 characters, the last one of A, Q, g, w. */
const PUBLIC_ID = /^[A-Za-z0-9_-]{21}[AQgw]$/;

function isPublication(x: unknown, actionId: string, asked: boolean): x is Publication {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  const p = x as Record<string, unknown>;
  const id = p["public_id"];
  return (
    p["action_id"] === actionId &&
    p["public"] === asked &&
    typeof p["occurred_at"] === "string" &&
    (asked ? typeof id === "string" && PUBLIC_ID.test(id) : id === null)
  );
}

export function createPublicationApi(client: ApiClient): PublicationApi {
  return {
    setPublication: async (actionId, isPublic) => {
      const answer = await client.request<unknown>(
        "POST",
        fillPath(route("/v1/actions/{id}/publication"), { id: actionId }),
        { public: isPublic },
      );
      if (!isPublication(answer, actionId, isPublic))
        throw new ApiProblem({ status: 200, code: "invalid_response" });
      return answer;
    },
  };
}
