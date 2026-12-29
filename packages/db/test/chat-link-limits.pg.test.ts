// REAL POSTGRES: migration 0205 (f2 spec §2 step 3): wrong link codes are counted per provider, at
// most 20,000 an hour, so wrong codes on one provider never pause linking on the other. Two tenants.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type Db,
  installSlackWorkspace,
  listChatIdentities,
  redeemChatLinkCode,
  startChatLink,
  withOrg,
} from "../src/index.js";
import { type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
type Provider = "telegram" | "slack";
const TEAM = { A: "T0LIMITA", B: "T0LIMITB" } as const;

describePg("the hourly count of wrong link codes is per provider (0205, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 1, org));
      await installSlackWorkspace(app, org, {
        id: crypto.randomUUID(),
        userId: ten[k].user,
        teamId: TEAM[k],
        sealed: { keyId: "k1", nonce: new Uint8Array(12), ciphertext: new Uint8Array(40) },
      });
    }
  });
  beforeEach(async () => {
    await pgx.admin.execute(sql`delete from chat_link_throttle`);
    await pgx.admin.execute(sql`delete from chat_link_codes`);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const code = async (k: K, provider: Provider) => {
    const codeHmac = hex(`limits:${String(++n)}`);
    await withOrg(app, ten[k].org, (tx) =>
      startChatLink(tx, { userId: ten[k].user, provider, codeHmac, ttlSeconds: 600 }),
    );
    return codeHmac;
  };
  /** Redeems from an account not seen before; a code of no one unless `codeHmac` is given. */
  const redeem = (provider: Provider, codeHmac = hex(`none:${String(++n)}`), team: K = "A") => {
    const id = String(++n).padStart(8, "0");
    return redeemChatLinkCode(app, {
      provider,
      externalId: provider === "slack" ? `${TEAM[team]}:U${id}` : `9${id}`,
      destination: provider === "slack" ? `D${id}` : `9${id}`,
      destinationLabel: "someone",
      codeHmac,
    });
  };
  /** As if `wrong` wrong codes of the provider had come in this hour, from many accounts. */
  const counted = async (provider: Provider, wrong: number) => {
    await pgx.admin.execute(
      sql`insert into chat_link_throttle (scope, hour, wrong)
          values (${`global:${provider}`}, date_trunc('hour', now()), ${wrong})
          on conflict (scope, hour) do update set wrong = excluded.wrong`,
    );
  };
  const totals = () =>
    queryRows<{ scope: string; wrong: number }>(
      pgx.admin,
      sql`select scope, wrong from chat_link_throttle where scope !~ '^[0-9a-f]{64}$' order by scope`,
    );

  it("a wrong code counts for its own provider only", async () => {
    expect(await redeem("telegram")).toBe("invalid");
    expect(await redeem("telegram")).toBe("invalid");
    expect(await redeem("slack")).toBe("invalid");
    expect(await totals()).toEqual([
      { scope: "global:slack", wrong: 1 },
      { scope: "global:telegram", wrong: 2 },
    ]);
  });

  it("40 accounts with 5 wrong codes each pause no other account, of either tenant", async () => {
    for (let a = 0; a < 40; a++)
      for (let i = 0; i < 5; i++)
        expect(
          await redeemChatLinkCode(app, {
            provider: "telegram",
            externalId: `8${String(a)}`,
            destination: `8${String(a)}`,
            destinationLabel: "someone",
            codeHmac: hex(`none:${String(++n)}`),
          }),
        ).toBe("invalid");
    for (const k of ["A", "B"] as const) {
      expect(await redeem("telegram", await code(k, "telegram"))).toBe("pending");
      expect(await redeem("slack", await code(k, "slack"), k)).toBe("pending");
      const states = await withOrg(app, ten[k].org, (tx) =>
        listChatIdentities(tx, { userId: ten[k].user }),
      );
      expect(states.map((i) => i.provider).sort()).toEqual(["slack", "telegram"]);
    }
  });

  it.each([
    ["telegram", "slack"],
    ["slack", "telegram"],
  ] as const)(
    "the 20,000th wrong code of %s in the hour pauses it, and %s goes on",
    async (full, other) => {
      await counted(full, 19_999);
      expect(await redeem(full)).toBe("invalid"); // the 20,000th
      const good = await code("A", full);
      expect(await redeem(full, good)).toBe("throttled");
      expect(await redeem(full)).toBe("throttled");
      expect(await totals()).toEqual([{ scope: `global:${full}`, wrong: 20_000 }]);
      expect(await redeem(other, await code("B", other), "B")).toBe("pending");
      // The good code was not used up: the next hour it links.
      await pgx.admin.execute(sql`update chat_link_throttle set hour = hour - interval '1 hour'`);
      expect(await redeem(full, good)).toBe("pending");
    },
  );

  it("only a known provider has a count, and no runtime role writes it", async () => {
    const insert = (scope: string) =>
      sql`insert into chat_link_throttle (scope, hour, wrong) values (${scope}, now(), 1)`;
    await expectDbError(pgx.admin.execute(insert("global:other")), /chat_link_throttle_shape/);
    await expectDbError(app.execute(insert("global:telegram")), /permission denied/);
  });
});
