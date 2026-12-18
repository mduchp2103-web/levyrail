// ADR-023 §5.4, C4's conditions for PR 5b (7785509986): `GET /.well-known/levyrail-anchor-addresses.json`
// serves the checked value of `LEVYRAIL_ANCHOR_ADDRESSES`, and only that. No database: the route reads
// none. Proved: a list with a closed entry and an open one is served whole, sorted, with the five-minute
// public cache and the issuer; the answer holds only the contract's members (no secret, no key); nothing
// configured and a refused list are each a 503 that is `no-store` and names no value; production refuses a
// test network and every other environment refuses a mainnet; an unknown environment names none;
// overlapping windows, a second open entry, the wrong address family, `until <= from`, an unknown chain
// and an unknown key are each refused whole (never trimmed); the list is served the same to two tenants'
// credentials (no tenant scope: it is global and public); a closed role gate answers before the limiter
// touches the database, and with the gate open the per-IP limiter is on the path; only GET is served; `main()` wires the variable
// and logs a refusal's reason only, never a value.
import { AnchorAddressesResponse } from "@levyrail/contracts/api";
import type { Db } from "@levyrail/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAnchorAddresses } from "../src/anchor-addresses.js";
import { createApp } from "../src/index.js";

const seen: Record<string, unknown>[] = [];
vi.mock("../src/app.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/app.js")>();
  return {
    ...real,
    createApp: (deps: Record<string, unknown>) => {
      seen.push(deps);
      return real.createApp(deps as unknown as Parameters<typeof real.createApp>[0]);
    },
  };
});
const { main } = await import("../src/main.js");

const ISSUER = "https://api.example";
const PATH = "/.well-known/levyrail-anchor-addresses.json";
const BASE = "eip155:8453";
const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const BASE_TEST = "eip155:84532";
const SOL_TEST = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const EVM_A = `0x${"a".repeat(40)}`;
const EVM_B = `0x${"b".repeat(40)}`;
const SOL_A = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const T1 = "2026-12-01T00:00:00.000Z";
const T2 = "2027-03-01T00:00:00.000Z";
const T3 = "2027-06-01T00:00:00.000Z";
const e = (chain: string, address: string, from: string, until: string | null) => ({
  chain,
  address,
  from,
  until,
});
const list = (...x: ReturnType<typeof e>[]) => JSON.stringify(x);

