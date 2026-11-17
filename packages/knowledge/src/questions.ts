import { z } from "zod";
import { type Issue, readYaml } from "./issues.js";

export const QUESTION_COUNT = 42;
export const ANSWER_TYPES = ["enum", "decimal", "boolean", "text", "date", "list"] as const;

export const FIELD_TYPES = [
  "enum",
  "enum_list",
  "decimal",
  "boolean",
  "date",
  "duration",
  "integer",
  "country_list",
  "text",
] as const;

const fieldSchema = z
  .strictObject({
    key: z.string().regex(/^[a-z][a-z0-9_]*$/, "field key must be snake_case"),
    type: z.enum(FIELD_TYPES),
    values: z.array(z.string().min(1)).min(1).optional(),
  })
  .superRefine((f, ctx) => {
    const needsValues = f.type === "enum" || f.type === "enum_list";
    if (needsValues && f.values === undefined) {
      ctx.addIssue({ code: "custom", message: `${f.key}: ${f.type} needs values` });
    }
    if (needsValues && f.values !== undefined && !f.values.includes("other")) {
      ctx.addIssue({ code: "custom", message: `${f.key}: every enum must offer "other"` });
    }
    if (!needsValues && f.values !== undefined) {
      ctx.addIssue({ code: "custom", message: `${f.key}: only enum fields take values` });
    }
  });

export type QuestionField = z.output<typeof fieldSchema>;

const questionSchema = z.strictObject({
  id: z.string().regex(/^Q\d{2}$/, "id must look like Q01"),
  topic: z.string().regex(/^[a-z0-9_]+$/),
  text: z.string().min(1),
  answer_type: z.enum(ANSWER_TYPES),
  applies_to: z.enum(["all", "vat", "gst", "sales_tax"]),
  /** For answer_type enum: the only accepted values (omitted = any non-empty string). */
  allowed_values: z.array(z.string().min(1)).min(1).optional(),
  /** Machine-readable answer fields (at least one). */
  fields: z
    .array(fieldSchema)
    .min(1, "every question needs at least one field")
    .refine((fs) => new Set(fs.map((f) => f.key)).size === fs.length, "field keys must be unique"),
});

export type Question = z.output<typeof questionSchema>;

/** Loads questions.yaml: exactly Q01..Q42, in order, no duplicates. */
export function loadQuestions(file: string): { questions: Question[]; issues: Issue[] } {
  const { data, issues } = readYaml(file, z.strictObject({ questions: z.array(questionSchema) }));
  const questions = data?.questions ?? [];
  if (data === undefined) return { questions, issues };
  const expected = Array.from(
    { length: QUESTION_COUNT },
    (_, i) => `Q${String(i + 1).padStart(2, "0")}`,
  );
  const ids = questions.map((q) => q.id);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dupes.length > 0)
    issues.push({ file, field: "questions", message: `duplicate ids: ${dupes.join(", ")}` });
  if (ids.join() !== expected.join()) {
    const missing = expected.filter((id) => !ids.includes(id));
    issues.push({
      file,
      field: "questions",
      message: `must be exactly Q01..Q${String(QUESTION_COUNT)} in order (got ${String(ids.length)}${missing.length > 0 ? `, missing ${missing.join(", ")}` : ""})`,
    });
  }
  return { questions, issues };
}

/** Questions that apply to a jurisdiction with this tax type. */
export const applicableQuestions = (questions: readonly Question[], taxType: string): Question[] =>
  questions.filter((q) => q.applies_to === "all" || q.applies_to === taxType);
