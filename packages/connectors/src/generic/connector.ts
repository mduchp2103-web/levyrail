import {
  BatchError,
  type Capabilities,
  type Connector,
  type EvidenceInput,
  type Invalid,
  type NormalizedTransaction,
  type RawInput,
} from "../types.js";
import { checkHeader, csvRowToV1, parseCsv } from "./csv.js";
import { type GenericV1, SCHEMA_V1, validateV1 } from "./v1.js";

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

/** Shared by the JSON and CSV variants: both end up as a v1 transaction. */
function genericConnector<Input>(
  id: string,
  parse: (input: Input) => RawInput[],
  toV1: (payload: unknown) => unknown,
): Connector<Input> {
  const cache = new WeakMap<RawInput, ReturnType<typeof validateV1>>();
  const validated = (raw: RawInput) => {
    let v = cache.get(raw);
    if (v === undefined) {
      const shaped = toV1(raw.payload);
      v = shaped instanceof RowError ? { reasons: [shaped.message] } : validateV1(shaped);
      cache.set(raw, v);
    }
    return v;
  };
  const ok = (raw: RawInput): GenericV1 | undefined => {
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
    if (b.schema !== SCHEMA_V1) throw new BatchError(`Batch: "schema" must be "${SCHEMA_V1}"`);
    if (!Array.isArray(b.transactions))
      throw new BatchError('Batch: "transactions" must be an array');
    return b.transactions.map((payload: unknown, index) => ({ payload, index }));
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
    return csvRowToV1(row);
  },
);
