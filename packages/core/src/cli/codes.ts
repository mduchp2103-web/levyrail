import { writeFileSync } from "node:fs";
import { renderCodesMd } from "../codes-doc.js";

const target = new URL("../../CODES.md", import.meta.url);
writeFileSync(target, renderCodesMd());
console.log(`wrote ${target.pathname}`);
