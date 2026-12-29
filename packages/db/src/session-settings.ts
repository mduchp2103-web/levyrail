import type { Socket } from "node:net";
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
 *
 * `silentMs`: how long a connection in use may carry nothing in either direction before it is ended here
 * (`endSilentClients`). It must be longer than every limit the database itself has for a statement and
 * for an idle transaction: those answer first on a path that works.
 */
export function createPinnedPool(
  { silentMs, ...config }: pg.PoolConfig & { readonly silentMs?: number },
  pin = SESSION_SETTINGS_SQL,
): pg.Pool {
  const pool = new pg.Pool({
    ...config,
    // pg-pool awaits the promise `onConnect` returns and discards the client when it rejects;
    // the published type still says `void`.
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    onConnect: (client) => {
      // Before the pool hands it out: a path that goes silent right after the login ends here too.
      if (silentMs !== undefined) endWhenSilent(client, silentMs);
      return client.query(pin).then(() => undefined);
    },
  });
  releaseLostClients(pool);
  if (silentMs !== undefined) endSilentClients(pool, silentMs);
  return pool;
}

/**
 * Gives a client whose connection ends while it is checked out back to the pool, as broken. drizzle
 * sends `begin` before the block that releases the client: a connection that ended there stayed
 * counted for ever, and once every place was lost the pool served nobody, on a healthy database. The
 * holder's own release may still come and then does nothing. (A `begin` refused on a connection that
 * lives on, a cancel at that very statement, still keeps its place: only the end of it is seen here.)
 */
function releaseLostClients(pool: pg.Pool): void {
  const held = new WeakMap<pg.PoolClient, () => void>();
  pool.on("acquire", (client) => {
    const lost = () => {
      client.release(true);
      client.release = () => undefined;
    };
    held.set(client, lost);
    client.once("end", lost);
  });
  pool.on("release", (_err, client) => {
    const lost = held.get(client);
    if (lost !== undefined) client.removeListener("end", lost);
  });
}

/** The socket under a client; the published type leaves it out. */
const socketOf = (client: unknown): Socket =>
  (client as { connection: { stream: Socket } }).connection.stream;

/** The sockets that already have the listener. */
const armed = new WeakSet<Socket>();

function endWhenSilent(client: unknown, ms: number): void {
  const socket = socketOf(client);
  socket.setTimeout(ms);
  if (!armed.has(socket)) {
    armed.add(socket);
    socket.on("timeout", () => socket.destroy(new Error("the database connection went silent")));
  }
}

/**
 * Ends a connection in use on which nothing moved for `ms`. A path that drops packets without closing
 * leaves the query waiting for ever: the database's own limits run, but their error is lost on the same
 * path, and the place in the pool with it. The query is then rejected as on any lost connection and what it
 * did is unknown to its caller, as after a restart. A connection that waits in the pool may be silent.
 */
function endSilentClients(pool: pg.Pool, ms: number): void {
  pool.on("acquire", (client) => {
    endWhenSilent(client, ms);
  });
  pool.on("release", (_err, client) => {
    socketOf(client).setTimeout(0);
  });
}
