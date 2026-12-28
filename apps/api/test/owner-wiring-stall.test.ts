// ADR-005 §18 point 7: a database that goes silent after the login must not keep the owner's page off.
// A local socket answers the start-up as PostgreSQL does (login ok, ready for query, the two settings of
// the pinned pool) and is silent at the totals query of its first connection; the real pool of
// `ownerFromEnv` must give up on its own side (`query_timeout`, a little over the 3 s statement limit),
// drop that connection, and serve the next call on a new one. Without `query_timeout` the first call
// never ends and every later call joins it.
import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ownerFromEnv } from "../src/owner/wiring.js";

const ID = "0f7a1c2e-6a52-4d3b-9a77-2f1d7e5c9b10";
const SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

const msg = (type: string, body: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const cstr = (s: string): Buffer => Buffer.from(`${s}\0`, "utf8");
const ready = msg("Z", Buffer.from("I"));
const authOk = msg("R", Buffer.from([0, 0, 0, 0]));
const totalsRows = (): Buffer => {
  const t = Buffer.alloc(2 + 6 + 1 + 4 + 2 + 4 + 2 + 4 + 2);
  let o = 0;
  t.writeInt16BE(1, o);
  o += 2;
  o += t.write("totals\0", o, "latin1");
  t.writeInt32BE(0, o);
  o += 4;
  t.writeInt16BE(0, o);
  o += 2;
  t.writeInt32BE(25, o);
  o += 4;
  t.writeInt16BE(-1, o);
  o += 2;
  t.writeInt32BE(-1, o);
  o += 4;
  t.writeInt16BE(0, o);
  const text = Buffer.from('{"ok":true}');
  const d = Buffer.alloc(2 + 4);
  d.writeInt16BE(1, 0);
  d.writeInt32BE(text.length, 2);
  return Buffer.concat([
    msg("T", t),
    msg("D", Buffer.concat([d, text])),
    msg("C", cstr("SELECT 1")),
    ready,
  ]);
};

let server: Server | undefined;
afterEach(async () => {
  const s = server;
  server = undefined;
  if (s !== undefined)
    await new Promise<void>((resolve) =>
      s.close(() => {
        resolve();
      }),
    );
});

describe("the owner's totals pool against a database that goes silent", () => {
  it("the first read ends on the client's side in under 5 s; the next one is served on a new connection", async () => {
    const sockets: Socket[] = [];
    let connections = 0;
    server = createServer((socket) => {
      sockets.push(socket);
      const index = (connections += 1);
      let buf = Buffer.alloc(0);
      let started = false;
      socket.on("error", () => undefined);
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        for (;;) {
          if (!started) {
            if (buf.length < 4) return;
            const n = buf.readInt32BE(0);
            if (buf.length < n) return;
            buf = buf.subarray(n);
            started = true;
            socket.write(Buffer.concat([authOk, ready]));
            continue;
          }
          if (buf.length < 5) return;
          const n = buf.readInt32BE(1);
          if (buf.length < n + 1) return;
          const type = String.fromCharCode(buf[0] ?? 0);
          const sql = buf.subarray(5, n + 1).toString("utf8");
          buf = buf.subarray(n + 1);
          if (type !== "Q") continue;
          if (sql.includes("owner_totals")) {
            if (index === 1) continue; // silent: no answer, no close
            socket.write(totalsRows());
          } else {
            socket.write(Buffer.concat([msg("C", cstr("SET")), ready]));
          }
        }
      });
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const lines: string[] = [];
    const owner = ownerFromEnv(
      {
        LEVYRAIL_OWNER_USER_ID: ID,
        LEVYRAIL_OWNER_TOTP_SECRET: SECRET,
        LEVYRAIL_OWNER_DATABASE_URL: `postgres://owner_read:pw@127.0.0.1:${String(port)}/levyrail`,
      },
      (l) => lines.push(l),
    );
    expect(owner).toBeDefined();
    const started = Date.now();
    await expect(owner?.readTotals()).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000); // QUERY_TIMEOUT_MS, not the connection's own end
    expect(await owner?.readTotals()).toBe('{"ok":true}');
    expect(connections).toBeGreaterThanOrEqual(2); // the stuck connection was dropped, not reused
    for (const s of sockets) s.destroy();
  }, 15_000);
});
