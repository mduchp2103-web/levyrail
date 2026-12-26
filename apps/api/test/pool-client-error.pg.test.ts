// REAL POSTGRES, F13-20 (round 2, row B of the audit): a connection of an API pool that dies while a
// request holds it (a database restart or failover, pg_terminate_backend, the idle-in-transaction
// limit) emits 'error' on the checked-out client. pg-pool takes its own listener off a client that
// is checked out, so without a listener of the pool's own Node ends the whole API process, and every
// request in flight with it. The worker has had this listener since #237. Both pools of the API
// (the tenant pool and the auth pool) must keep one on every client they hand out, print only the
// error's class, reject the running query and serve the next one on a new connection.
// Two-tenant data: N/A (a connection, no row).
import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { describePg } from "../../../packages/db/test/pg.js";
import { createAuthPool, createPool, loadApiConfig } from "../src/main.js";

describePg("API pools: a checked-out connection ended by the server (real Postgres)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const url = () => process.env.DATABASE_URL ?? "";
  const config = () =>
    loadApiConfig({
      LEVYRAIL_ENV: "development",
      DATABASE_URL: url(),
      LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
    });
  const makers: [string, (printed: string[]) => pg.Pool][] = [
    ["the tenant pool", (printed) => createPool(config(), (l) => printed.push(l))],
    [
      "the auth pool",
      (printed) =>
        createAuthPool(
          config(),
          {
            authDatabaseUrl: url(),
            appOrigin: "https://app.example.com",
            email: { provider: "fake" },
            humanCheck: { kind: "fake" },
          },
          (l) => printed.push(l),
        ),
    ],
  ];

  it.each(makers)(
    "%s: the checked-out client has an 'error' listener, the query rejects and the next one runs",
    async (_name, make) => {
      const printed: string[] = [];
      const pool = make(printed);
      const admin = new pg.Client({ connectionString: url() });
      await admin.connect();
      const client = await pool.connect();
      try {
        expect(client.listenerCount("error")).toBeGreaterThan(0);
        await client.query("begin");
        const pid = (await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]
          ?.pid;
        const running = client.query("select pg_sleep(30)");
        const outcome = running.then(
          () => "resolved",
          () => "rejected",
        );
        await admin.query("select pg_terminate_backend($1)", [pid]);
        expect(await outcome).toBe("rejected");
        const again = await pool.query<{ pid: number }>("select pg_backend_pid() as pid");
        expect(again.rows[0]?.pid).not.toBe(pid);
        expect(printed.length).toBeGreaterThan(0);
        for (const line of printed) expect(line).toMatch(/^(auth )?database pool error: \w+$/);
      } finally {
        client.release(true);
        await admin.end();
        await pool.end();
      }
    },
  );
});
