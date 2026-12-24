// Used by generate.sh: writes the request of the vectors, built by this package.
import { writeFileSync } from "node:fs";
import { buildTimestampRequest } from "../../src/index.js";

const root = Uint8Array.from({ length: 32 }, (_, i) => i);
const nonce = Uint8Array.from([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]);
writeFileSync(process.argv[2] ?? "q.tsq", buildTimestampRequest({ root, nonce }));
