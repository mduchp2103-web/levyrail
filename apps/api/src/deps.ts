import type { Db } from "@levyrail/db";
import type { ApiKeyOptions } from "@levyrail/db";
import type { CmsReader } from "@levyrail/contracts";
import type { QuoteServiceDeps } from "@levyrail/quote-service";

/** Standard Webhooks secrets (`whsec_…`) of an org, current first; empty = unknown org. */
export interface WebhookSecrets {
  secretsFor(orgId: string): Promise<readonly string[]>;
}

export interface ApiDeps {
  readonly db: Db;
  readonly quote: QuoteServiceDeps;
  readonly webhookSecrets: WebhookSecrets;
  /** Pepper for API keys; default: LEVYRAIL_API_KEY_PEPPER. */
  readonly apiKey?: ApiKeyOptions;
  /** Largest request body, bytes (default 256 KiB). */
  readonly maxBodyBytes?: number;
  /** Budget per request, ms (default 10 000). */
  readonly timeoutMs?: number;
  /**
   * Called after a payment event was stored, without blocking the response (the worker of
   * brief 16 PR C hooks in here). Errors are logged, never returned to the sender.
   */
  readonly onPaymentStored?: (orgId: string, transactionId: string) => void;
  readonly logger?: { error(message: string, error?: unknown): void };
  /**
   * Reads CMS posts for the action routes (draft check at proposal). Resolves each site's
   * credential on the server from its `credentialRef`. Absent → proposals answer 502.
   */
  readonly cmsReader?: CmsReader;
  /** Currency of receipt cost lines (LEVYRAIL_COST_CURRENCY at wiring); default USD. */
  readonly costCurrency?: string;
  /** Clock of the action routes; default: the system clock. */
  readonly now?: () => Date;
}
