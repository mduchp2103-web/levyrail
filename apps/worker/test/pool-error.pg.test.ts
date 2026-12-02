// REAL POSTGRES: issue #237 point 1. The server ends an idle pooled connection (a restart or a
// failover does the same): the worker's pool must not take the process down or print the client
// (user, host, database), and the next query must run on a new connection.
import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { describePg } from "../../../packages/db/test/pg.js";
import { createWorkerPool } from "../src/main.js";

describePg("worker pool: an idle connection ended by the server (real Postgres)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("has an 'error' listener, prints one fixed line without the client, and serves the next query", async () => {
    const url = process.env.DATABASE_URL ?? "";
    const printed: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
    const pool = createWorkerPool(url);
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    try {
      expect(pool.listenerCount("error")).toBeGreaterThan(0);
      const first = await pool.query<{ pid: number }>("select pg_backend_pid() as pid");
      const pid = first.rows[0]?.pid ?? 0;
      await admin.query("select pg_terminate_backend($1)", [pid]);
      // The idle client learns of it from the socket; wait for the pool to drop it.
      await vi.waitFor(() => {
        expect(pool.totalCount).toBe(0);
      });
      const again = await pool.query<{ pid: number }>("select pg_backend_pid() as pid");
      expect(again.rows[0]?.pid).not.toBe(pid);
      expect(printed.length).toBeGreaterThan(0);
      for (const line of printed) {
        expect(line).toMatch(/^database pool error: \w+$/);
      }
    } finally {
      await admin.end();
      await pool.end();
    }
  });

  it("a connection ended inside a transaction rejects the query and does not end the process", async () => {
    const url = process.env.DATABASE_URL ?? "";
    const printed: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
    const pool = createWorkerPool(url);
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    try {
      const client = await pool.connect();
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
      client.release(true);
      // The pool serves the next query on a new connection.
      const again = await pool.query<{ pid: number }>("select pg_backend_pid() as pid");
      expect(again.rows[0]?.pid).not.toBe(pid);
      for (const line of printed) expect(line).toMatch(/^database pool error: \w+$/);
    } finally {
      await admin.end();
      await pool.end();
    }
  });
});
