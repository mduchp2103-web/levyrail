import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/**
 * ADR-028 §2.5, AC-D6: switches the endpoint off, with an `auto_deactivated` event, when its latest
 * 50 final deliveries (counted from its latest `created` or `activated` event, pings and deliveries
 * closed `endpoint_inactive` left out) all ended `failed` or `unknown`. No org context: call it on
 * the worker pool itself, as the claim; the API role may not call it. Returns whether it switched the endpoint off. Run it in a
 * READ COMMITTED transaction (the default).
 */
export async function stopFailingEndpoint(db: Db, endpointId: string): Promise<boolean> {
  const r: unknown = await db.execute(
    sql`select stop_failing_webhook_endpoint(${endpointId}::uuid) as stopped`,
  );
  const rows = (r as { rows: { stopped: boolean }[] }).rows;
  return rows[0]?.stopped === true;
}
