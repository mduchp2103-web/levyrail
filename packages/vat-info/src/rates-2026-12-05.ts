// The standard VAT rates of the 27 Member States, as TEDB gave them on 5 Dec 2026
// (docs/debut/f7-vat-rules-table.md §1; machine-readable source docs/debut/f7-vat-rates-tedb-2026-12-05.json,
// which a test compares with this file). A new snapshot is a new file with a new id, never an edit
// of this one (docs/debut/f7-vat-spec.md §5, rule 3). Keys are VIES prefixes (Greece is EL; its ISO code is GR).
import type { RatesSnapshotData } from "./rates.js";

export const RATES_2026_12_05_DATA: RatesSnapshotData = {
  id: "58e8e051b69b69b67bf9e8108d39cad7d87c65c782b421abb482ea0720715e34",
  retrievedOn: "2026-12-05",
  countries: {
    AT: { iso: "AT", standard: "20", situationOn: "2026-07-01" },
    BE: { iso: "BE", standard: "21", situationOn: "2026-07-01" },
    BG: { iso: "BG", standard: "20", situationOn: "2026-07-01" },
    CY: { iso: "CY", standard: "19", situationOn: "2026-01-01" },
    CZ: { iso: "CZ", standard: "21", situationOn: "2026-07-01" },
    DE: { iso: "DE", standard: "19", situationOn: "2026-07-01" },
    DK: { iso: "DK", standard: "25", situationOn: "2026-07-01" },
    EE: { iso: "EE", standard: "24", situationOn: "2026-07-01" },
    EL: { iso: "GR", standard: "24", situationOn: "2026-01-01" },
    ES: { iso: "ES", standard: "21", situationOn: "2026-07-01" },
    FI: { iso: "FI", standard: "25.5", situationOn: "2026-07-01" },
    FR: { iso: "FR", standard: "20", situationOn: "2026-07-01" },
    HR: { iso: "HR", standard: "25", situationOn: "2026-07-01" },
    HU: { iso: "HU", standard: "27", situationOn: "2026-07-01" },
    IE: { iso: "IE", standard: "23", situationOn: "2026-07-01" },
    IT: { iso: "IT", standard: "22", situationOn: "2026-07-01" },
    LT: { iso: "LT", standard: "21", situationOn: "2026-07-01" },
    LU: { iso: "LU", standard: "17", situationOn: "2026-07-01" },
    LV: { iso: "LV", standard: "21", situationOn: "2026-07-01" },
    MT: { iso: "MT", standard: "18", situationOn: "2026-07-01" },
    NL: { iso: "NL", standard: "21", situationOn: "2026-07-01" },
    PL: { iso: "PL", standard: "23", situationOn: "2026-07-01" },
    PT: { iso: "PT", standard: "23", situationOn: "2026-01-01" },
    RO: { iso: "RO", standard: "21", situationOn: "2026-07-01" },
    SE: { iso: "SE", standard: "25", situationOn: "2026-07-01" },
    SI: { iso: "SI", standard: "22", situationOn: "2026-07-01" },
    SK: { iso: "SK", standard: "23", situationOn: "2026-07-01" },
  },
};
