import { x402Connector, ingest, genericJsonConnector, BatchError } from "@levyrail/connectors";
import {
  JWKS_PATH,
  QuoteBindRequest,
  QuoteRequest,
  type QuoteResponse,
  validationProblem,
} from "@levyrail/contracts";
import {
  QuoteBindError,
  bindQuotePayment,
  createQuote,
  verifySignedQuote,
} from "@levyrail/quote-service";
import { type Context, Hono } from "hono";
import { type Env, requireScope } from "./auth.js";
import type { ApiDeps } from "./deps.js";
import { idempotent } from "./idempotent.js";
import { problemAnswer, problemResponse } from "./problems.js";
import { loadReceipt } from "./receipts.js";
import { registerActionWriteRoutes } from "./routes/actions.js";
import { registerActionReadRoutes } from "./routes/actions-read.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The Levyrail HTTP API v1. Every error is `application/problem+json` (RFC 9457). */
export function createApp(deps: ApiDeps): Hono<Env> {
  const app = new Hono<Env>();
  const maxBody = deps.maxBodyBytes ?? 256 * 1024;
  const timeoutMs = deps.timeoutMs ?? 10_000;

  // Time budget per request.
  app.use("*", async (c: Context<Env>, next) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => {
        resolve("late");
      }, timeoutMs);
    });
    const won = await Promise.race([next().then(() => "done" as const), late]);
    clearTimeout(timer);
    if (won === "late")
      c.res = problemResponse(c, "tax_quote_unavailable", { detail: "request timed out" });
  });

  /** The body as text, refusing anything larger than the limit. */
  const readBody = async (c: { req: { raw: Request; header(n: string): string | undefined } }) => {
    const declared = Number(c.req.header("Content-Length") ?? "0");
    if (declared > maxBody) return null;
    const text = await c.req.raw.text();
    return new TextEncoder().encode(text).length > maxBody ? null : text;
  };

  app.get("/health", (c) => c.json({ status: "ok" }));

  app.get(JWKS_PATH, (c) =>
    c.json(deps.quote.signingKey.jwks, 200, { "Cache-Control": "public, max-age=300" }),
  );

  app.get("/v1/receipts/:id", async (c) => {
    const receipt = await loadReceipt(deps.db, c.req.param("id"));
    if (receipt === null) return problemResponse(c, "not_found", { detail: "no such receipt" });
    return c.json(receipt, 200, { "Cache-Control": "public, max-age=60" });
  });

  app.post("/v1/quotes", requireScope(deps, "quotes:write"), async (c) => {
    const text = await readBody(c);
    if (text === null) return problemResponse(c, "validation_failed", { detail: "body too large" });
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
    return idempotent(c, deps, json, async () => {
      const req = QuoteRequest.safeParse(json);
      if (!req.success) {
        const p = validationProblem(req.error);
        return { status: p.status, body: { ...p, instance: new URL(c.req.url).pathname } };
      }
      const r = await createQuote(deps.quote, c.get("auth").orgId, req.data);
      const body: QuoteResponse = {
        status: r.status,
        quote: r.jws,
        review_reasons: r.review_reasons,
      };
      return { status: 200, body };
    });
  });

  app.post("/v1/quotes/:id/bind", requireScope(deps, "quotes:bind"), async (c) => {
    const text = await readBody(c);
    if (text === null) return problemResponse(c, "validation_failed", { detail: "body too large" });
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
    const id = c.req.param("id");
    return idempotent(c, deps, json, async () => {
      const req = QuoteBindRequest.safeParse(json);
      if (!req.success) {
        const p = validationProblem(req.error);
        return { status: p.status, body: { ...p, instance: new URL(c.req.url).pathname } };
      }
      const orgId = c.get("auth").orgId;
      try {
        const quote = await verifySignedQuote(deps.quote, req.data.quote);
        if (quote.quote_id !== id)
          return problemAnswer(c, "validation_failed", {
            detail: "the quote in the body is not the quote in the path",
          });
        const r = await bindQuotePayment(deps.quote, orgId, req.data);
        if (r.outcome === "bound") return { status: 200, body: r };
        const code =
          r.outcome === "expired"
            ? "quote_expired"
            : r.outcome === "already_bound"
              ? "quote_already_bound"
              : r.outcome === "snapshot_mismatch"
                ? "quote_snapshot_mismatch"
                : "quote_amount_mismatch";
        return problemAnswer(c, code, { detail: r.outcome });
      } catch (e) {
        if (!(e instanceof QuoteBindError)) throw e;
        if (e.code === "quote_not_found") return problemAnswer(c, "quote_not_found");
        if (e.code === "payment_not_found")
          return problemAnswer(c, "not_found", { detail: e.message });
        return problemAnswer(c, "validation_failed", { detail: e.message });
      }
    });
  });

  app.post("/v1/connectors/x402/webhooks", async (c) => {
    const text = await readBody(c);
    if (text === null) return problemResponse(c, "validation_failed", { detail: "body too large" });
    // The org is named by the event's tenantid, but only a valid signature makes it count:
    // an unknown org and a bad signature look the same.
    let tenant: unknown;
    try {
      tenant = (JSON.parse(text) as { tenantid?: unknown } | null)?.tenantid;
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
    const orgId = typeof tenant === "string" && UUID.test(tenant) ? tenant : null;
    const secrets = orgId === null ? [] : await deps.webhookSecrets.secretsFor(orgId);
    const [first] = secrets;
    if (orgId === null || first === undefined)
      return problemResponse(c, "unauthorized", {}, { "WWW-Authenticate": "Webhook" });
    const connector = x402Connector({
      secret: first,
      webhookSecrets: secrets,
      now: () => deps.quote.clock.now(),
    });
    const headers = Object.fromEntries(c.req.raw.headers.entries());
    if (headers["webhook-id"] === undefined)
      return problemResponse(c, "validation_failed", {
        detail: "only Standard Webhooks (CloudEvents) deliveries are accepted here",
      });
    return ingestResponse(c, deps, orgId, () =>
      ingest(deps.db, orgId, connector, { body: text, headers }),
    );
  });

  app.post("/v1/connectors/generic/events", requireScope(deps, "connectors:write"), async (c) => {
    const text = await readBody(c);
    if (text === null) return problemResponse(c, "validation_failed", { detail: "body too large" });
    const orgId = c.get("auth").orgId;
    return ingestResponse(c, deps, orgId, () => ingest(deps.db, orgId, genericJsonConnector, text));
  });

  registerActionWriteRoutes(app, deps);
  registerActionReadRoutes(app, deps);

  app.notFound((c) => problemResponse(c, "not_found"));
  app.onError((e, c) => {
    deps.logger?.error("unhandled error", e);
    return problemResponse(c, "internal");
  });
  return app;
}

