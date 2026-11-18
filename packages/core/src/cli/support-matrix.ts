import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { activeRulePacks, renderSupportMatrix } from "../support-matrix.js";

const root = new URL("../../../../", import.meta.url);
const target = new URL("docs/SUPPORT_MATRIX.md", root);
writeFileSync(
  target,
  renderSupportMatrix(activeRulePacks(fileURLToPath(new URL("knowledge/profiles", root)))),
);
console.log(`wrote ${target.pathname}`);
