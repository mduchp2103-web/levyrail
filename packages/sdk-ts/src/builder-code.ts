/**
 * Levyrail's Base Builder Code (ERC-8021), registered on base.dev for the project "Levyrail"
 * (ADR-019a §4). The SDK's x402 payment path (`pay_x402`, not yet in this package) attaches it as
 * one service code `s` when an agent pays through it; a facilitator that supports the x402
 * `builder-code` extension appends it to the settlement. A service code is self-reported: nobody
 * verifies it, and it changes nothing in Levyrail's verification (§4(b)). Public, not a secret;
 * read only from this constant, never from an agent, a tenant or the environment. The `l` before
 * the final `b` is a lower-case L (the 7th character after `bc_`), not a digit one or a capital I.
 */
export const LEVYRAIL_BUILDER_CODE = "bc_47ddarlb";
