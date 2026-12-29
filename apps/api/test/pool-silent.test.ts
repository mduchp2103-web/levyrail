// F13-21: a database that answers the login and then never again. Both pools of the API end the call on their
// own side, after the limits the database itself would have used, and give the place back.
import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import type pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { createAuthPool, createPool, loadApiConfig, silentMs } from "../src/main.js";

/** One message of the server, as PostgreSQL writes it. */
const msg = (type: string, body: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const ready = msg("Z", Buffer.from("I"));
const set = msg("C", Buffer.from("SET\0"));

let server: Server | undefined;
let pool: pg.Pool | undefined;
const sockets: Socket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  await pool?.end();
  pool = undefined;
  await new Promise((r) => server?.close(r));
});

/** Accepts the login and the pin of the session settings; every later query is never answered. */
async function silentDatabase(): Promise<string> {
  const s = createServer((socket) => {
    sockets.push(socket);
    let started = false;
    socket.on("error", () => undefined);
    socket.on("data", (b) => {
      if (!started) {
        started = true;
        socket.write(Buffer.concat([msg("R", Buffer.alloc(4)), ready]));
      } else if (b.includes("DateStyle")) socket.write(Buffer.concat([set, set, ready]));
    });
  });
  server = s;
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `postgres://u:p@127.0.0.1:${String((s.address() as AddressInfo).port)}/d?sslmode=disable`;
}

describe("the API's pools and a database that goes silent", () => {
  it.each(["tenant", "auth"])(
    "%s: the call ends and the place is free",
    async (which) => {
      const config = {
        ...loadApiConfig({
          LEVYRAIL_ENV: "development",
          DATABASE_URL: await silentDatabase(),
          LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 7).toString("base64"),
        }),
        requestTimeoutMs: 100,
        killSwitchWaitMs: 500,
      };
      const p =
        which === "tenant"
          ? createPool(config, () => undefined)
          : createAuthPool(config, { authDatabaseUrl: null } as never, () => undefined);
      pool = p;
      // the connections that wait beside a lost one leave the pool before a call would take the next of them
      expect(p.options.idleTimeoutMillis).toBeGreaterThan(0);
      expect(p.options.idleTimeoutMillis).toBeLessThan(12_000);
      const from = performance.now();
      await expect(p.query("select 1")).rejects.toThrow();
      expect(performance.now() - from).toBeGreaterThan(silentMs(config) - 200);
      expect(p.totalCount).toBe(0);
    },
    10_000,
  );

  it("the limit is over the statement, the idle and the kill switch's limit, at every setting", () => {
    for (const [requestTimeoutMs, killSwitchWaitMs] of [
      [1_000, 500],
      [10_000, 20_000],
      [30_000, 60_000],
      [60_000, 500],
    ] as const) {
      const ms = silentMs({ requestTimeoutMs, killSwitchWaitMs } as never);
      expect(ms).toBeGreaterThan(killSwitchWaitMs);
      expect(ms).toBeGreaterThan(requestTimeoutMs);
      expect(ms).toBeGreaterThan(Math.min(2 * requestTimeoutMs, 15_000));
    }
  });
});
