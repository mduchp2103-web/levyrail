// One VIES question without a database (ADR-012 §2.2, docs/debut/f7-vat-spec.md §4): the answer
// is one of five words, and `unavailable` is never turned into `valid` or `invalid`. The caller
// stores the answer (the worker, in `vat_checks`); this file stores nothing and reads no clock.
import { type EuVatPrefix, parseVatNumber } from "./formats.js";
import { type ViesClient, interpretViesReply } from "./vies.js";

export type ViesAnswerWord =
  "valid" | "invalid" | "unavailable" | "invalid_format" | "not_supported";

export interface ViesAnswer {
  readonly result: ViesAnswerWord;
  /** Null without a requester: VIES issues no consultation number then. */
  readonly consultationNumber: string | null;
}

/**
 * Asks VIES about one VAT number, with its prefix (`EL` for Greece, never `GR`).
 *  - a number whose format is wrong, or a prefix that is not a country: `invalid_format`, VIES is
 *    not asked; a real country outside the EU (GB, NO, CH, XI, ...): `not_supported`, not asked;
 *  - a network error, a timeout, a non-JSON or unexpected reply, or any error VIES names that is
 *    not about the number itself: `unavailable`;
 *  - VIES rejecting the input (`INVALID_INPUT`: our format table and VIES disagree):
 *    `invalid_format`.
 * `requester` is the seller's own VAT number, when there is one (then VIES issues a consultation
 * number); without it none is returned.
 */
export async function lookupVatNumber(
  client: ViesClient,
  vatNumber: string,
  requester?: { readonly prefix: EuVatPrefix; readonly national: string },
): Promise<ViesAnswer> {
  const parsed = parseVatNumber(vatNumber);
  if (parsed.kind !== "eu") return { result: parsed.kind, consultationNumber: null };
  let interpreted;
  try {
    const question = { countryCode: parsed.prefix, vatNumber: parsed.national };
    interpreted = interpretViesReply(
      await client.check(
        requester === undefined
          ? question
          : {
              ...question,
              requesterCountryCode: requester.prefix,
              requesterVatNumber: requester.national,
            },
      ),
    );
  } catch {
    return { result: "unavailable", consultationNumber: null };
  }
  switch (interpreted.outcome) {
    case "valid":
    case "invalid":
      return { result: interpreted.outcome, consultationNumber: interpreted.consultationRef };
    case "invalid_input":
      return { result: "invalid_format", consultationNumber: null };
    case "unavailable":
    case "requester_rejected": // the seller's own configuration (service.ts throws for it); level 1 sends none
      return { result: "unavailable", consultationNumber: null };
  }
}
