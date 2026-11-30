import pg from "pg";

/**
 * The session settings every Levyrail connection pins (issue #374). node-postgres reads a
 * `timestamptz` correctly only from ISO text, and `TimeZone` changes the text of every `::text`
 * of a time. A database or role that sets something else (`ALTER DATABASE … SET`, another
 * provider's default) must not change what the code reads.
 */
export const SESSION_SETTINGS_SQL = "set DateStyle = 'ISO, MDY'; set TimeZone = 'UTC'";

/**
 * A pool whose every new connection runs `SESSION_SETTINGS_SQL` before it is handed out. The
 * pool waits for it (`onConnect`): when the statement fails, that connection is closed and the
 * caller's query is rejected — a connection that is not pinned is never used (independent
 * review: a swallowed failure would hand out a connection that reads times wrongly, silently).
 * Not a start-up `options` parameter: a connection pooler may refuse it, and a URL's own
 * `options` would win. `pin` is replaced only in tests.
 */
export function createPinnedPool(config: pg.PoolConfig, pin = SESSION_SETTINGS_SQL): pg.Pool {
  // pg-pool awaits the promise `onConnect` returns and discards the client when it rejects;
  // the published type still says `void`.
  const onConnect = (client: pg.ClientBase): Promise<void> =>
    client.query(pin).then(() => undefined);
  return new pg.Pool({ ...config, onConnect: onConnect as (client: pg.ClientBase) => void });
}
