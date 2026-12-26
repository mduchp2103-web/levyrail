// #844 / F13-25 (R7-2), API side: the MCP service reaches the API from its own egress, so every MCP user would
// share one per-address bucket. The MCP names the address it counted in `X-Levyrail-Client-Address` and proves it
// is the MCP with `X-Levyrail-Mcp-Secret` (LEVYRAIL_MCP_FORWARD_SECRET). The API counts the named address only
// when the secret matches; with no secret, or a wrong one, the header is ignored and the source rule applies, so
// no direct caller can choose its bucket. Two users (A, B) behind one egress stand for two tenants: the limit
// runs before any key lookup, so nothing of a tenant is read or written.
import type { Db } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ClientAddressSource,
  CHAIN_SOURCE,
  FORWARDED_ADDRESS_HEADER,
  MCP_SECRET_HEADER,
  countedClientAddress,
  forwarderSource,
  withMcpSecret,
} from "../../src/auth/client-address.js";
import { AuthConfigError, loadAuthConfig } from "../../src/auth/config.js";
import { resetAddressLogThrottle } from "../../src/auth/request-address.js";
import { createApp } from "../../src/index.js";
import { PEPPER, T0, setupActions } from "../actions-harness.js";
import { awaitSafeWindow } from "./window-guard.js";

const MCP = "mcp-canary-".padEnd(40, "m");
const WEB = "forward-canary-".padEnd(40, "f");
const headers =
  (h: Record<string, string>) =>
  (name: string): string | undefined =>
    h[name];
const count = (source: ClientAddressSource, h: Record<string, string>) =>
  countedClientAddress({
    source,
    hops: 1,
    forwardedFor: "198.51.100.1, 10.0.0.9",
    socketAddress: "10.0.0.2",
    header: headers(h),
  });

describe("countedClientAddress with an MCP secret", () => {
  const source = withMcpSecret(CHAIN_SOURCE, MCP);

  it("counts the named address when the secret matches", () => {
    const r = count(source, {
      [MCP_SECRET_HEADER]: MCP,
      [FORWARDED_ADDRESS_HEADER]: "203.0.113.9",
    });
    expect(r).toEqual({ ok: true, ip: "203.0.113.9", mismatch: false });
  });

  it("ignores both headers without the secret, and flags a wrong secret as a mismatch", () => {
    const named = { [FORWARDED_ADDRESS_HEADER]: "203.0.113.9" };
    expect(count(source, named)).toMatchObject({ ok: true, ip: "10.0.0.9", mismatch: false });
    for (const wrong of ["x".repeat(40), "", MCP.slice(0, -1), `${MCP}x`]) {
      expect(count(source, { ...named, [MCP_SECRET_HEADER]: wrong })).toEqual({
        ok: true,
        ip: "10.0.0.9",
        mismatch: true,
      });
    }
  });

  it("with the secret and no address, or one that is none, refuses (never the chain)", () => {
    for (const named of [undefined, "not-an-address", "1.2.3.4, 5.6.7.8"]) {
      const h: Record<string, string> = { [MCP_SECRET_HEADER]: MCP };
      if (named !== undefined) h[FORWARDED_ADDRESS_HEADER] = named;
      expect(count(source, h)).toEqual({ ok: false, reason: "forwarded_address_invalid" });
    }
  });

  it("works with each source, and the web forwarder's secret is not the MCP's", () => {
    const named = { [FORWARDED_ADDRESS_HEADER]: "203.0.113.9" };
    for (const base of [
      CHAIN_SOURCE,
      forwarderSource(WEB),
      { kind: "header", header: "true-client-ip" } as const,
    ]) {
      const s = withMcpSecret(base, MCP);
      expect(count(s, { ...named, [MCP_SECRET_HEADER]: MCP })).toMatchObject({ ip: "203.0.113.9" });
      // The web's forwarder header with the MCP's secret name does not open the MCP path, and vice versa.
      expect(
        count(s, { ...named, "x-levyrail-forwarder": MCP, [MCP_SECRET_HEADER]: WEB }),
      ).toMatchObject({ ok: true, mismatch: true });
    }
  });
});

describe("the MCP's address wins over the source's header, and a wrong secret does not", () => {
  const edge = { kind: "header", header: "true-client-ip" } as const;
  const named = { [FORWARDED_ADDRESS_HEADER]: "203.0.113.9", "true-client-ip": "10.0.0.9" };

  it("a valid MCP secret beats a real true-client-ip and the web forwarder", () => {
    for (const base of [edge, forwarderSource(WEB)]) {
      const h = { ...named, [MCP_SECRET_HEADER]: MCP, "x-levyrail-forwarder": WEB };
      expect(count(withMcpSecret(base, MCP), h)).toEqual({
        ok: true,
        ip: "203.0.113.9",
        mismatch: false,
      });
    }
  });

  it("a wrong MCP secret leaves the source's own address, flagged", () => {
    const h = { ...named, [MCP_SECRET_HEADER]: "x".repeat(40) };
    expect(count(withMcpSecret(edge, MCP), h)).toEqual({
      ok: true,
      ip: "10.0.0.9",
      mismatch: true,
    });
  });
});

