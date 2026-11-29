import {
  PROBLEMS,
  Problem,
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

const problemTable = Object.entries(PROBLEMS)
  .map(([code, p]) => `\`${code}\` (${String(p.status)}): ${p.title}`)
  .join("; ");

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
      ...actionPaths,
      "/health": {
        get: { operationId: "health", responses: { "200": { description: "Alive" } } },
      },
    },
    components: {
      securitySchemes: { apiKey: { type: "http", scheme: "bearer" } },
      schemas: {
        Problem: schema(Problem),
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
