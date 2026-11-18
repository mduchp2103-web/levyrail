import {
  BatchError,
  type Capabilities,
  type Connector,
  type EvidenceInput,
  type Invalid,
  type NormalizedTransaction,
  type RawInput,
} from "../types.js";
import { checkHeader, csvRowToV2, parseCsv } from "./csv.js";
import { type GenericV2, SCHEMA_V1, SCHEMA_V2, V1_REJECTED, validateV2 } from "./v2.js";

const CAPABILITIES: Capabilities = {
  fields: [
    "externalRef",
    "occurredAt",
    "kind",
    "refundOf",
    "amount",
    "supplyType",
    "buyer",
    "agent",
  ],
  evidenceKinds: [
    "ip_country",
    "declared_country",
    "billing_country",
    "card_issuer_country",
    "bank_country",
    "wallet_profile",
    "mandate",
  ],
};

class RowError {
  constructor(readonly message: string) {}
}

/** Raw events of a `levyrail.generic.v1` batch: kept, so each one is reported as invalid. */
const v1Rows = new WeakSet<RawInput>();

/** Shared by the JSON and CSV variants: both end up as a v2 transaction. */
function genericConnector<Input>(
  id: string,
  parse: (input: Input) => RawInput[],
  toV2: (payload: unknown) => unknown,
): Connector<Input> {
  const cache = new WeakMap<RawInput, ReturnType<typeof validateV2>>();
  const validated = (raw: RawInput) => {
    let v = cache.get(raw);
    if (v === undefined) {
      const shaped = v1Rows.has(raw) ? new RowError(V1_REJECTED) : toV2(raw.payload);
      v = shaped instanceof RowError ? { reasons: [shaped.message] } : validateV2(shaped);
      cache.set(raw, v);
    }
    return v;
  };
  const ok = (raw: RawInput): GenericV2 | undefined => {
    const v = validated(raw);
    return "tx" in v ? v : undefined;
  };
  return {
    id,
    rail: "generic",
    observationSource: "generic",
    capabilities: () => CAPABILITIES,
    parse,
    normalize(raw): NormalizedTransaction | Invalid {
      const v = validated(raw);
      return "tx" in v ? v.tx : { invalid: true, reasons: v.reasons };
    },
    evidence: (raw): EvidenceInput[] => [...(ok(raw)?.evidence ?? [])],
    correlationKeys: (raw) => ({ ...(ok(raw)?.correlationKeys ?? {}) }),
  };
}

/** Input: a parsed JSON value or the JSON text of a batch `{ schema, transactions: [...] }`. */
export const genericJsonConnector: Connector = genericConnector(
  "generic-json",
  (input) => {
    let batch: unknown = input;
    if (typeof input === "string") {
      try {
        batch = JSON.parse(input);
      } catch (e) {
        throw new BatchError(`Batch is not valid JSON: ${(e as Error).message}`);
      }
    }
    if (typeof batch !== "object" || batch === null || Array.isArray(batch)) {
      throw new BatchError("Batch must be an object { schema, transactions }");
    }
    const b = batch as Record<string, unknown>;
    for (const k of Object.keys(b)) {
      if (k !== "schema" && k !== "transactions")
        throw new BatchError(`Batch: unknown field "${k}"`);
    }
    if (b.schema !== SCHEMA_V2 && b.schema !== SCHEMA_V1)
      throw new BatchError(`Batch: "schema" must be "${SCHEMA_V2}"`);
    if (!Array.isArray(b.transactions))
      throw new BatchError('Batch: "transactions" must be an array');
    const rows = b.transactions.map((payload: unknown, index): RawInput => ({ payload, index }));
    if (b.schema === SCHEMA_V1) for (const r of rows) v1Rows.add(r);
    return rows;
  },
  (payload) => payload,
);

/** Input: CSV text. The raw payload of each row is `{ column: cell }`, all strings. */
export const genericCsvConnector: Connector<string> = genericConnector(
  "generic-csv",
  (text) => {
    const [header, ...rows] = parseCsv(text);
    if (header === undefined) throw new BatchError("CSV is empty: a header line is required");
    checkHeader(header.cells);
    return rows.map((r, index) => {
      // A row with the wrong number of cells is kept whole so it is reported, not guessed at.
      const payload: Record<string, string> =
        r.cells.length === header.cells.length
          ? Object.fromEntries(header.cells.map((col, i) => [col, r.cells[i] ?? ""]))
          : { __cells__: JSON.stringify(r.cells) };
      return { payload, index, line: r.line };
    });
  },
  (payload) => {
    const row = payload as Record<string, string>;
    if ("__cells__" in row) return new RowError("row: number of cells does not match the header");
    return csvRowToV2(row);
  },
);
