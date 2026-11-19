import type { Packs } from "@levyrail/core";
import { type Db, getActiveRulePack, getTaxSettingAt, rulePacks } from "@levyrail/db";
import { getLatestRateOnOrBefore } from "@levyrail/fx";
import { type RulePack, rulePackFileSchema } from "@levyrail/knowledge";
import { eq } from "drizzle-orm";
import type { Clock, FxFound, FxQuery, FxSource, RulePackSource, SettingsSource } from "./ports.js";
import { systemClock } from "./ports.js";

/**
 * Active RulePacks from the database, cached in memory per tax-point day and reloaded after
 * `ttlMs` (default 60 s). Only `active` packs: a draft or retired pack is never used.
 */
export class DbRulePackSource implements RulePackSource {
  private readonly cache = new Map<string, { at: number; packs: Packs }>();
  constructor(
    private readonly db: Db,
    private readonly options: { ttlMs?: number; clock?: Clock } = {},
  ) {}

  async packsAt(at: Date): Promise<Packs> {
    const clock = this.options.clock ?? systemClock;
    const day = at.toISOString().slice(0, 10);
    const hit = this.cache.get(day);
    const t = clock.now().getTime();
    if (hit !== undefined && t - hit.at < (this.options.ttlMs ?? 60_000)) return hit.packs;
    const codes = await this.db
      .selectDistinct({ code: rulePacks.jurisdictionCode })
      .from(rulePacks)
      .where(eq(rulePacks.status, "active"));
    const packs: Record<string, RulePack> = {};
    for (const { code } of codes) {
      const row = await getActiveRulePack(this.db, code, at);
      if (row?.status !== "active") continue;
      packs[code] = rulePackFileSchema.parse(row.content);
    }
    this.cache.set(day, { at: t, packs });
    return packs;
  }
}

export class DbSettingsSource implements SettingsSource {
  constructor(private readonly db: Db) {}
  get(
    orgId: string,
    kind: Parameters<SettingsSource["get"]>[1],
    jurisdiction: string | null,
    at: Date,
  ) {
    return getTaxSettingAt(this.db, orgId, kind, jurisdiction, at);
  }
}

/** Exchange rates the fx package stored (ECB, NBP). */
export class DbFxSource implements FxSource {
  constructor(private readonly db: Db) {}
  async getLatestRateOnOrBefore(q: FxQuery): Promise<FxFound | null> {
    try {
      const { rate, rateDate } = await getLatestRateOnOrBefore(this.db, q);
      return { rate: `${rate.rate.num.toString()}/${rate.rate.den.toString()}`, rateDate };
    } catch (e) {
      if (e instanceof Error && e.name === "NoRateError") return null;
      throw e;
    }
  }
}
