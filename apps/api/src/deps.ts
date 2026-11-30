import type { Db } from "@levyrail/db";
import type { ApiKeyOptions } from "@levyrail/db";
import type { CmsReader } from "@levyrail/contracts";
import type { AuthDeps } from "./auth/magic-link.js";

export interface ApiDeps {
  readonly db: Db;
  /**
   * Unused since LEV-005a (tax routes archived): nothing reads `quote` or `webhookSecrets`. They
   * stay optional only so the existing test fixtures that still pass them keep compiling; they
   * go when those fixtures stop passing them (LEV-005a part 2).
   */
  readonly quote?: unknown;
  readonly webhookSecrets?: unknown;
  /** Sign-in routes (ADR-005). Absent → they are not registered. */
  readonly auth?: AuthDeps;
  /** Pepper for API keys; default: LEVYRAIL_API_KEY_PEPPER. */
  readonly apiKey?: ApiKeyOptions;
  /** `/ready`: the migration hash this build expects (default: its newest migration). */
  readonly expectedMigrationHash?: string;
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
  /**
   * Actions an org may create per UTC day (ADR-005 §2.10; `LEVYRAIL_FREE_DAILY_ACTIONS` at
   * wiring). Default 100, the ADR's default: an unset value never means "no quota". 0 is
   * allowed and refuses every proposal (a deliberate "closed" setting, not a kill switch: no
   * audit row, no reason). The limit applies to every org until plans exist (hard rule 16).
   */
  readonly dailyActionLimit?: number;
  /** Clock of the action routes; default: the system clock. */
  readonly now?: () => Date;
}
