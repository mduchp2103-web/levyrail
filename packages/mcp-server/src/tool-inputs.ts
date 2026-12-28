/**
 * The tools' input schemas in zod 4, built from the one data module of `@levyrail/sdk`
 * (ADR-024 §2.2). `@levyrail/agentkit` (ADR-024 step 2b) builds the same inputs in zod 3 from the
 * same data, and a test there will check that the two accept and refuse the same table and give the
 * same JSON Schema. Each object refuses fields it does not name; a check of the data module becomes
 * one `custom` issue per message.
 */
import {
  TOOL_INPUTS,
  type ToolInput,
  type ToolInputField,
  type ToolInputObject,
  type ToolName,
} from "@levyrail/sdk";
import { z } from "zod";

const object = (o: ToolInputObject): z.ZodType => {
  const shape: Record<string, z.ZodType> = {};
  for (const [name, f] of Object.entries(o.fields)) shape[name] = field(f);
  const takes = Object.keys(shape).join(", ");
  const strict = z.strictObject(shape, {
    // a field with another name is answered with the names this object takes, never with a value
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `Unrecognized: ${issue.keys.map((k) => JSON.stringify(k)).join(", ")}. It takes: ${takes}`
        : undefined,
  });
  const check = o.check;
  return check === undefined
    ? strict
    : strict.superRefine((value, ctx) => {
        for (const message of check(value)) ctx.addIssue({ code: "custom", message });
      });
};

function field(f: ToolInputField): z.ZodType {
  let s: z.ZodType;
  switch (f.type) {
    case "string":
      s = f.pattern === undefined ? z.string() : z.string().regex(f.pattern);
      break;
    case "enum":
      s = z.enum(f.values);
      break;
    case "int":
      s = z.number().int().min(f.min).max(f.max);
      break;
    case "payload":
      // zod leaves an own `__proto__` key out of a record without a word: refused here, before that
      s = z.preprocess(
        (v, ctx) => {
          if (typeof v === "object" && v !== null && Object.hasOwn(v, "__proto__"))
            ctx.addIssue({ code: "custom", message: "__proto__ is not a payload field" });
          return v;
        },
        z.record(z.string(), z.unknown()),
      );
      break;
    case "object":
      s = object(f);
      break;
    case "array":
      s = z.array(object(f.items)).max(f.max);
      break;
  }
  if (f.optional === true) s = s.optional();
  return f.description === undefined ? s : s.describe(f.description);
}

/** A tool's input schema, typed as the data module's `ToolInput`. */
export const toolInput = <N extends ToolName>(name: N): z.ZodType<ToolInput<N>> =>
  object(TOOL_INPUTS[name]) as z.ZodType<ToolInput<N>>;
