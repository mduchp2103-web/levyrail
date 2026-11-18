import { z } from "zod";
import { UUID_V7_RE } from "./uuid.js";

/** Event types Levyrail emits: V2.1 §5 groups plus quote and obligation events. */
const TYPE_GROUPS: Readonly<Record<string, RegExp>> = {
  supply: /^[a-z_]+$/,
  payment: /^[a-z_]+$/,
  settlement: /^[a-z_]+$/,
  payout: /^[a-z_]+$/,
  invoice: /^[a-z_]+$/,
  entity: /^verified$/,
  mandate: /^(granted|revoked)$/,
  wallet: /^proof_submitted$/,
  tax: /^determined$/,
  credit_note: /^issued$/,
  quote: /^(created|issued|bound|consumed|expired|voided)$/,
  obligation: /^(approaching|exceeded)$/,
};

export function isLevyrailEventType(type: string): boolean {
  const m = /^com\.levyrail\.([a-z_]+)\.([a-z_]+)$/.exec(type);
  if (m?.[1] === undefined || m[2] === undefined) return false;
  return TYPE_GROUPS[m[1]]?.test(m[2]) ?? false;
}

const CORE = new Set([
  "specversion",
  "id",
  "type",
  "source",
  "subject",
  "time",
  "datacontenttype",
  "dataschema",
  "data",
]);
/** CloudEvents 1.0 attribute names: [a-z0-9], ≤ 20 characters, not "data". */
const ATTR_NAME = /^[a-z0-9]{1,20}$/;
const INT32 = (n: number) => Number.isInteger(n) && n >= -(2 ** 31) && n <= 2 ** 31 - 1;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const Rfc3339 = z.string().regex(RFC3339, "must be an RFC 3339 timestamp");

const envelope = {
  specversion: z.literal("1.0"),
  id: z.string().regex(UUID_V7_RE, "must be a UUIDv7"),
  type: z.string().refine(isLevyrailEventType, { message: "unknown Levyrail event type" }),
  source: z.string().min(1),
  subject: z.string().min(1).optional(),
  time: Rfc3339,
  datacontenttype: z.literal("application/json"),
  dataschema: z.url().optional(),
  // Levyrail extension attributes (CloudEvents type String / Timestamp).
  tenantid: z.string().min(1),
  correlationid: z.string().min(1).optional(),
  idempotencykey: z.string().min(1).optional(),
  recordedat: Rfc3339,
};

/**
 * Levyrail CloudEvents 1.0 envelope (JSON format). Extension attributes must use the
 * CloudEvents type system: no arrays or objects (so evidence references live in
 * `data.evidence_refs`), lower-case [a-z0-9] names of at most 20 characters.
 */
export function levyrailEvent<T extends z.ZodType>(data: T) {
  return z
    .object({ ...envelope, data })
    .catchall(z.unknown())
    .superRefine((ev, ctx) => {
      for (const [k, v] of Object.entries(ev)) {
        if (CORE.has(k)) continue;
        if (!ATTR_NAME.test(k)) {
          ctx.addIssue({
            code: "custom",
            path: [k],
            message: "attribute names are [a-z0-9]{1,20}",
          });
        }
        const ok =
          typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && INT32(v));
        if (!ok) {
          ctx.addIssue({
            code: "custom",
            path: [k],
            message:
              "extension attributes must be String, Boolean or Integer (no arrays or objects)",
          });
        }
      }
    });
}

export type LevyrailEvent<T> = {
  specversion: "1.0";
  id: string;
  type: string;
  source: string;
  subject?: string;
  time: string;
  datacontenttype: "application/json";
  dataschema?: string;
  tenantid: string;
  correlationid?: string;
  idempotencykey?: string;
  recordedat: string;
  data: T;
};
