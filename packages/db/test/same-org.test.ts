import type { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type Db,
  agents,
  appendLedgerEntry,
  observations,
  parties,
  rawEvents,
  transactions,
} from "../src/index.js";
import { createOrg, seedOrgGraph } from "./fixtures.js";
import { first, freshPglite, sha } from "./pglite.js";

// Runs as owner/superuser on PGlite: the triggers must hold even without row-level security.
let client: PGlite;
let db: Db;
const ids = { a: "", b: "" };
const of = async (orgId: string) => ({
  party: first(await db.select().from(parties).where(eq(parties.orgId, orgId))),
  tx: first(await db.select().from(transactions).where(eq(transactions.orgId, orgId))),
  raw: first(await db.select().from(rawEvents).where(eq(rawEvents.orgId, orgId))),
});

beforeAll(async () => {
  ({ client, db } = await freshPglite());
  ids.a = await createOrg(db, "A");
  ids.b = await createOrg(db, "B");
  await seedOrgGraph(db, ids.a, "a");
  await seedOrgGraph(db, ids.b, "b");
});

const newTx = (orgId: string, ref: string) => ({
  orgId,
  rail: "card" as const,
  externalRef: ref,
  occurredAt: new Date("2026-11-17T10:00:00Z"),
  amountMinor: 1n,
  assetId: "swift:0/iso4217:EUR",
  assetRegistryVersion: "2026-11-18.1",
  assetDecimals: 2,
  kind: "sale" as const,
});

/** Drizzle wraps driver errors; the Postgres message is in the cause chain. */
async function rejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  const messages: string[] = [];
  for (let e: unknown = err; e instanceof Error; e = e.cause) messages.push(e.message);
  expect(messages.join(" <- ")).toMatch(pattern);
}

describe("references stay inside one organization", () => {
  it("same-org links are accepted (fixtures)", async () => {
    const a = await of(ids.a);
    expect(a.tx.buyerPartyId).toBe(a.party.id);
  });

  it("rejects a buyer party of another org", async () => {
    const b = await of(ids.b);
    await rejects(
      db.insert(transactions).values({ ...newTx(ids.a, "x1"), buyerPartyId: b.party.id }),
      /cross-tenant reference: buyer_party_id/,
    );
  });

  it("rejects an agent owned by another org's party", async () => {
    const b = await of(ids.b);
    const agent = first(await db.select().from(agents).where(eq(agents.ownerPartyId, b.party.id)));
    await rejects(
      db.insert(transactions).values({ ...newTx(ids.a, "x2"), agentId: agent.id }),
      /cross-tenant reference: agent_id/,
    );
  });

  it("rejects linking another org's raw event to an observation", async () => {
    const [a, b] = [await of(ids.a), await of(ids.b)];
    const raw = first(
      await db
        .insert(rawEvents)
        .values({
          orgId: ids.b,
          rail: "x402",
          sourceRef: "other",
          payload: {},
          payloadHash: sha("c"),
        })
        .returning(),
    );
    expect(b.raw.orgId).toBe(ids.b);
    await rejects(
      db.insert(observations).values({
        transactionId: a.tx.id,
        rawEventId: raw.id,
        source: "psp",
        observedAt: new Date(),
      }),
      /cross-tenant reference: raw_event_id/,
    );
  });

  it("rejects a ledger entry pointing at another org's transaction", async () => {
    const b = await of(ids.b);
    await rejects(
      appendLedgerEntry(db, {
        orgId: ids.a,
        transactionId: b.tx.id,
        entryKind: "sale",
        account: "revenue",
        amount: { num: 1n, den: 1n },
        currency: "EUR",
      }),
      /cross-tenant reference: transaction_id/,
    );
  });

  it("rejects moving a party or a transaction to another org, or an agent to another owner", async () => {
    const [a, b] = [await of(ids.a), await of(ids.b)];
    await rejects(
      client.query("update parties set org_id = $1 where id = $2", [ids.b, a.party.id]),
      /parties\.org_id cannot be changed/,
    );
    await rejects(
      client.query("update transactions set org_id = $1 where id = $2", [ids.b, a.tx.id]),
      /transactions\.org_id cannot be changed/,
    );
    await rejects(
      client.query("update agents set owner_party_id = $1 where owner_party_id = $2", [
        b.party.id,
        a.party.id,
      ]),
      /agents\.owner_party_id cannot be changed/,
    );
    // Other columns can still change.
    await client.query("update parties set display_name = 'renamed' where id = $1", [a.party.id]);
  });
});
