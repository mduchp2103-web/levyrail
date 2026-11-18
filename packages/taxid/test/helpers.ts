import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { type Db, MIGRATIONS_FOLDER, organizations, parties, partyTaxIds } from "@levyrail/db";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { Clock, ViesClient, ViesReply, ViesRequest } from "../src/index.js";

/** Fresh in-memory Postgres (PGlite) with all migrations applied. */
export async function freshDb(): Promise<{ client: PGlite; db: Db }> {
  const client = new PGlite();
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  // The service only uses the query builder, never the relational API, so no schema is needed.
  return { client, db: db as unknown as Db };
}

/** A clock that only moves when told to; `sleep` moves it. */
export class FakeClock implements Clock {
  constructor(private t: Date) {}
  now(): Date {
    return new Date(this.t);
  }
  sleep(ms: number): Promise<void> {
    this.advance(ms);
    return Promise.resolve();
  }
  advance(ms: number): void {
    this.t = new Date(this.t.getTime() + ms);
  }
}

export const HOUR = 3_600_000;
export const T0 = new Date("2026-11-17T10:00:00.000Z");

export const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8"));

/** A reply as VIES sends it. */
export const reply = (body: unknown, httpStatus = 200): ViesReply => ({ httpStatus, body });

/** The real "valid" reply, as it looks when the requester was given (consultation number set). */
export const validWithRef = (ref = "WAPIAAAAZ1234567"): ViesReply =>
  reply({
    ...(fixture("reply-valid-no-requester.json") as object),
    requestIdentifier: ref,
    name: "ACME GMBH",
    address: "MUSTERSTRASSE 1\n80331 MUENCHEN",
  });
export const invalidReply = (): ViesReply => reply(fixture("reply-invalid.json"));
export const errorReply = (code: string, httpStatus = 200): ViesReply =>
  reply({ actionSucceed: false, errorWrappers: [{ error: code }] }, httpStatus);

/** VIES double: answers from a script (last entry repeats) and records every request. */
export class FakeVies implements ViesClient {
  readonly calls: ViesRequest[] = [];
  constructor(public script: (ViesReply | Error)[] = []) {}
  check(request: ViesRequest): Promise<ViesReply> {
    this.calls.push(request);
    const next = this.script.length > 1 ? this.script.shift() : this.script[0];
    if (next === undefined) return Promise.reject(new Error("FakeVies has no script"));
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }
}

export const REQUESTER = "PL5260250995";

/** An org with one party holding one (unverified) tax id; returns the ids. */
export async function seedTaxId(
  db: Db,
  taxId: string,
  jurisdictionCode = taxId.slice(0, 2),
  orgName = "Seller",
): Promise<{ orgId: string; partyId: string; partyTaxIdId: string }> {
  const [org] = await db
    .insert(organizations)
    .values({ name: orgName, kind: "seller" })
    .returning();
  const [party] = await db
    .insert(parties)
    .values({ orgId: org?.id ?? "", kind: "business", countryCode: jurisdictionCode })
    .returning();
  const [row] = await db
    .insert(partyTaxIds)
    .values({ partyId: party?.id ?? "", jurisdictionCode, taxId })
    .returning();
  if (org === undefined || party === undefined || row === undefined) throw new Error("seed failed");
  return { orgId: org.id, partyId: party.id, partyTaxIdId: row.id };
}
