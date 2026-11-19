import { writeFileSync } from "node:fs";
import { renderOpenApi } from "./openapi.js";

writeFileSync(new URL("../openapi.json", import.meta.url), renderOpenApi());
