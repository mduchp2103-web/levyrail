import { UnknownAssetError, getAsset } from "@levyrail/assets";
import { type Rational, parseDecimal, rational } from "@levyrail/money";
import { z } from "zod";

export const ID_PATTERN = /^[A-Z]{2}(-[A-Z0-9]+)*-\d{4}$/;
const JURISDICTION_CODE = /^[A-Z]{2}(-[A-Z0-9]+)*$/;
const FRACTION = /^(-?\d+)\/(\d+)$/;

/** Explains why a money-like YAML value is not a string. */
function notAString(value: unknown): string {
  if (typeof value === "number" || typeof value === "bigint") {
    return `must be a quoted string, got the unquoted number ${String(value)}: YAML reads unquoted numbers as floating point, write it as "${String(value)}"`;
  }
  return `must be a quoted decimal string, got ${value === null ? "null" : typeof value}`;
}

/** A decimal written as a YAML string, parsed exactly. */
export const decimalString = z.unknown().transform((value, ctx): Rational => {
  if (typeof value !== "string") {
    ctx.addIssue({ code: "custom", message: notAString(value) });
    return z.NEVER;
  }
  try {
    return parseDecimal(value);
  } catch {
    ctx.addIssue({ code: "custom", message: `"${value}" is not a valid decimal number` });
    return z.NEVER;
  }
});

/** A CAIP-19 asset id that is in the asset registry (never a symbol such as "USDC"). */
const assetId = z.string().superRefine((value, ctx) => {
  try {
    getAsset(value);
  } catch (e) {
    if (!(e instanceof UnknownAssetError)) throw e;
    ctx.addIssue({
      code: "custom",
      message: `"${value}" is not a CAIP-19 asset id in the asset registry (packages/assets/registry/assets.yaml)`,
    });
  }
});

/** A decimal ("0.003684") or a fraction ("1/3"), parsed exactly. */
export const decimalOrFraction = z.unknown().transform((value, ctx): Rational => {
  if (typeof value !== "string") {
    ctx.addIssue({ code: "custom", message: notAString(value) });
    return z.NEVER;
  }
  const m = FRACTION.exec(value);
  if (m?.[1] !== undefined && m[2] !== undefined && BigInt(m[2]) !== 0n) {
    return rational(BigInt(m[1]), BigInt(m[2]));
  }
  try {
    return parseDecimal(value);
  } catch {
    ctx.addIssue({
      code: "custom",
      message: `"${value}" is neither a decimal nor a fraction "a/b" with b > 0`,
    });
    return z.NEVER;
  }
});

const text = z.string().min(1);
const country = z.string().regex(/^[A-Z]{2}$/, "must be a 2-letter upper-case country code");
const jurisdictionCode = z
  .string()
  .regex(JURISDICTION_CODE, "must be a jurisdiction code like PL or US-TX");
const isoDate = z.iso.date();

export const SCHEMES = [
  "domestic",
  "oss_union",
  "oss_non_union",
  "ioss",
  "foreign_simplified",
  "other",
] as const;
export const STATUSES = ["final", "needs_review", "pending_validation"] as const;
export const REGIMES = [
  "reverse_charge",
  "oss",
  "domestic",
  "out_of_scope",
  "zero_rated",
  "exempt",
  "foreign_registration",
] as const;
export const EVIDENCE_KINDS = [
  "ip_country",
  "declared_country",
  "billing_country",
  "card_issuer_country",
  "bank_country",
  "wallet_profile",
  "mandate",
] as const;

const input = z.strictObject({
  seller: z.strictObject({
    country,
    registrations: z
      .array(
        z.strictObject({
          jurisdiction: z.string().regex(JURISDICTION_CODE),
          scheme: z.enum(SCHEMES),
        }),
      )
      .default([]),
  }),
  buyer: z.strictObject({
    kind: z.enum(["business", "consumer", "unknown"]),
    country: country.optional(),
    tax_ids: z
      .array(
        z.strictObject({
          jurisdiction: z.string().regex(JURISDICTION_CODE),
          value: text,
          check: z.enum(["valid", "invalid", "unavailable", "not_checked"]),
        }),
      )
      .default([]),
    wallet: z.strictObject({ chain: text, address: text, proof: text }).optional(),
  }),
  transaction: z.strictObject({
    rail: text,
    kind: z.enum(["sale", "refund", "chargeback"]),
    amount: decimalString,
    asset: assetId,
    occurred_at: z.iso.datetime({ offset: true }),
    supply_type: text,
  }),
  evidence: z.array(z.strictObject({ kind: z.enum(EVIDENCE_KINDS), value: text })).default([]),
  fx: z
    .array(
      z.strictObject({ source: text, base: text, quote: text, date: isoDate, rate: decimalString }),
    )
    .default([]),
  context: z.record(z.string(), decimalString).default({}),
});

const expected = z.strictObject({
  status: z.enum(STATUSES),
  jurisdiction: jurisdictionCode.optional(),
  regime: z.enum(REGIMES).optional(),
  rate: decimalString.optional(),
  tax: decimalOrFraction.optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/, "must be a 3-letter currency code")
    .optional(),
  reason: text.optional(),
});

const legalBasis = z.strictObject({
  citation: text,
  url: z.string().regex(/^https:\/\/\S+$/, "url must start with https://"),
});

export const scenarioSchema = z
  .strictObject({
    id: z
      .string()
      .regex(ID_PATTERN, "id must match ^[A-Z]{2}(-[A-Z0-9]+)*-\\d{4}$ (e.g. PL-B2C-0001)"),
    title: text,
    jurisdiction: jurisdictionCode,
    draft: z.boolean().default(false),
    tags: z.strictObject({
      buyer_kind: text,
      rail: text,
      edge: z
        .union([text, z.array(text).min(1)])
        .transform((e) => (typeof e === "string" ? [e] : e)),
    }),
    input,
    expected,
    // An empty `legal_basis:` key reads as null in YAML; treat it as an empty list.
    legal_basis: z.preprocess((v) => v ?? [], z.array(legalBasis)),
    oracle: z.strictObject({ author: text, reviewed_at: isoDate }).optional(),
  })
  .superRefine((s, ctx) => {
    if (s.expected.status === "final") {
      for (const field of ["jurisdiction", "regime", "rate", "tax", "currency"] as const) {
        if (s.expected[field] === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["expected", field],
            message: "required when status is final",
          });
        }
      }
      if (s.legal_basis.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["legal_basis"],
          message: "status final needs at least one legal_basis with an https:// url",
        });
      }
    } else if (s.legal_basis.length === 0 && s.expected.reason === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["expected", "reason"],
        message: `status ${s.expected.status} needs a legal_basis or an expected.reason`,
      });
    }
  });

export type Scenario = z.output<typeof scenarioSchema>;
