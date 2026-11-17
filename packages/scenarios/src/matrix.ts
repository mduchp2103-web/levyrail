import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import type { Scenario } from "./schema.js";

export const AXES = ["jurisdiction", "buyer_kind", "rail", "edge"] as const;
export type AxisName = (typeof AXES)[number];

export interface AxisValue {
  value: string;
  /** Shown in reports but never counted as missing. */
  later: boolean;
  /** Edge values only: must also be covered in every jurisdiction. */
  perJurisdiction: boolean;
}

export interface Matrix {
  axes: Record<AxisName, AxisValue[]>;
  requirements: [AxisName, AxisName][];
}

const axisValue = z
  .union([
    z.string().min(1),
    z.strictObject({
      value: z.string().min(1),
      later: z.boolean().optional(),
      per_jurisdiction: z.boolean().optional(),
    }),
  ])
  .transform((v): AxisValue =>
    typeof v === "string"
      ? { value: v, later: false, perJurisdiction: false }
      : { value: v.value, later: v.later ?? false, perJurisdiction: v.per_jurisdiction ?? false },
  );

const axis = z.array(axisValue).min(1);
const axisName = z.enum(AXES);

const matrixSchema = z.strictObject({
  axes: z.strictObject({ jurisdiction: axis, buyer_kind: axis, rail: axis, edge: axis }),
  requirements: z
    .array(z.tuple([axisName, axisName]))
    .min(1)
    .refine((rs) => rs.every(([a, b]) => a !== b), "a requirement pairs two different axes"),
});

export function loadMatrix(path: string): Matrix {
  const result = matrixSchema.safeParse(parse(readFileSync(path, "utf8")));
  if (!result.success) {
    throw new Error(`Invalid matrix ${path}: ${z.prettifyError(result.error)}`);
  }
  return result.data;
}

/** The axis values a scenario sits on. */
export function coordinates(s: Scenario): Record<AxisName, string[]> {
  return {
    jurisdiction: [s.jurisdiction],
    buyer_kind: [s.tags.buyer_kind],
    rail: [s.tags.rail],
    edge: s.tags.edge,
  };
}