describe("LEVYRAIL_MCP_FORWARD_SECRET at start-up", () => {
  const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
  const deployed = {
    LEVYRAIL_ENV: "production",
    DATABASE_URL: URL_,
    LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
    LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
    LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
    LEVYRAIL_SIGNUPS_ENABLED: "false",
  };
  const load = (extra: Record<string, string>) =>
    loadAuthConfig({ ...deployed, ...extra }, "production", URL_);

  it("unset: nothing changes; set and good: the source carries the digest", () => {
    expect(load({}).clientAddress).toEqual(CHAIN_SOURCE);
    const c = load({ LEVYRAIL_MCP_FORWARD_SECRET: MCP }).clientAddress;
    expect(c.kind).toBe("chain");
    expect(c.mcpSecretDigest).toBeInstanceOf(Buffer);
    const f = load({
      LEVYRAIL_MCP_FORWARD_SECRET: MCP,
      LEVYRAIL_CLIENT_ADDRESS_SOURCE: "forwarder",
      LEVYRAIL_WEB_FORWARD_SECRET: WEB,
    }).clientAddress;
    expect(f.kind).toBe("forwarder");
    expect(f.mcpSecretDigest).toBeInstanceOf(Buffer);
  });

  it("stops the start-up on a short, non-ASCII or reused secret, and never repeats a value", () => {
    const bad: Record<string, string>[] = [
      { LEVYRAIL_MCP_FORWARD_SECRET: "short" },
      { LEVYRAIL_MCP_FORWARD_SECRET: `${MCP} with space` },
      { LEVYRAIL_MCP_FORWARD_SECRET: `${MCP}é` },
      { LEVYRAIL_MCP_FORWARD_SECRET: deployed.LEVYRAIL_SESSION_SECRET },
      { LEVYRAIL_MCP_FORWARD_SECRET: deployed.LEVYRAIL_IP_HASH_KEY },
      { LEVYRAIL_MCP_FORWARD_SECRET: WEB, LEVYRAIL_WEB_FORWARD_SECRET: WEB },
      { LEVYRAIL_MCP_FORWARD_SECRET: MCP, LEVYRAIL_TURNSTILE_SECRET: MCP },
    ];
    for (const extra of bad) {
      let message = "";
      try {
        load(extra);
      } catch (e) {
        expect(e).toBeInstanceOf(AuthConfigError);
        message = (e as Error).message;
      }
      expect([JSON.stringify(Object.keys(extra)), message]).not.toEqual([expect.anything(), ""]);
      expect(message).toMatch(/LEVYRAIL_(MCP|WEB)_FORWARD_SECRET/);
      expect(message).not.toMatch(/canary|short/);
    }
  });

  it("the web forward secret must differ from the MCP secret too, whichever is read", () => {
    expect(() =>
      load({
        LEVYRAIL_CLIENT_ADDRESS_SOURCE: "forwarder",
        LEVYRAIL_WEB_FORWARD_SECRET: MCP,
        LEVYRAIL_MCP_FORWARD_SECRET: MCP,
      }),
    ).toThrow(AuthConfigError);
  });
});

let t: Awaited<ReturnType<typeof setupActions>>;
let logged: string[];
beforeEach(async () => {
  t = await setupActions();
  logged = [];
  resetAddressLogThrottle();
  await awaitSafeWindow();
});
afterEach(async () => {
  await t.client.close();
});

const appWith = (db: Db, clientAddress: ClientAddressSource) =>
  createApp({
    db,
    apiKey: { pepper: PEPPER },
    now: () => T0,
    logger: { error: () => undefined },
    rateLimit: {
      ipHashKey: "k".repeat(32),
      ipPerMinute: 2,
      trustedProxyHops: 1,
      clientAddress,
      logger: { error: (m: string) => logged.push(m) },
    },
  });
// The MCP's egress: one address in the chain for every MCP user.
const viaMcp = (a: ReturnType<typeof appWith>, extra: Record<string, string> = {}) =>
  a.request("/v1/nothing", { headers: { "X-Forwarded-For": "10.0.0.9", ...extra } });
const status = async (r: Response | Promise<Response>) => (await r).status;
const asUser = (address: string, secret = MCP) => ({
  [MCP_SECRET_HEADER]: secret,
  [FORWARDED_ADDRESS_HEADER]: address,
});

describe("per-address limit through the MCP's egress", () => {
  it("user A at the limit is refused; user B behind the same egress is still served", async () => {
    const a = appWith(t.db, withMcpSecret(CHAIN_SOURCE, MCP));
    const A = asUser("198.51.100.7");
    const B = asUser("203.0.113.9");
    expect([await status(viaMcp(a, A)), await status(viaMcp(a, A))]).toEqual([404, 404]);
    expect(await status(viaMcp(a, A))).toBe(429);
    expect(await status(viaMcp(a, B))).toBe(404);
  });

  it("without the secret (or with a wrong one) the named address buys no new bucket", async () => {
    const a = appWith(t.db, withMcpSecret(CHAIN_SOURCE, MCP));
    const forged = [
      { [FORWARDED_ADDRESS_HEADER]: "192.0.2.77" },
      asUser("192.0.2.78", "x".repeat(40)),
    ];
    const results: number[] = [];
    for (const h of [...forged, ...forged]) results.push(await status(viaMcp(a, h)));
    expect(results).toEqual([404, 404, 429, 429]); // all counted at the egress address
    expect(logged.filter((m) => m.startsWith("client address:"))).toHaveLength(1);
    expect(logged.join("\n")).not.toMatch(/192\.0\.2|x{10}|canary/);
  });

  it("the secret with an address that is none is 503", async () => {
    const a = appWith(t.db, withMcpSecret(CHAIN_SOURCE, MCP));
    expect(await status(viaMcp(a, asUser("not-an-address")))).toBe(503);
  });

  it("with no MCP secret configured, the headers are not read at all", async () => {
    const a = appWith(t.db, CHAIN_SOURCE);
    const A = asUser("198.51.100.7");
    const B = asUser("203.0.113.9");
    expect([await status(viaMcp(a, A)), await status(viaMcp(a, B))]).toEqual([404, 404]);
    expect(await status(viaMcp(a, A))).toBe(429); // one bucket, as today
  });
});
