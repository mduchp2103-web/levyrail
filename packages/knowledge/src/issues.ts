import { readFileSync } from "node:fs";
import { parse } from "yaml";
import type { z } from "zod";

export interface Issue {
  file: string;
  field: string;
  message: string;
}

/** Parses a YAML file against a zod schema; problems become issues, never exceptions. */
export function readYaml<T extends z.ZodType>(
  file: string,
  schema: T,
): { data?: z.output<T>; issues: Issue[] } {
  let raw: unknown;
  try {
    raw = parse(readFileSync(file, "utf8"));
  } catch (err) {
    return {
      issues: [
        { file, field: "(yaml)", message: err instanceof Error ? err.message : String(err) },
      ],
    };
  }
  const result = schema.safeParse(raw);
  if (result.success) return { data: result.data, issues: [] };
  return {
    issues: result.error.issues.map((i) => ({
      file,
      field: i.path.length > 0 ? i.path.join(".") : "(root)",
      message: i.message,
    })),
  };
}

export const formatIssues = (issues: readonly Issue[]): string =>
  issues.map((i) => `  ${i.file}\n    ${i.field}: ${i.message}`).join("\n");
