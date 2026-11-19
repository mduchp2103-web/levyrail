import { z } from "zod";
import { FallbackPolicy } from "./fallback.js";
import { AtomicAmount } from "./numbers.js";
import { PaymentSettledData } from "./payment-settled.js";
import { Problem } from "./problem.js";
import {
  Quote,
  QuoteBindRequest,
  QuoteBindResult,
  QuoteRequest,
  TaxDetermination,
} from "./quote.js";
import { QuoteResponse } from "./quote-response.js";
import { EvidenceReceipt } from "./receipt.js";
import { EuB2cDestinationElection, QuotePolicy } from "./settings.js";
import { LevyrailTaxInfo, LevyrailTaxSettlementInfo } from "./x402-tax.js";

/** Every contract published as JSON Schema (draft 2020-12), by file name. */
export const CONTRACT_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "atomic-amount": AtomicAmount,
  problem: Problem,
  "quote-request": QuoteRequest,
  quote: Quote,
  "quote-response": QuoteResponse,
  "quote-bind-request": QuoteBindRequest,
  "quote-bind-result": QuoteBindResult,
  "tax-determination": TaxDetermination,
  "levyrail-tax-info": LevyrailTaxInfo,
  "levyrail-tax-settlement-info": LevyrailTaxSettlementInfo,
  "fallback-policy": FallbackPolicy,
  "evidence-receipt": EvidenceReceipt,
  "payment-settled-data": PaymentSettledData,
  "eu-b2c-destination-election": EuB2cDestinationElection,
  "quote-policy": QuotePolicy,
};

export function contractJsonSchemas(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, schema] of Object.entries(CONTRACT_SCHEMAS)) {
    const json = z.toJSONSchema(schema, { target: "draft-2020-12", unrepresentable: "any" });
    out[`${name}.json`] =
      `${JSON.stringify({ $id: `https://levyrail.com/schemas/${name}.json`, ...json }, null, 2)}\n`;
  }
  return out;
}
