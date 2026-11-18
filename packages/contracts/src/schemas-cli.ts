import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { contractJsonSchemas } from "./schemas.js";

// pnpm --filter @levyrail/contracts contracts:schemas
const dir = fileURLToPath(new URL("../schemas/", import.meta.url));
mkdirSync(dir, { recursive: true });
for (const [file, text] of Object.entries(contractJsonSchemas())) writeFileSync(dir + file, text);
console.log(
  `Wrote ${String(Object.keys(contractJsonSchemas()).length)} schemas to packages/contracts/schemas/`,
);
