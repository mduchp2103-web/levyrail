import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import { APPEND_ONLY_TABLES, createOrg, seedOrgGraph } from "./fixtures.js";
import { freshPglite } from "./pglite.js";

// PGlite runs as superuser = table owner: the triggers must still block changes.
let client: PGlite;

beforeAll(async () => {
  const fresh = await freshPglite();
  client = fresh.client;
  await seedOrgGraph(fresh.db, await createOrg(fresh.db, "A"), "a");
});

describe.each(APPEND_ONLY_TABLES)("append-only %s (as owner)", (table) => {
  it("has a row to attack", async () => {
    const r = await client.query<{ n: number }>(`select count(*)::int as n from ${table}`);
    expect(r.rows[0]?.n).toBeGreaterThan(0);
  });

  it("rejects UPDATE", async () => {
    await expect(client.query(`update ${table} set id = id`)).rejects.toThrow(/append-only/);
  });

  it("rejects DELETE", async () => {
    await expect(client.query(`delete from ${table}`)).rejects.toThrow(/append-only/);
  });

  it("rejects TRUNCATE", async () => {
    await expect(client.query(`truncate ${table} cascade`)).rejects.toThrow(/append-only/);
  });
});
