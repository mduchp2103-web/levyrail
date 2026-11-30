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
import { v1Paths, v1Schemas } from "./openapi-v1.js";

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

/** The paths of several tables merged: a path may carry operations from more than one. */
function mergePaths(
  ...tables: Record<string, Record<string, unknown>>[]
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const table of tables)
    for (const [path, item] of Object.entries(table)) out[path] = { ...out[path], ...item };
  return out;
}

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
    paths: mergePaths(actionPaths, v1Paths(), {
      "/health": {
        get: {
          operationId: "health",
          "x-levyrail-status": "implemented",
          responses: { "200": { description: "Alive" } },
        },
      },
    }),
    components: {
      securitySchemes: {
        apiKey: { type: "http", scheme: "bearer" },
        sessionCookie: { type: "apiKey", in: "cookie", name: "__Host-levyrail_session" },
      },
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
        ...v1Schemas(),
      },
    },
  };
}

export const renderOpenApi = (): string => `${JSON.stringify(buildOpenApi(), null, 2)}\n`;
