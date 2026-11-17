import { AsyncLocalStorage } from "node:async_hooks";
import type { HTTPAdapter, SettleResultContext, x402ResourceServer } from "@x402/core/server";
import { DEFAULT_COUNTRY_HEADER, buildEvent, cleanCountry, transportAdapter } from "./event.js";
import { type Logger, Reporter, type ReporterOptions } from "./reporter.js";

export interface LevyrailOptions<Req = HTTPAdapter> extends ReporterOptions {
  /**
   * Country of the request (ISO 3166-1 alpha-2), e.g. from your own GeoIP lookup.
   * Receives the framework's request (Express `Request`, Hono `Context`, Next `NextRequest`).
   * Default: the `CF-IPCountry` header, if present. Never return or log the IP itself.
   */
  getCountry?: (req: Req) => string | null | undefined | Promise<string | null | undefined>;
}

/** The framework request of the payment being processed, set by the framework wrappers. */
export const requestStore = new AsyncLocalStorage<unknown>();

const attached = new WeakMap<x402ResourceServer, Reporter>();

/**
 * Registers an x402 `afterSettle` hook that reports each successful settlement to Levyrail.
 * The hook only queues the event, so it never delays or breaks the paid response.
 * Calling it twice for the same server returns the existing reporter (one event per payment).
 */
export function attachLevyrail<Req = HTTPAdapter>(
  server: x402ResourceServer,
  options: LevyrailOptions<Req>,
): Reporter {
  const existing = attached.get(server);
  if (existing !== undefined) return existing;
  const reporter = new Reporter(options);
  const logger: Logger = options.logger ?? {
    warn: (m, e) => {
      console.warn(m, e);
    },
  };
  const now = options.now ?? (() => new Date());
  // The SDK awaits this hook before answering the client, so it only reads what it needs
  // synchronously and does the rest (getCountry, sending) in the background.
  server.onAfterSettle((ctx: SettleResultContext) => {
    try {
      const event = buildEvent(ctx, null, now());
      if (event === undefined) return Promise.resolve();
      const req = (requestStore.getStore() ?? transportAdapter(ctx)) as Req | undefined;
      const header = transportAdapter(ctx)?.getHeader(DEFAULT_COUNTRY_HEADER);
      void resolveCountry(options, req, header, logger).then((ipCountry) => {
        event.evidence.ip_country = ipCountry;
        reporter.report(event);
      });
    } catch (error) {
      // Recording must never fail the payment that already settled.
      logger.warn("Levyrail x402: could not record settlement", error);
    }
    return Promise.resolve();
  });
  attached.set(server, reporter);
  return reporter;
}

async function resolveCountry<Req>(
  options: LevyrailOptions<Req>,
  req: Req | undefined,
  defaultHeader: string | undefined,
  logger: Logger,
): Promise<string | null> {
  if (options.getCountry === undefined) return cleanCountry(defaultHeader);
  if (req === undefined) return null;
  try {
    return cleanCountry(await options.getCountry(req));
  } catch (error) {
    logger.warn("Levyrail x402: getCountry failed", error);
    return null;
  }
}
