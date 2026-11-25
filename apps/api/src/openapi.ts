import {
  EvidenceReceipt,
  JWKS_PATH,
  PROBLEMS,
  Problem,
  QuoteBindRequest,
  QuoteBindResult,
  QuoteRequest,
  QuoteResponse,
  ActionReceipt,
  ActionStatusResponse,
  CancelActionRequest,
  CancelActionResponse,
  DecisionRequest,
  DecisionResponse,
  OpenWorkflowRequest,
  OpenWorkflowResponse,
  ProposeActionRequest,
  ProposeActionResponse,
} from "@levyrail/contracts";
import { PaymentSettledEvent } from "@levyrail/contracts";
import { z } from "zod";
import { actionPaths } from "./openapi-actions.js";

const schema = (s: z.ZodType): Record<string, unknown> => {
  const out = z.toJSONSchema(s, {
    target: "draft-2020-12",
    unrepresentable: "any",
  }) as Record<string, unknown>;
  delete out.$schema;
  return out;
};
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (name: string) => ({ "application/json": { schema: ref(name) } });
const problemResp = (description: string) => ({
  description,
  content: { "application/problem+json": { schema: ref("Problem") } },
});

const problemTable = Object.entries(PROBLEMS)
  .map(([code, p]) => `\`${code}\` (${String(p.status)}): ${p.title}`)
  .join("; ");

const idempotencyKey = {
  name: "Idempotency-Key",
  in: "header",
  required: true,
  description:
    'RFC 9651 string, e.g. `"8e03978e-40d5-43e8-bc93-6894a57f9324"`. A retry with the same key and body returns the first answer.',
  schema: { type: "string" },
};

/** OpenAPI 3.1 of the v1 API; schemas come from the JSON Schema of @levyrail/contracts. */
export function buildOpenApi(): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Levyrail API",
      version: "1.0.0",
      description: `Errors are RFC 9457 problem details (application/problem+json). Problem codes: ${problemTable}.`,
    },
    servers: [{ url: "https://api.levyrail.com" }],
    paths: {
      "/v1/quotes": {
        post: {
          operationId: "createQuote",
          summary: "Tax quote for a payment request",
          security: [{ apiKey: ["quotes:write"] }],
          parameters: [idempotencyKey],
          requestBody: { required: true, content: json("QuoteRequest") },
          responses: {
            "200": {
              description: "Quote (signed) or the reason there is none",
              content: json("QuoteResponse"),
            },
            "400": problemResp("Invalid request or missing Idempotency-Key"),
            "401": problemResp("Missing or invalid API key"),
            "403": problemResp("Key lacks scope quotes:write"),
            "409": problemResp("A request with this Idempotency-Key is in flight"),
            "422": problemResp("Idempotency-Key used with a different request"),
          },
        },
      },
      "/v1/quotes/{id}/bind": {
        post: {
          operationId: "bindQuote",
          summary: "Bind a quote to a settled payment",
          security: [{ apiKey: ["quotes:bind"] }],
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            idempotencyKey,
          ],
          requestBody: { required: true, content: json("QuoteBindRequest") },
          responses: {
            "200": { description: "Bound", content: json("QuoteBindResult") },
            "400": problemResp("Invalid request"),
            "401": problemResp("Missing or invalid API key"),
            "403": problemResp("Key lacks scope quotes:bind"),
            "404": problemResp("Quote or payment not found"),
            "409": problemResp("Quote expired, already bound or does not match the payment"),
            "422": problemResp("Idempotency-Key used with a different request"),
          },
        },
      },
      [JWKS_PATH]: {
        get: {
          operationId: "getJwks",
          summary: "Public keys that verify signed quotes",
          responses: { "200": { description: "JWK Set (RFC 7517)" } },
        },
      },
      "/v1/receipts/{id}": {
        get: {
          operationId: "getReceipt",
          summary: "Public evidence receipt (not a tax invoice)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "Receipt without personal data",
              content: json("EvidenceReceipt"),
            },
            "404": problemResp("No such receipt (or no payment bound yet)"),
          },
        },
      },
      "/v1/connectors/x402/webhooks": {
        post: {
          operationId: "x402Webhook",
          summary: "com.levyrail.payment.settled from the x402 middleware (Standard Webhooks)",
          requestBody: {
            required: true,
            content: { "application/cloudevents+json": { schema: ref("PaymentSettledEvent") } },
          },
          responses: {
            "200": { description: "Stored (or already stored)" },
            "400": problemResp("Invalid event"),
            "401": problemResp("Bad or missing signature"),
          },
        },
      },
      "/v1/connectors/generic/events": {
        post: {
          operationId: "genericEvents",
          summary: "levyrail.generic.v2 batch",
          security: [{ apiKey: ["connectors:write"] }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object" } } },
          },
          responses: {
            "200": { description: "Stored" },
            "400": problemResp("Invalid batch"),
            "401": problemResp("Missing or invalid API key"),
            "403": problemResp("Key lacks scope connectors:write"),
          },
        },
      },
      ...actionPaths,
      "/health": {
        get: { operationId: "health", responses: { "200": { description: "Alive" } } },
      },
    },
    components: {
      securitySchemes: { apiKey: { type: "http", scheme: "bearer" } },
      schemas: {
        Problem: schema(Problem),
        QuoteRequest: schema(QuoteRequest),
        QuoteResponse: schema(QuoteResponse),
        QuoteBindRequest: schema(QuoteBindRequest),
        QuoteBindResult: schema(QuoteBindResult),
        EvidenceReceipt: schema(EvidenceReceipt),
        PaymentSettledEvent: schema(PaymentSettledEvent),
        ActionStatusResponse: schema(ActionStatusResponse),
        ActionReceipt: schema(ActionReceipt),
        OpenWorkflowRequest: schema(OpenWorkflowRequest),
        OpenWorkflowResponse: schema(OpenWorkflowResponse),
        ProposeActionRequest: schema(ProposeActionRequest),
        ProposeActionResponse: schema(ProposeActionResponse),
        CancelActionRequest: schema(CancelActionRequest),
        CancelActionResponse: schema(CancelActionResponse),
        DecisionRequest: schema(DecisionRequest),
        DecisionResponse: schema(DecisionResponse),
      },
    },
  };
}

export const renderOpenApi = (): string => `${JSON.stringify(buildOpenApi(), null, 2)}\n`;