type IngestRun = () => ReturnType<typeof ingest>;

async function ingestResponse(
  c: Context<Env>,
  deps: ApiDeps,
  orgId: string,
  run: IngestRun,
): Promise<Response> {
  let results: Awaited<ReturnType<typeof ingest>>;
  try {
    results = await run();
  } catch (e) {
    if (e instanceof BatchError) {
      // A rejected signature must look like any other bad credential.
      return /rejected/.test(e.message)
        ? problemResponse(c, "unauthorized", {}, { "WWW-Authenticate": "Webhook" })
        : problemResponse(c, "validation_failed", { detail: e.message });
    }
    throw e;
  }
  const bad = results.filter((r) => r.status === "invalid" || r.status === "conflict");
  if (bad.length > 0) {
    return problemResponse(c, "validation_failed", {
      errors: bad.flatMap((r) =>
        r.reasons.map((reason) => ({ path: `$[${String(r.index)}]`, message: reason })),
      ),
    });
  }
  for (const r of results) {
    if (r.status === "created" && r.transactionId !== undefined) {
      const onStored = deps.onPaymentStored;
      if (onStored !== undefined) {
        const id = r.transactionId;
        queueMicrotask(() => {
          try {
            onStored(orgId, id);
          } catch (e) {
            deps.logger?.error("onPaymentStored failed", e);
          }
        });
      }
    }
  }
  return c.json({
    results: results.map((r) => ({
      index: r.index,
      status: r.status,
      transaction_id: r.transactionId ?? null,
    })),
  });
}
