import type { EuVatPrefix } from "./formats.js";

/**
 * VIES REST API of the European Commission (opened and tested on 2026-11-17):
 *   POST https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number
 *   body: { countryCode, vatNumber, requesterMemberStateCode, requesterNumber }
 * With the requester's VAT number the answer carries `requestIdentifier`, the consultation
 * number. Failures are mostly HTTP 200 with `actionSucceed:false` and `errorWrappers[].error`
 * (codes documented in the official WSDL), sometimes HTTP 5xx.
 */
export const VIES_CHECK_URL =
  "https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number";

export type ViesRequest = {
  /** The checked number: VIES prefix and national part. */
  countryCode: EuVatPrefix;
  vatNumber: string;
} & (
  | {
      /**
       * The seller asking, so that VIES issues a consultation number. Both or neither (the type
       * says so): Levyrail has no VAT number of its own (decision of 19 Nov), so level 1 of the
       * VAT block (ADR-012 §2.2) asks without one and the answer has no consultation number.
       */
      requesterCountryCode: EuVatPrefix;
      requesterVatNumber: string;
    }
  | { requesterCountryCode?: never; requesterVatNumber?: never }
);

/** What came back, before interpretation. `body` is the parsed JSON, or the raw text if it was not JSON. */
export interface ViesReply {
  httpStatus: number;
  body: unknown;
}

export interface ViesClient {
  /** Throws on network errors and timeouts; those mean "unavailable". */
  check(request: ViesRequest): Promise<ViesReply>;
}

export function httpViesClient(
  options: { url?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): ViesClient {
  const { url = VIES_CHECK_URL, timeoutMs = 30_000, fetchImpl = fetch } = options;
  return {
    async check(r) {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          countryCode: r.countryCode,
          vatNumber: r.vatNumber,
          ...(r.requesterCountryCode === undefined
            ? {}
            : {
                requesterMemberStateCode: r.requesterCountryCode,
                requesterNumber: r.requesterVatNumber,
              }),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON (an HTML error page, for example): kept as text and treated as unavailable.
      }
      return { httpStatus: res.status, body };
    },
  };
}

/** The evidence kept from a reply: only fields that matter, no trader details (those have columns). */
export interface FilteredReply {
  httpStatus: number;
  countryCode?: string;
  vatNumber?: string;
  requestDate?: string;
  valid?: boolean;
  requestIdentifier?: string;
  errors?: string[];
}

export type Interpretation =
  | {
      outcome: "valid" | "invalid";
      consultationRef: string | null;
      traderName: string | null;
      traderAddress: string | null;
      raw: FilteredReply;
    }
  | { outcome: "unavailable"; reason: string; raw: FilteredReply }
  /** VIES rejected the input itself (INVALID_INPUT): our format table and VIES disagree. */
  | { outcome: "invalid_input"; raw: FilteredReply }
  /** VIES rejected the requester (seller) VAT number: a configuration problem, not the buyer's. */
  | { outcome: "requester_rejected"; raw: FilteredReply };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** VIES writes "---" where it has nothing to say. */
const text = (v: unknown): string | null => {
  const s = str(v)?.trim();
  return s === undefined || s === "" || /^-+$/.test(s) ? null : s;
};

/**
 * Error codes that mean "try again later". Anything we do not recognise is treated the
 * same way: unknown is never turned into valid or invalid.
 */
export const RETRYABLE_ERRORS = [
  "GLOBAL_MAX_CONCURRENT_REQ",
  "MS_MAX_CONCURRENT_REQ",
  "SERVICE_UNAVAILABLE",
  "MS_UNAVAILABLE",
  "TIMEOUT",
] as const;

export function interpretViesReply(reply: ViesReply): Interpretation {
  const body = reply.body;
  const raw: FilteredReply = { httpStatus: reply.httpStatus };
  if (!isRecord(body)) {
    return { outcome: "unavailable", reason: `HTTP ${reply.httpStatus}, not a JSON answer`, raw };
  }

  const wrappers = Array.isArray(body.errorWrappers) ? (body.errorWrappers as unknown[]) : [];
  const errors = wrappers.flatMap((w) => {
    const code = isRecord(w) ? str(w.error) : undefined;
    return code === undefined ? [] : [code];
  });
  if (errors.length > 0 || body.actionSucceed === false) {
    raw.errors = errors;
    if (errors.includes("INVALID_REQUESTER_INFO")) return { outcome: "requester_rejected", raw };
    if (errors.includes("INVALID_INPUT")) return { outcome: "invalid_input", raw };
    return {
      outcome: "unavailable",
      reason: errors.length > 0 ? errors.join(", ") : `HTTP ${reply.httpStatus}`,
      raw,
    };
  }

  if (reply.httpStatus !== 200 || typeof body.valid !== "boolean") {
    return {
      outcome: "unavailable",
      reason: `HTTP ${reply.httpStatus}, unexpected answer`,
      raw,
    };
  }

  const countryCode = str(body.countryCode);
  const vatNumber = str(body.vatNumber);
  const requestDate = str(body.requestDate);
  const requestIdentifier = str(body.requestIdentifier);
  if (countryCode !== undefined) raw.countryCode = countryCode;
  if (vatNumber !== undefined) raw.vatNumber = vatNumber;
  if (requestDate !== undefined) raw.requestDate = requestDate;
  raw.valid = body.valid;
  if (requestIdentifier !== undefined) raw.requestIdentifier = requestIdentifier;
  return {
    outcome: body.valid ? "valid" : "invalid",
    consultationRef: text(requestIdentifier),
    traderName: text(body.name),
    traderAddress: text(body.address),
    raw,
  };
}
