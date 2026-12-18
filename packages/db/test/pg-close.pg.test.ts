// #1348: `close()` of a test database must not end a connection that is still closing. A pool's
// `end()` resolves once its clients have sent Terminate, before their server backends have gone; a
// forced drop in that window sends FATAL 57P01 to an idle, ending client, which pg then emits as an
// `error` event that nobody listens to. Here a proxy holds the client's Terminate for 500 ms, so
// the window is wide and the test is deterministic.
import net from "node:net";
import pg from "pg";
import { expect, it } from "vitest";
import { describePg, freshPostgres } from "./pg.js";

/** A TCP proxy to `target`; while `hold` is set, bytes from the client wait `holdMs` before going on. */
async function slowProxy(target: URL, holdMs: number) {
  const state = { hold: false };
  const sockets = new Set<net.Socket>();
  // half-open, as a real server: the client side stays open until the backend has gone
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    sockets.add(client).add(upstream);
    let queue = Promise.resolve();
    client.on("data", (d) => {
      const wait = state.hold ? holdMs : 0;
      queue = queue
        .then(() => new Promise((r) => setTimeout(r, wait)))
        .then(() => {
          upstream.write(d);
        });
    });
    client.on("end", () => void queue.then(() => upstream.end()));
    upstream.pipe(client);
    client.on("error", () => undefined);
    upstream.on("error", () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    state,
    port,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

describePg("freshPostgres().close() (#1348)", () => {
  it("drops the database only after a connection that is ending has gone", async () => {
    const pgx = await freshPostgres();
    const direct = new URL(String(pgx.adminPool.options.connectionString));
    const proxy = await slowProxy(direct, 500);
    const via = new URL(direct);
    via.hostname = "127.0.0.1";
    via.port = String(proxy.port);
    // an idle client with no error listener, as a test file's own pool leaves after `end()`
    const ending = new pg.Client({ connectionString: via.toString() });
    await ending.connect();
    await ending.query("select 1");

    const errors: unknown[] = [];
    const seen = (e: unknown) => errors.push(e);
    process.on("uncaughtException", seen);
    try {
      proxy.state.hold = true; // the Terminate of `end()` reaches the server 500 ms late
      void ending.end();
      await pgx.close();
      await new Promise((r) => setTimeout(r, 700));
    } finally {
      process.off("uncaughtException", seen);
      await proxy.close();
    }
    expect(errors).toEqual([]);
  });
});
