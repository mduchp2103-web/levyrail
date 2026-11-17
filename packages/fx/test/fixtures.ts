import { readFileSync } from "node:fs";

export const fixture = (name: string): string =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8");

export const ECB_CSV = fixture("ecb-2026-11-05_2026-11-12.csv");
export const NBP_XML = fixture("nbp-A-2026-11-05_2026-11-12.xml");

/** Days in the fixture window on which the source published nothing. */
export const WEEKEND = ["2026-11-07", "2026-11-08"];
/** Polish Independence Day: no NBP table, but ECB published. */
export const PL_HOLIDAY = "2026-11-11";
