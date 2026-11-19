import type { QuoteRequest } from "@levyrail/contracts";
import { createApiKey, type ApiKeyScope, withOrg } from "@levyrail/db";
import { createApp, createSettleWorker } from "../src/index.js";
import { deps as quoteDeps, freshDb } from "../../../packages/quote-service/test/harness.js";

export const PEPPER = "p".repeat(40);
export const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;

export async function setup(opts: { autoSettle?: boolean } = {}) {
  const { client, db, org } = await freshDb();
  const quote = await quoteDeps(db);
  const secrets = new Map<string, string[]>([[org, [SECRET]]]);
  const worker = createSettleWorker(quote);
  const app = createApp({
    ...(opts.autoSettle === true
      ? {
          onPaymentStored: (o: string, id: string) => {
            worker.notify(o, id);
          },
        }
      : {}),
    db,
    quote,
    apiKey: { pepper: PEPPER },
    webhookSecrets: { secretsFor: (o) => Promise.resolve(secrets.get(o) ?? []) },
    logger: { error: () => undefined },
  });
  const key = async (...scopes: ApiKeyScope[]) =>
    (await withOrg(db, org, (tx) => createApiKey(tx, org, scopes, { pepper: PEPPER }))).key;
  return { client, db, org, quote, app, key, worker };
}

export const idemKey = (n: string) => `"${n}"`;
export const post = (
  app: ReturnType<typeof createApp>,
  path: string,
  body: unknown,
  headers: Record<string, string>,
) =>
  app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

export { NOW, request, must } from "../../../packages/quote-service/test/harness.js";
export type { QuoteRequest };
