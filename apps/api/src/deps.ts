import type { Db } from "@levyrail/db";
import type { ApiKeyOptions } from "@levyrail/db";
import type { CmsReader } from "@levyrail/contracts";

export interface ApiDeps {
  readonly db: Db;
  /**
   * Unused since LEV-005a (tax routes archived): nothing reads `quote` or `webhookSecrets`. They
   * stay optional only so the existing test fixtures that still pass them keep compiling; they
   * go when those fixtures stop passing them (LEV-005a part 2).
   */
  readonly quote?: unknown;
  readonly webhookSecrets?: unknown;
  /** Pepper for API keys; default: LEVYRAIL_API_KEY_PEPPER. */
  readonly apiKey?: ApiKeyOptions;
  /** `/ready`: the migration hash this build expects (default: its newest migration). */
  readonly expectedMigrationHash?: string;
  /** `/ready`: hash and journal time of the migration this build expects. */
  readonly expectedMigration?: { readonly hash: string; readonly createdAt: bigint };
  /** `/ready`: budget for the database answer, ms (default 2 000). */
  readonly readyTimeoutMs?: number;
  /** `/ready`: how long one check's result is shared, ms (default 1 000). */
  readonly readyCacheMs?: number;
  /** Budget per request, ms (default 10 000). */
  readonly timeoutMs?: number;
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
