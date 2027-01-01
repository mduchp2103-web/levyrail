// REAL POSTGRES, ADR-012 §6: `vat` in a proposal while VAT information is off (the default) and on.
// Two tenants, each with its own sites, agent and key. Nothing calls VIES.
import { createApiKey } from "@levyrail/db";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { main } from "../src/main.js";
import { vatInfoEnabled } from "../src/vat-info-config.js";
import { PEPPER, call } from "./actions-harness.js";

const VAT = {
  supply_kind: "electronic_service",
  supplier_country: "PL",
  customer_country: "DE",
  customer_territory: "mainland",
  single_establishment: true,
  customer_kind: "business",
  customer_vat_id: "DE123456789",
  net_amount: "100000000",
  currency: "EUR",
};
const START_PEPPER = Buffer.alloc(32, 0x5a).toString("base64");
const START = {
  LEVYRAIL_API_KEY_PEPPER: START_PEPPER,
  LEVYRAIL_SESSION_SECRET: "s".repeat(40),
  LEVYRAIL_IP_HASH_KEY: "i".repeat(40),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  LEVYRAIL_ENV: "development",
  LEVYRAIL_APP_ORIGIN: "http://localhost:5173",
  PORT: "0",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
};
const body = (more: object = {}) => ({
  type: "custom.sale",
  payload: { order: "1" },
  estimate: { amount_micros: "10", currency: "USD" },
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  ...more,
});

it("the switch is off unless it says on; any other word stops the start-up", () => {
  expect(vatInfoEnabled({})).toBe(false);
  expect(vatInfoEnabled({ LEVYRAIL_VAT_INFO: "off" })).toBe(false);
  expect(vatInfoEnabled({ LEVYRAIL_VAT_INFO: "on" })).toBe(true);
  for (const v of ["", "true", "ON", " on"])
    expect(() => vatInfoEnabled({ LEVYRAIL_VAT_INFO: v })).toThrow(/LEVYRAIL_VAT_INFO/);
});

describePg("vat in a proposal (ADR-012 §6, real Postgres)", () => {
  let pgx: FreshPostgres;
  const tenants: { t: DelegatedTenant; key: string }[] = [];
  const app = (vatInfo?: boolean) =>
    createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: "s".repeat(40) },
      logger: { error: () => undefined },
      ...(vatInfo === undefined ? {} : { vatInfo }),
    });
  const admin = <T>(q: SQL) => queryRows<T>(pgx.admin, q);
  const actionsOf = async (org: string) =>
    (await admin<{ n: number }>(sql`select count(*)::int as n from actions where org_id = ${org}::uuid`))[0]?.n; // prettier-ignore
  const snapshotVat = async (action: string) =>
    (await admin<{ vat: unknown }>(sql`select content -> 'vat' as vat from action_snapshots where action_id = ${action}::uuid`))[0]?.vat; // prettier-ignore

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const name of ["VsA", "VsB"]) {
      const t = await delegatedTenant(pgx, name, 1_000_000n);
      const { key } = await createApiKey(pgx.admin, t.org, ["actions:write"], {
        pepper: PEPPER,
        agentId: t.agent,
      });
      tenants.push({ t, key });
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const post = (a: ReturnType<typeof createApp>, key: string, idem: string, b: unknown) =>
    call(a, "POST", "/v1/actions", key, b, idem);

  it.each([
    ["by default", undefined],
    ["off", false],
  ])("%s: a proposal with vat is refused by name and nothing is written", async (_, setting) => {
    for (const { t, key } of tenants) {
      const before = await actionsOf(t.org);
      const r = await post(app(setting), key, `with-${String(setting)}`, body({ vat: VAT }));
      expect(r.status).toBe(400);
      const problem = (await r.json()) as { code: string; errors?: unknown };
      expect(problem.code).toBe("validation_failed");
      expect(JSON.stringify(problem.errors)).toContain("vat");
      expect(JSON.stringify(problem)).toContain("VAT information is not available");
      expect(JSON.stringify(problem)).not.toContain("DE123456789");
      expect(await actionsOf(t.org)).toBe(before);
      // the same key is still free, and the same proposal without vat is accepted
      const ok = await post(app(setting), key, `with-${String(setting)}`, body());
      expect(ok.status).toBe(201);
    }
  });

  it("off: a shape error in vat is still the shape's own error", async () => {
    const r = await post(app(), tenants[0]?.key ?? "", "shape", body({ vat: { ...VAT, rate: 1 } }));
    expect(r.status).toBe(400);
    expect(await r.text()).not.toContain("not available");
  });

  it("a retry after the switch went off gets its own action, and no second one is made", async () => {
    for (const { t, key } of tenants) {
      const sent = body({ vat: VAT });
      const first = (await (await post(app(true), key, "kept", sent)).json()) as object;
      const before = await actionsOf(t.org);
      const again = await post(app(), key, "kept", sent);
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual(first);
      expect(await actionsOf(t.org)).toBe(before);
    }
  });

  it.each([undefined, true])("a managed proposal with vat is 400 (switch: %s)", async (setting) => {
    const sent = body({ vat: VAT, execution_mode: "managed" });
    const r = await post(app(setting), tenants[1]?.key ?? "", "managed", sent);
    expect(r.status).toBe(400);
    expect(await r.text()).toContain("$.vat");
  });

  it("the started API reads the setting: unset refuses, on accepts, another word does not start", async () => {
    const [d] = await admin<{ name: string }>(sql`select current_database() as name`);
    const url = new URL(process.env.DATABASE_URL ?? "");
    url.pathname = `/${d?.name ?? ""}`;
    const env = { ...START, DATABASE_URL: url.href };
    const { t } = tenants[0] ?? {};
    if (t === undefined) throw new Error("no tenant");
    const made = await createApiKey(pgx.admin, t.org, ["actions:write"], {
      pepper: START_PEPPER,
      agentId: t.agent,
    });
    const statusWith = async (more: Record<string, string>) => {
      const api = await main({ ...env, ...more });
      try {
        const r = await fetch(`http://127.0.0.1:${String(api.port)}/v1/actions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${made.key}`,
            "Content-Type": "application/json",
            "Idempotency-Key": `"started-${JSON.stringify(more).length.toString()}"`,
          },
          body: JSON.stringify(body({ vat: VAT })),
        });
        return r.status;
      } finally {
        await api.close();
      }
    };
    expect(await statusWith({})).toBe(400);
    expect(await statusWith({ LEVYRAIL_VAT_INFO: "on" })).toBe(201);
    await expect(main({ ...env, LEVYRAIL_VAT_INFO: "yes" })).rejects.toThrow(/LEVYRAIL_VAT_INFO/);
  });

  it("on: the facts are in the snapshot of that tenant's action, and absent when not sent", async () => {
    for (const [i, { t, key }] of tenants.entries()) {
      const vat = { ...VAT, customer_country: i === 0 ? "DE" : "FR", customer_vat_id: undefined };
      const r = await post(app(true), key, "on-with", body({ vat }));
      expect(r.status).toBe(201);
      const { action_id: id } = (await r.json()) as { action_id: string };
      expect(await snapshotVat(id)).toMatchObject({ customer_country: i === 0 ? "DE" : "FR" });
      expect(await admin(sql`select org_id::text as org from actions where id = ${id}::uuid`)).toEqual([{ org: t.org }]); // prettier-ignore
      const plain = await post(app(true), key, "on-without", body());
      const { action_id: p } = (await plain.json()) as { action_id: string };
      expect(await snapshotVat(p)).toBeNull();
    }
  });
});
