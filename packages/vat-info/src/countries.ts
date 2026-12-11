// The 27 Member States of the rates table (docs/debut/f7-vat-rules-table.md §3). The facts use ISO
// codes; VIES and the rates file use the VIES prefix, which differs only for Greece (GR / EL).

export interface Member {
  readonly iso: string;
  readonly vies: string;
}

const MEMBERS: readonly Member[] = [
  "AT",
  "BE",
  "BG",
  "HR",
  "CY",
  "CZ",
  "DK",
  "EE",
  "FI",
  "FR",
  "DE",
  "GR",
  "HU",
  "IE",
  "IT",
  "LV",
  "LT",
  "LU",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SK",
  "SI",
  "ES",
  "SE",
].map((iso) => ({ iso, vies: iso === "GR" ? "EL" : iso }));

const byIso = new Map(MEMBERS.map((m) => [m.iso, m]));
const byVies = new Map(MEMBERS.map((m) => [m.vies, m]));

export const MEMBER_STATES: readonly Member[] = MEMBERS;

/** The member for an ISO code (`GR` for Greece), or undefined: a country outside the 27 or `EL`. */
export const memberByIso = (iso: string): Member | undefined => byIso.get(iso);

/** The member for a VIES prefix (`EL` for Greece), or undefined. */
export const memberByVies = (prefix: string): Member | undefined => byVies.get(prefix);
