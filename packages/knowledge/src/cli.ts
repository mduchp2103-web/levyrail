import { resolve } from "node:path";
import { formatValidation, knowledgePaths, validateKnowledge } from "./validate.js";

const [command = "validate", ...rest] = process.argv.slice(2);
const root = resolve(rest.find((a) => !a.startsWith("--")) ?? "knowledge");

if (command === "validate") {
  const result = validateKnowledge(knowledgePaths(root));
  console.log(formatValidation(result));
  process.exitCode = result.issues.length > 0 ? 1 : 0;
} else {
  console.error(`Unknown command: ${command}`);
  process.exitCode = 2;
}
