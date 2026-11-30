import {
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
import { openResponse, v1Paths, v1Schemas } from "./openapi-v1.js";

const schema = (s: z.ZodType): Record<string, unknown> => {
  const out = z.toJSONSchema(s, {
    target: "draft-2020-12",
    unrepresentable: "any",
  }) as Record<string, unknown>;
  delete out.$schema;
  return out;
};

/**
 * The limit of a text the managed demo's schema checks with a refinement (`normalizedLength` of
 * action-api.ts, not C3's file), as a sentence like the `freeText` ones (spec §1.5).
 */
const withLimits = (
  s: Record<string, unknown>,
  limits: Record<string, number>,
): Record<string, unknown> => {
  const properties = { ...(s.properties as Record<string, Record<string, unknown>>) };
  for (const [name, max] of Object.entries(limits))
    properties[name] = {
      ...properties[name],
      description: `At most ${String(max)} characters, counted as code points after Unicode NFC and LF normalisation (spec §1.5).`,
    };
  return { ...s, properties };
};

const internal = (s: Record<string, unknown>): Record<string, unknown> => ({
  ...s,
  "x-levyrail-status": "internal",
});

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
      description:
        "Errors are RFC 9457 problem details (application/problem+json) with a stable `code`, an open set: the codes of docs/api-spec-v1.md §1.7, §4.10 and §6.7. Money is always a string of micro-units.",
    },
    servers: [{ url: "https://api.levyrail.com" }],
    paths: mergePaths(v1Paths(), {
      "/health": {
        get: {
          operationId: "health",
          "x-levyrail-status": "implemented",
          "x-levyrail-kind": "none",
          security: [],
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
        ActionStatusResponse: schema(ActionStatusResponse),
        ActionReceipt: schema(ActionReceipt),
        // the managed demo: internal, so the public projection can drop them (spec §0)
        OpenWorkflowRequest: internal(schema(OpenWorkflowRequest)),
        OpenWorkflowResponse: internal(
          openResponse("OpenWorkflowResponse", schema(OpenWorkflowResponse)),
        ),
        ProposeActionRequest: internal(
          withLimits(schema(ProposeActionRequest), { title: 500, content: 200_000 }),
        ),
        ProposeActionResponse: internal(
          openResponse("ProposeActionResponse", schema(ProposeActionResponse)),
        ),
        CancelActionRequest: schema(CancelActionRequest),
        CancelActionResponse: openResponse("CancelActionResponse", schema(CancelActionResponse)),
        DecisionRequest: schema(DecisionRequest),
        DecisionResponse: openResponse("DecisionResponse", schema(DecisionResponse)),
        ...v1Schemas(),
      },
    },
  };
}

export const renderOpenApi = (): string => `${JSON.stringify(buildOpenApi(), null, 2)}\n`;
