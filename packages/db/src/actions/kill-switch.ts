import { desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { killSwitches } from "../schema.js";
import { withOrg } from "../tenancy.js";
import { ActionError } from "./errors.js";

/** The setter could not take its lock in time: nothing was switched, send it again (spec §5.1). */
export class KillSwitchBusy extends Error {
  override readonly name = "KillSwitchBusy";
}

/** The reason is refused by the database's last net (blank, too long, or it holds a secret). */
export class KillSwitchInvalid extends Error {
  override readonly name = "KillSwitchInvalid";
}

/** The default wait of a setter for the locks of its scope (`LEVYRAIL_KILL_SWITCH_WAIT_MS`). */
export const KILL_SWITCH_WAIT_MS = 20_000;

export interface KillSwitchRow {
  readonly scope: "org" | "api_key";
  readonly apiKeyId: string | null;
  readonly state: "on" | "off";
  readonly reason: string;
  readonly occurredAt: Date;
}

type SetterRow = {
  readonly id: string | null;
  readonly scope: string | null;
  readonly api_key_id: string | null;
  readonly state: string | null;
  readonly reason: string | null;
  readonly occurred_at: string | Date | null;
};

const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};

/** A stored row always has its time; a missing one is a fault, never 1970. */
const occurredAt = (v: string | Date | null): Date => {
  if (v === null) throw new Error("kill switch: a stored row without a time");
  return new Date(v);
};

const codeOf = (e: unknown): string | undefined => {
  for (let x: unknown = e; x instanceof Error; x = x.cause) {
    const code = (x as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
};

/**
 * Sets the kill switch of an org or of one of its keys (ADR-008 §2.5) as `userId`, a user of
 * `orgId` taken from the credential. Own transaction, READ COMMITTED, with a `lock_timeout`
 * (`waitMs`): when the locks do not come in time the setter wrote nothing and releases its gate
 * (`KillSwitchBusy`). The answer is the switch's current row: a call that changes nothing shows the
 * stored one, not the new reason (`null` for a switch that was never set and stays off). A key that is not of the org is
 * `not_found`; a user of another org is `forbidden`. Never call it inside a transaction that made
 * a guarded insert (the database refuses).
 */
export async function setKillSwitch(
  db: Db,
  orgId: string,
  input: {
    readonly userId: string;
    readonly scope: "org" | "api_key";
    readonly apiKeyId: string | null;
    readonly state: "on" | "off";
    readonly reason: string;
    readonly waitMs?: number;
  },
): Promise<KillSwitchRow | null> {
  const asked = input.waitMs ?? KILL_SWITCH_WAIT_MS;
  // A configuration value, not a reason: refused here, never reported as a bad reason.
  if (!Number.isFinite(asked)) throw new RangeError("kill switch: the wait is not a number");
  const wait = Math.min(2_147_483_647, Math.max(1, Math.floor(asked)));
  try {
    return await withOrg(db, orgId, async (tx) => {
      // lock_timeout limits each wait for a lock; the setter waits for two or three in a row
      // (gate, hold row, first-use rows), so the whole call is limited by statement_timeout too.
      await tx.execute(sql`select set_config('lock_timeout', ${String(wait)}, true)`);
      await tx.execute(sql`select set_config('statement_timeout', ${String(wait)}, true)`);
      const res = await rowsOf<SetterRow>(
        tx,
        sql`select id, scope, api_key_id, state, reason, occurred_at from set_kill_switch(${input.scope}, ${input.apiKeyId}::uuid, ${input.state}, ${input.userId}::uuid, ${input.reason})`,
      );
      const r = res[0];
      // A switch that was never set and stays off has no row to show.
      if (r === undefined || r.id === null || r.scope === null || r.state === null) return null;
      return {
        scope: r.scope as "org" | "api_key",
        apiKeyId: r.api_key_id,
        state: r.state as "on" | "off",
        reason: r.reason ?? "",
        occurredAt: occurredAt(r.occurred_at),
      };
    });
  } catch (e) {
    switch (codeOf(e)) {
      case "55P03":
      case "57014":
        throw new KillSwitchBusy("the kill switch lock was busy; nothing was switched");
      case "P0002":
      case "02000":
        throw new ActionError("not_found", "kill switch: api key not found");
      case "42501":
        throw new ActionError("forbidden", "kill switch: not a user of this organization");
      case "23514":
        throw new KillSwitchInvalid("kill switch: the reason or the scope is refused");
      default:
        throw e;
    }
  }
}

export interface KillSwitchStatusRead {
  readonly org: { readonly state: "on" | "off"; readonly since: Date | null };
  readonly apiKeys: readonly {
    readonly apiKeyId: string;
    readonly state: "on" | "off";
    readonly since: Date;
  }[];
  readonly global: { readonly state: "on" | "off" };
}

/**
 * What a tenant may know (ADR-008 §2.5): its own org's switch and its keys' switches (the latest
 * row of each, never a reason or an actor), and whether the global switch is on. Run under
 * `withOrg(orgId)`.
 */
export async function readKillSwitchStatus(tx: Db, orgId: string): Promise<KillSwitchStatusRead> {
  // The latest row of each switch of the org: one row per scope and key, not the whole history.
  const rows = await tx
    .selectDistinctOn([killSwitches.scope, killSwitches.apiKeyId], {
      scope: killSwitches.scope,
      apiKeyId: killSwitches.apiKeyId,
      state: killSwitches.state,
      at: killSwitches.occurredAt,
    })
    .from(killSwitches)
    .where(eq(killSwitches.orgId, orgId))
    .orderBy(killSwitches.scope, killSwitches.apiKeyId, desc(killSwitches.occurredAt));
  const latestOrg = rows.find((r) => r.scope === "org");
  const apiKeys = rows.flatMap((r) =>
    r.scope === "api_key" && r.apiKeyId !== null
      ? [{ apiKeyId: r.apiKeyId, state: r.state as "on" | "off", since: r.at }]
      : [],
  );
  // The global switch: `kill_switch_covers` says `global` first when it is on, whatever the org
  // has set itself; a tenant learns that and nothing else about it.
  const covering = await rowsOf<{ c: string | null }>(
    tx,
    sql`select kill_switch_covers(${orgId}::uuid, null) as c`,
  );
  return {
    org: {
      state: (latestOrg?.state ?? "off") as "on" | "off",
      since: latestOrg?.at ?? null,
    },
    apiKeys,
    global: { state: covering[0]?.c === "global" ? "on" : "off" },
  };
}
