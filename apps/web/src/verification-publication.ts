/**
 * Publication of a verification (planned, not yet in the contract): `POST
 * /v1/verifications/{id}/publication`, session only, CSRF from the client. As the receipt's
 * publication (publication.ts): the body is `{ public }` and nothing else, so which org and user is
 * never a parameter (hard rule 2). A 200 that is not exactly a publication of this verification is
 * an unreadable answer, and no link is shown from it.
 */
import { ApiProblem, type ApiClient } from "./api.js";
import { fillPath } from "./levyrail-api.js";

/** The route is planned (no OpenAPI entry yet): nothing asks it unless the build flag is "1". */
export const verificationPublicationOn = (): boolean =>
  import.meta.env.VITE_PUBLIC_VERIFICATIONS === "1";

export interface VerificationPublication {
  readonly verification_id: string;
  readonly public: boolean;
  readonly public_id: string | null;
  readonly occurred_at: string;
}

export interface VerificationPublicationApi {
  setVerificationPublication(
    verificationId: string,
    isPublic: boolean,
  ): Promise<VerificationPublication>;
}

/** The public page of a verification, on the dashboard's own origin. */
export const publicVerificationPath = (publicId: string): string =>
  `/rv/${encodeURIComponent(publicId)}`;

/** 128 random bits in base64url, as the receipt's: 22 characters, the last one of A, Q, g, w. */
const PUBLIC_ID = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const KEYS = ["occurred_at", "public", "public_id", "verification_id"];

/** Exactly the four keys, for this verification, with the state that was asked for. */
export function isVerificationPublication(
  x: unknown,
  verificationId: string,
  asked: boolean,
): x is VerificationPublication {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  const p = x as Record<string, unknown>;
  const keys = Object.keys(p).sort();
  const id = p["public_id"];
  const at = p["occurred_at"];
  return (
    keys.length === KEYS.length &&
    keys.every((k, i) => k === KEYS[i]) &&
    p["verification_id"] === verificationId &&
    p["public"] === asked &&
    typeof at === "string" &&
    INSTANT.test(at) &&
    !Number.isNaN(Date.parse(at)) &&
    (asked ? typeof id === "string" && PUBLIC_ID.test(id) : id === null)
  );
}

export function createVerificationPublicationApi(client: ApiClient): VerificationPublicationApi {
  return {
    setVerificationPublication: async (verificationId, isPublic) => {
      const answer = await client.request<unknown>(
        "POST",
        fillPath("/v1/verifications/{id}/publication", { id: verificationId }),
        { public: isPublic },
      );
      if (!isVerificationPublication(answer, verificationId, isPublic))
        throw new ApiProblem({ status: 200, code: "invalid_response" });
      return answer;
    },
  };
}
