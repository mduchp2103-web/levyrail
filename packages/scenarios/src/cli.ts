import { resolve } from "node:path";
import { runCheck } from "./check.js";

const args = process.argv.slice(2);
const strict = args.includes("--strict");
const dir = resolve(args.find((a) => !a.startsWith("--")) ?? "scenarios");
const { exitCode, output } = runCheck({ dir, strict });
console.log(output);
process.exitCode = exitCode;