describe("parseAnchorAddresses (ADR-023 §5.4)", () => {
  it("serves a closed entry and an open one together, sorted by chain then from, whatever the order given", () => {
    const raw = list(e(SOL, SOL_A, T1, null), e(BASE, EVM_B, T2, null), e(BASE, EVM_A, T1, T2));
    const r = parseAnchorAddresses(raw, ISSUER, "production");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.body.issuer).toBe(ISSUER);
    // never trimmed: the retired address is still there (C4 condition 1)
    expect(r.body.addresses.map((x) => [x.chain, x.address, x.until])).toEqual([
      [BASE, EVM_A, T2],
      [BASE, EVM_B, null],
      [SOL, SOL_A, null],
    ]);
    expect(AnchorAddressesResponse.safeParse(r.body).success).toBe(true);
  });

  it("production refuses a test network; staging and development refuse a mainnet", () => {
    for (const env of ["staging", "development"] as const) {
      expect(parseAnchorAddresses(list(e(BASE_TEST, EVM_A, T1, null)), ISSUER, env).ok).toBe(true);
      expect(parseAnchorAddresses(list(e(SOL_TEST, SOL_A, T1, null)), ISSUER, env).ok).toBe(true);
      expect(parseAnchorAddresses(list(e(BASE, EVM_A, T1, null)), ISSUER, env)).toEqual({
        ok: false,
        reason: "network_not_allowed",
      });
      expect(parseAnchorAddresses(list(e(SOL, SOL_A, T1, null)), ISSUER, env)).toEqual({
        ok: false,
        reason: "network_not_allowed",
      });
    }
    expect(parseAnchorAddresses(list(e(BASE_TEST, EVM_A, T1, null)), ISSUER, "production")).toEqual(
      { ok: false, reason: "network_not_allowed" },
    );
    // one test entry among mainnet ones refuses the whole list
    expect(
      parseAnchorAddresses(
        list(e(BASE, EVM_A, T1, null), e(SOL_TEST, SOL_A, T1, null)),
        ISSUER,
        "production",
      ).ok,
    ).toBe(false);
  });

  it("an unset, empty or unknown environment names no network", () => {
    for (const env of [undefined, "", "prod", "Production", "test"])
      expect(parseAnchorAddresses(list(e(BASE, EVM_A, T1, null)), ISSUER, env)).toEqual({
        ok: false,
        reason: "environment_unknown",
      });
  });

  it("refuses, whole, what the contract refuses (never trims a list to what looks right)", () => {
    const cases: [string, string][] = [
      ["overlapping windows", list(e(BASE, EVM_A, T1, T3), e(BASE, EVM_B, T2, null))],
      ["two open entries", list(e(BASE, EVM_A, T1, null), e(BASE, EVM_B, T2, null))],
      ["same from twice", list(e(BASE, EVM_A, T1, T2), e(BASE, EVM_B, T1, null))],
      ["until not after from", list(e(BASE, EVM_A, T2, T1))],
      ["a Solana address on Base", list(e(BASE, SOL_A, T1, null))],
      ["an EVM address on Solana", list(e(SOL, EVM_A, T1, null))],
      ["a mixed-case EVM address", list(e(BASE, `0x${"A".repeat(40)}`, T1, null))],
      ["a chain off the list", list(e("eip155:1", EVM_A, T1, null))],
    ];
    for (const [name, raw] of cases)
      expect(parseAnchorAddresses(raw, ISSUER, "production").ok, name).toBe(false);
    const extra = JSON.stringify([{ ...e(BASE, EVM_A, T1, null), note: "x" }]);
    expect(parseAnchorAddresses(extra, ISSUER, "production")).toEqual({
      ok: false,
      reason: "entry_invalid",
    });
  });

  it("refuses a value that is not a JSON array, or is too long, with a fixed word and no value", () => {
    expect(parseAnchorAddresses("{", ISSUER, "production")).toEqual({
      ok: false,
      reason: "not_json",
    });
    expect(parseAnchorAddresses("{}", ISSUER, "production")).toEqual({
      ok: false,
      reason: "not_an_array",
    });
    expect(parseAnchorAddresses(" ".repeat(40_000), ISSUER, "production")).toEqual({
      ok: false,
      reason: "too_long",
    });
    expect(parseAnchorAddresses("[null]", ISSUER, "production")).toEqual({
      ok: false,
      reason: "entry_invalid",
    });
  });

  it("an empty list is a valid answer (nothing anchored yet) and is served as an empty list", () => {
    expect(parseAnchorAddresses("[]", ISSUER, "production")).toEqual({
      ok: true,
      body: { issuer: ISSUER, addresses: [] },
    });
  });
});

describe("GET /.well-known/levyrail-anchor-addresses.json through createApp", () => {
  const base = { db: null as unknown as Db, apiKey: { pepper: "p".repeat(40) } };
  const ok = parseAnchorAddresses(
    list(e(BASE, EVM_A, T1, T2), e(BASE, EVM_B, T2, null)),
    ISSUER,
    "production",
  );
  const get = (a: ReturnType<typeof createApp>, init?: RequestInit) => a.request(PATH, init);

  it("serves the list: 200, public five-minute cache, only the contract's members", async () => {
    const res = await get(createApp({ ...base, anchorAddresses: ok }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const body = (await res.json()) as unknown;
    expect(AnchorAddressesResponse.safeParse(body).success).toBe(true);
    expect(Object.keys(body as object).sort()).toEqual(["addresses", "issuer"]);
    expect(JSON.stringify(body)).toContain(EVM_A);
    expect(JSON.stringify(body)).toContain(EVM_B);
  });

  it("is the same for two tenants' credentials and for none (global and public)", async () => {
    const app = createApp({ ...base, anchorAddresses: ok });
    const plain = await (await get(app)).text();
    for (const key of ["lr_live_tenant_a", "lr_live_tenant_b"]) {
      const res = await get(app, { headers: { Authorization: `Bearer ${key}` } });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(plain);
    }
    const cookie = await get(app, { headers: { Cookie: "lr_session=whatever" } });
    expect(await cookie.text()).toBe(plain);
  });

  it("nothing configured, or a refused list: 503, no-store, Retry-After, and no value in the body", async () => {
    const refused = parseAnchorAddresses(
      list(e(BASE, EVM_A, T1, null), e(BASE, EVM_B, T2, null)),
      ISSUER,
      "production",
    );
    for (const deps of [{}, { anchorAddresses: refused }]) {
      const res = await get(createApp({ ...base, ...deps }));
      expect(res.status).toBe(503);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("retry-after")).toBe("300");
      const text = await res.text();
      expect(text).not.toContain(EVM_A);
      expect(text).not.toContain(EVM_B);
    }
  });

  it("a closed role gate answers first (503, Retry-After 5) and the database is never touched", async () => {
    let touched = 0;
    const db = new Proxy(
      {},
      {
        get: () => {
          touched += 1;
          throw new Error("the database must not be used");
        },
      },
    ) as unknown as Db;
    const app = createApp({
      db,
      apiKey: { pepper: "p".repeat(40) },
      roleGate: () => false,
      rateLimit: {
        ipHashKey: "k".repeat(32),
        trustedProxyHops: 0,
        socketAddress: () => "203.0.113.9",
      },
      anchorAddresses: ok,
    });
    const res = await get(app);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(touched).toBe(0);
  });

  it("with the gate open the per-IP public limiter is on the path: a database that cannot count makes it a 503 (without the limiter it is a 200)", async () => {
    const broken = { execute: () => Promise.reject(new Error("down")) } as unknown as Db;
    const deps = {
      db: broken,
      apiKey: { pepper: "p".repeat(40) },
      roleGate: () => true,
      anchorAddresses: ok,
    };
    expect((await get(createApp(deps))).status).toBe(200);
    const limited = createApp({
      ...deps,
      rateLimit: {
        ipHashKey: "k".repeat(32),
        trustedProxyHops: 0,
        socketAddress: () => "203.0.113.9",
      },
    });
    const res = await get(limited);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
  });

  it("only GET is served", async () => {
    const app = createApp({ ...base, anchorAddresses: ok });
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await get(app, { method });
      expect([404, 405]).toContain(res.status);
    }
  });
});

