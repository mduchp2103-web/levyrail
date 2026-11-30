import type pg from "pg";

/**
 * The session settings every Levyrail connection pins (issue #374). node-postgres reads a
 * `timestamptz` correctly only from ISO text, and `TimeZone` changes the text of every `::text`
 * of a time. A database or role that sets something else (`ALTER DATABASE … SET`, another
 * provider's default) must not change what the code reads.
 */
export const SESSION_SETTINGS_SQL = "set DateStyle = 'ISO, MDY'; set TimeZone = 'UTC'";

/**
 * Makes every new connection of `pool` set `SESSION_SETTINGS_SQL` before it is handed out (the
 * query is queued on the client first, so it runs before the caller's). Not a start-up
 * `options` parameter: a connection pooler may refuse it, and a URL's own `options` would win.
 * A failure surfaces at the first real query of that connection, never as an unhandled
 * rejection.
 */
export function pinSessionSettings(pool: pg.Pool): void {
  pool.on("connect", (client) => {
    client.query(SESSION_SETTINGS_SQL).catch(() => undefined);
  });
}
