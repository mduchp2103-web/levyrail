// ADR-005 §13 / §11 (C14's gap, 27/12): `GET /internal/e2e/client-address` reports the address
// the per-IP limits count, so it must take the source the app was configured with
// (LEVYRAIL_CLIENT_ADDRESS_SOURCE), not always the chain. Through `createApp`: with the forwarder
// source two visitors behind one proxy get two tags, with the chain one. No database, no tenant
// data (two tenants: N/A; two visitors stand for two clients).
import type { Db } from "@levyrail/db";
import type { Context } from "hono";
import { describe, expect, it } from "vitest";
import { OutboxEmailSender } from "../../src/auth/email-sender.js";
import {
  CHAIN_SOURCE,
  FORWARDER_HEADER,
  FORWARDED_ADDRESS_HEADER,
  type ClientAddressSource,
  forwarderSource,
} from "../../src/auth/client-address.js";
import { createApp } from "../../src/index.js";

const SECRET = "e2e-canary-".padEnd(40, "e");
const FORWARD = "forward-canary-".padEnd(40, "f");
const KEY = "k".repeat(40);
const PATH = "/internal/e2e/client-address";
const socketOf = (c: Context) => c.req.header("X-Test-Socket");

const appWith = (source: ClientAddressSource | undefined) =>
  createApp({
    db: {} as unknown as Db,
    apiKey: { pepper: "p".repeat(40) },
    e2eOutbox: { outbox: new OutboxEmailSender(), secret: SECRET },
    rateLimit: {
      ipHashKey: KEY,
      trustedProxyHops: 1,
      socketAddress: socketOf,
      ...(source === undefined ? {} : { clientAddress: source }),
    },
  });
const tagOf = async (app: ReturnType<typeof appWith>, visitor: string | null) => {
  const res = await app.request(PATH, {
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "X-Test-Socket": "10.0.0.1",
      "X-Forwarded-For": "10.0.0.9",
      ...(visitor === null
        ? {}
        : { [FORWARDER_HEADER]: FORWARD, [FORWARDED_ADDRESS_HEADER]: visitor }),
    },
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { counted_tag: string | null }).counted_tag;
};

describe("GET /internal/e2e/client-address takes the configured source (ADR-005 §13)", () => {
  it("chain (default and explicit): two visitors behind one proxy are one tag", async () => {
    for (const source of [undefined, CHAIN_SOURCE]) {
      const app = appWith(source);
      const a = await tagOf(app, "198.51.100.1");
      const b = await tagOf(app, "198.51.100.2");
      expect(a).not.toBeNull();
      expect(a).toBe(b);
    }
  });

  it("forwarder: the same two visitors are two tags, the same visitor one", async () => {
    const app = appWith(forwarderSource(FORWARD));
    const a = await tagOf(app, "198.51.100.1");
    const b = await tagOf(app, "198.51.100.2");
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a).not.toBe(b);
    expect(await tagOf(app, "198.51.100.1")).toBe(a);
    // Without the forwarded address the forwarder source answers like the chain does for the proxy.
    const chain = await tagOf(appWith(CHAIN_SOURCE), null);
    expect(a).not.toBe(chain);
  });
});