describe("main() wires LEVYRAIL_ANCHOR_ADDRESSES (ADR-023 §5.4)", () => {
  const env = {
    LEVYRAIL_ENV: "staging",
    DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
    LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
    LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
    LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
    LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
    LEVYRAIL_SIGNUPS_ENABLED: "false",
    LEVYRAIL_RECEIPT_ISSUER: ISSUER,
    PORT: "0",
  };
  afterEach(() => {
    seen.length = 0;
    vi.restoreAllMocks();
  });
  const started = async (extra: Record<string, string>, drop: string[] = []) => {
    seen.length = 0; // the app tests above also pass through the wrapper
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const full = Object.fromEntries(
      Object.entries({ ...env, ...extra }).filter(([k]) => !drop.includes(k)),
    );
    const api = await main(full);
    await api.close();
    expect(seen).toHaveLength(1);
    const lines = log.mock.calls
      .map((c) => c.join(" "))
      .filter((l) => l.includes("ANCHOR_ADDRESSES"));
    return { deps: (seen[0] ?? {}) as { anchorAddresses?: { ok: boolean } }, lines };
  };

  it("unset: nothing is passed and nothing is logged", async () => {
    const { deps, lines } = await started({});
    expect(deps.anchorAddresses).toBeUndefined();
    expect(lines).toEqual([]);
  });

  it("a test-network list on staging is passed as ok", async () => {
    const { deps, lines } = await started({
      LEVYRAIL_ANCHOR_ADDRESSES: list(e(BASE_TEST, EVM_A, T1, null)),
    });
    expect(deps.anchorAddresses?.ok).toBe(true);
    expect(lines).toEqual([]);
  });

  it("a mainnet list in production is passed as ok (the same list is refused on staging, below)", async () => {
    const { deps, lines } = await started({
      LEVYRAIL_ENV: "production",
      LEVYRAIL_SIGNUPS_ENABLED: "false",
      LEVYRAIL_ANCHOR_ADDRESSES: list(e(BASE, EVM_A, T1, null)),
    });
    expect(deps.anchorAddresses?.ok).toBe(true);
    expect(lines).toEqual([]);
  });

  it("a mainnet list on staging starts the API with the route refused; the log line holds the reason only", async () => {
    const { deps, lines } = await started({
      LEVYRAIL_ANCHOR_ADDRESSES: list(e(BASE, EVM_A, T1, null)),
    });
    expect(deps.anchorAddresses?.ok).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("network_not_allowed");
    expect(lines[0]).not.toContain(EVM_A);
  });

  it("without a receipt issuer a set list is refused (no issuer to name), still no value logged", async () => {
    const { deps, lines } = await started(
      { LEVYRAIL_ANCHOR_ADDRESSES: list(e(BASE_TEST, EVM_A, T1, null)) },
      ["LEVYRAIL_RECEIPT_ISSUER"],
    );
    expect(deps.anchorAddresses?.ok).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no_issuer");
    expect(lines[0]).not.toContain(EVM_A);
  });
});
