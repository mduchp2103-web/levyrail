import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import * as L from "../../../packages/sdk-ts/src/index.js";
const one = async (c: any): Promise<unknown> => {
  const o = { expectedIssuer: c.iss };
  if (c.fn === "receipt") return L.verifyReceipt(c.jws, c.jwks, o);
  if (c.fn === "verification") return L.verifyVerificationReceipt(c.jws, c.jwks, { ...o, expectedVerificationId: c.want });
  if (c.fn === "confirmation") return L.verifyConfirmation(c.jws, c.jwks, { ...o, expectedConfirmationId: c.want });
  if (c.fn === "anchor") return L.verifyAnchorProof(c.jws, c.anchor, { kind: c.kind });
  if (c.fn === "webhook") return L.verifyWebhook(c.headers, c.body, { secrets: c.secrets, now: new Date(c.now * 1000) });
  if (c.fn === "onchain")
    return L.checkAnchorOnChain(c.anchor, c.entry, { rpcUrl: c.url, expectedAnchorAddress: c.addr, from: c.from_, until: c.until,
      fetch: (async (_u: unknown, init: any) => {
        const q = JSON.parse(init.body); let m = q.method;
        if (m === "eth_getBlockByNumber" && q.params[0] === "finalized") m = "finalized";
        return new Response(c.answers[m].replaceAll("@ID@", String(q.id)), { status: c.status });
      }) as any });
  if (c.fn === "signatures") {
    const a = await L.verifyReceiptAnchors(c.receipt, c.jwks, o);
    return { v: await L.verifyReceiptSignatures(c.receipt, c.jwks, { ...o, anchors: a } as any), a };
  }
  return L.verifyEvidencePackProofs(new Uint8Array(Buffer.from(c.pack, "base64")), c.jwks, { ...o, expectedKind: c.kind, expectedReceiptId: c.want });
};
for await (const line of createInterface({ input: createReadStream(process.argv[2]!) })) {
  const c = JSON.parse(line);
  let r: unknown;
  try { r = await one(c); } catch (e) { r = { THREW: String(e).slice(0, 200) }; }
  console.log(JSON.stringify({ id: c.id, r }));
}
