import { FallbackPolicy } from "@levyrail/contracts";
import { and, desc, eq, gt, isNull, lte, or } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "./db.js";
import { TAX_SETTING_KINDS, taxSettings } from "./schema.js";

export type TaxSettingKind = (typeof TAX_SETTING_KINDS)[number];

/**
 * How the seller converts foreign amounts for tax (audit P1-01). Poland, for example: the
 * default NBP rate, an elected ECB rate, or the income-tax method. Legal limits on the election
 * (such as how long it must be kept) are not encoded here: the tax engine reads them from the
 * RulePack.
 */
export const FxMethodSetting = z
  .object({
    method: z.enum(["default", "ecb_elected", "income_tax_method"]),
    elected_from: z.iso.date().nullable(),
  })
  .strict();

/** Schemas for setting values; kinds without a contracts schema yet take any JSON object. */
const VALUE_SCHEMAS: Record<TaxSettingKind, z.ZodType> = {
  fx_method: FxMethodSetting,
  fallback_policy: FallbackPolicy,
  eu_b2c_destination_election: z.record(z.string(), z.unknown()),
  quote_policy: z.record(z.string(), z.unknown()),
};

/** With no fallback_policy on record, there is no fail-open: block (audit P0-03). */
export const DEFAULT_FALLBACK_POLICY: FallbackPolicy = { policy_ref: "default-block", rules: [] };

export interface TaxSettingInput {
  readonly orgId: string;
  readonly kind: TaxSettingKind;
  /** null = everywhere. */
  readonly jurisdiction: string | null;
  readonly value: unknown;
  readonly validFrom: Date;
  readonly validTo?: Date | null;
  readonly approvedBy: string;
  readonly reference?: string | null;
  /** When Levyrail learned the setting; defaults to the database clock. */
  readonly recordedAt?: Date;
}

/** Adds a setting (never changes an old one). The value is checked against its kind's schema. */
export async function recordTaxSetting(db: Db, s: TaxSettingInput): Promise<string> {
  const value: unknown = VALUE_SCHEMAS[s.kind].parse(s.value);
  const [row] = await db
    .insert(taxSettings)
    .values({
      orgId: s.orgId,
      kind: s.kind,
      jurisdiction: s.jurisdiction,
      value,
      validFrom: s.validFrom,
      validTo: s.validTo ?? null,
      approvedBy: s.approvedBy,
      reference: s.reference ?? null,
      ...(s.recordedAt === undefined ? {} : { recordedAt: s.recordedAt }),
    })
    .returning({ id: taxSettings.id });
  if (row === undefined) throw new Error("tax setting insert returned no row");
  return row.id;
}

/**
 * The setting in force at `at` (validity axis) as Levyrail knew it at `knownAt` (recording
 * axis, default now). A setting for the jurisdiction wins over one for everywhere; then the
 * latest valid_from, then the latest recording. Learning of a change later never changes what
 * was known before: ask with the earlier `knownAt` and the old answer comes back.
 * With no fallback_policy on record the answer is the default: block.
 */
export async function getTaxSettingAt(
  db: Db,
  orgId: string,
  kind: TaxSettingKind,
  jurisdiction: string | null,
  at: Date,
  knownAt: Date = new Date(),
): Promise<unknown> {
  const rows = await db
    .select()
    .from(taxSettings)
    .where(
      and(
        eq(taxSettings.orgId, orgId),
        eq(taxSettings.kind, kind),
        jurisdiction === null
          ? isNull(taxSettings.jurisdiction)
          : or(eq(taxSettings.jurisdiction, jurisdiction), isNull(taxSettings.jurisdiction)),
        lte(taxSettings.recordedAt, knownAt),
        lte(taxSettings.validFrom, at),
        or(isNull(taxSettings.validTo), gt(taxSettings.validTo, at)),
      ),
    )
    .orderBy(desc(taxSettings.validFrom), desc(taxSettings.recordedAt));
  const best = rows.find((r) => r.jurisdiction !== null) ?? rows[0];
  if (best !== undefined) return best.value;
  return kind === "fallback_policy" ? DEFAULT_FALLBACK_POLICY : undefined;
}
