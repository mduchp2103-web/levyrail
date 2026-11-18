import type { PGlite } from "@electric-sql/pglite";
import { type Db, partyTaxIds, taxIdChecks } from "@levyrail/db";
import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  RETRYABLE_ERRORS,
  RequesterRejectedError,
  TaxIdDataError,
  TaxIdNotFoundError,
  type TaxIdService,
  createTaxIdService,
  getTaxIdStatusAt,
} from "../src/index.js";
import {
  FakeClock,
  FakeVies,
  HOUR,
  REQUESTER,
  T0,
  errorReply,
  freshDb,
  invalidReply,
  reply,
  seedTaxId,
  validWithRef,
} from "./helpers.js";

const MIN = 60_000;
let client: PGlite;
let db: Db;
let clock: FakeClock;
let vies: FakeVies;
let svc: TaxIdService;
let ids: { orgId: string; partyId: string; partyTaxIdId: string };

const rows = () =>
  db.select().from(partyTaxIds).orderBy(asc(partyTaxIds.recordedAt), asc(partyTaxIds.id));
const checks = () => db.select().from(taxIdChecks).orderBy(asc(taxIdChecks.checkedAt));
const check = () =>
  svc.checkPartyTaxId({
    orgId: ids.orgId,
    partyTaxIdId: ids.partyTaxIdId,
    requesterTaxId: REQUESTER,
  });

function setup(script: ConstructorParameters<typeof FakeVies>[0], taxId = "DE129274202") {
  return async () => {
    ({ client, db } = await freshDb());
    ids = await seedTaxId(db, taxId);
    clock = new FakeClock(T0);
    vies = new FakeVies(script);
    svc = createTaxIdService({
      db,
      vies,
      clock,
      // No pacing delay: the tests below move the clock themselves.
      config: { rateLimit: { maxConcurrent: 1, minIntervalMs: 0 } },
    });
  };
}

describe("VIES says valid", () => {
  beforeEach(setup([validWithRef("WAPIAAAAZ1")]));

  it("returns valid with the consultation number and trader details", async () => {
    expect(await check()).toMatchObject({
      status: "valid",
      reused: false,
      checkedAt: T0,
      consultationRef: "WAPIAAAAZ1",
      traderName: "ACME GMBH",
      traderAddress: "MUSTERSTRASSE 1\n80331 MUENCHEN",
    });
  });

  it("asks VIES with the seller as requester and the national part of the number", async () => {
    await check();
    expect(vies.calls).toEqual([
      {
        countryCode: "DE",
        vatNumber: "129274202",
        requesterCountryCode: "PL",
        requesterVatNumber: "5260250995",
      },
    ]);
  });

  it("writes one tax_id_checks row and a NEW party_tax_ids row, never an update", async () => {
    const before = (await rows())[0];
    await check();
    const [c] = await checks();
    const all = await rows();
    expect(all).toHaveLength(2);
    // The old row is exactly as it was.
    expect(all[0]).toEqual(before);
    expect(all[0]).toMatchObject({ validationStatus: "unverified", validatedAt: null });
    expect(all[1]).toMatchObject({
      partyId: ids.partyId,
      jurisdictionCode: "DE",
      taxId: "DE129274202",
      validationStatus: "valid",
      validationSource: "vies",
      consultationRef: "WAPIAAAAZ1",
      validatedAt: T0,
    });
    expect(c).toMatchObject({
      partyTaxIdId: all[1]?.id,
      checkedAt: T0,
      service: "vies",
      result: "valid",
      consultationRef: "WAPIAAAAZ1",
      requesterTaxId: REQUESTER,
      traderName: "ACME GMBH",
    });
    expect(c?.rawResponse).toMatchObject({ valid: true, requestIdentifier: "WAPIAAAAZ1" });
    expect(JSON.stringify(c?.rawResponse)).not.toMatch(/ACME|MUSTERSTRASSE/);
  });
});

describe("VIES says invalid", () => {
  beforeEach(setup([invalidReply()]));

  it("returns invalid, records it, and marks the tax id invalid", async () => {
    expect(await check()).toMatchObject({
      status: "invalid",
      reused: false,
      consultationRef: null,
    });
    expect((await checks()).map((c) => c.result)).toEqual(["invalid"]);
    expect((await rows()).map((r) => r.validationStatus)).toEqual(["unverified", "invalid"]);
  });

  it("an invalid result is never reused", async () => {
    await check();
    await check();
    expect(vies.calls).toHaveLength(2);
  });
});

describe("no VIES call", () => {
  beforeEach(setup([validWithRef()]));

  it("a wrongly formed number is invalid_format: no call, no rows", async () => {
    ({ client, db } = await freshDb());
    ids = await seedTaxId(db, "DE12345");
    svc = createTaxIdService({ db, vies, clock });
    expect(await check()).toMatchObject({ status: "invalid_format" });
    expect(vies.calls).toEqual([]);
    expect(await checks()).toEqual([]);
    expect(await rows()).toHaveLength(1);
  });

  it("a GB number is not_supported: no call, no rows", async () => {
    ({ client, db } = await freshDb());
    ids = await seedTaxId(db, "GB123456789");
    svc = createTaxIdService({ db, vies, clock });
    expect(await check()).toEqual({ status: "not_supported", prefix: "GB" });
    expect(vies.calls).toEqual([]);
    expect(await checks()).toEqual([]);
    expect(await rows()).toHaveLength(1);
  });

  it("a stored number without prefix takes it from the jurisdiction (Greece: ISO GR, prefix EL)", async () => {
    ({ client, db } = await freshDb());
    ids = await seedTaxId(db, "123456789", "GR");
    svc = createTaxIdService({ db, vies, clock });
    expect(await check()).toMatchObject({ status: "valid" });
    expect(vies.calls[0]).toMatchObject({ countryCode: "EL", vatNumber: "123456789" });
  });

  it("a prefix that contradicts the row's jurisdiction is a data error", async () => {
    ({ client, db } = await freshDb());
    ids = await seedTaxId(db, "DE129274202", "FR");
    svc = createTaxIdService({ db, vies, clock });
    await expect(check()).rejects.toBeInstanceOf(TaxIdDataError);
    expect(vies.calls).toEqual([]);
  });

  it("an unknown row is TaxIdNotFoundError", async () => {
    await expect(
      svc.checkPartyTaxId({
        orgId: ids.orgId,
        partyTaxIdId: "00000000-0000-7000-8000-000000000000",
        requesterTaxId: REQUESTER,
      }),
    ).rejects.toBeInstanceOf(TaxIdNotFoundError);
  });

  it("a requester that is not an EU VAT number is refused before any call", async () => {
    await expect(
      svc.checkPartyTaxId({
        orgId: ids.orgId,
        partyTaxIdId: ids.partyTaxIdId,
        requesterTaxId: "GB123456789",
      }),
    ).rejects.toBeInstanceOf(RequesterRejectedError);
    expect(vies.calls).toEqual([]);
  });
});

describe("VIES rejects the input or the requester", () => {
  it("INVALID_REQUESTER_INFO throws and records nothing (the buyer is not at fault)", async () => {
    await setup([errorReply("INVALID_REQUESTER_INFO")])();
    await expect(check()).rejects.toBeInstanceOf(RequesterRejectedError);
    expect(await checks()).toEqual([]);
    expect(await rows()).toHaveLength(1);
  });

  it("INVALID_INPUT is reported as invalid_format and records nothing", async () => {
    await setup([errorReply("INVALID_INPUT")])();
    expect(await check()).toMatchObject({ status: "invalid_format" });
    expect(await checks()).toEqual([]);
  });
});

describe("unavailable and the retry queue", () => {
  it.each([
    ...RETRYABLE_ERRORS.map((code) => [code, errorReply(code)] as const),
    ["HTTP 500 VOW-ERR-1", errorReply("VOW-ERR-1", 500)],
    ["not JSON", reply("<html>busy</html>", 503)],
    ["network error", new Error("connect ETIMEDOUT")],
  ] as const)("%s -> unavailable, recorded as pending, queued", async (_name, answer) => {
    await setup([answer])();
    const out = await check();
    expect(out).toMatchObject({ status: "unavailable", reused: false, checkedAt: T0 });
    expect(out.status === "unavailable" && out.retry).toMatchObject({
      nextAttemptAt: new Date(T0.getTime() + 5 * MIN),
      deadline: new Date(T0.getTime() + 48 * HOUR),
      expired: false,
      attempts: 1,
    });
    expect((await checks()).map((c) => [c.result, c.consultationRef])).toEqual([
      ["unavailable", null],
    ]);
    expect((await rows()).map((r) => r.validationStatus)).toEqual(["unverified", "pending"]);
  });

  it("nothing is retried before its time", async () => {
    await setup([errorReply("MS_UNAVAILABLE")])();
    await check();
    clock.advance(4 * MIN);
    expect(await svc.processRetries({ orgId: ids.orgId })).toEqual({
      retried: [],
      expired: [],
      waiting: 1,
    });
    expect(vies.calls).toHaveLength(1);
  });

  it("a retry that succeeds turns it into valid and empties the queue", async () => {
    await setup([errorReply("MS_UNAVAILABLE"), validWithRef("REF-RETRY")])();
    await check();
    clock.advance(5 * MIN);
    const run = await svc.processRetries({ orgId: ids.orgId });
    expect(run.retried).toMatchObject([{ status: "valid", consultationRef: "REF-RETRY" }]);
    expect(vies.calls).toHaveLength(2);
    expect((await checks()).map((c) => c.result)).toEqual(["unavailable", "valid"]);
    expect((await rows()).map((r) => r.validationStatus)).toEqual([
      "unverified",
      "pending",
      "valid",
    ]);
    clock.advance(10 * HOUR);
    expect(await svc.processRetries({ orgId: ids.orgId })).toEqual({
      retried: [],
      expired: [],
      waiting: 0,
    });
    expect(vies.calls).toHaveLength(2);
  });

  it("waits longer each time (5, 10, 20 ... minutes, at most 6 hours)", async () => {
    await setup([errorReply("TIMEOUT")])();
    let out = await check();
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      if (out.status !== "unavailable" || out.retry.nextAttemptAt === null) break;
      waits.push(out.retry.nextAttemptAt.getTime() - out.checkedAt.getTime());
      clock.advance(waits[waits.length - 1] ?? 0);
      const run = await svc.processRetries({ orgId: ids.orgId });
      const last = run.retried[0];
      if (last === undefined) throw new Error("a retry was due but none ran");
      out = last;
    }
    expect(waits.slice(0, 7)).toEqual([5, 10, 20, 40, 80, 160, 320].map((m) => m * MIN));
    expect(waits.slice(7)).toEqual([6 * HOUR, 6 * HOUR]);
  });

  it("stops after 48 hours, stays unavailable, and reports it", async () => {
    await setup([errorReply("MS_UNAVAILABLE")])();
    let out = await check();
    // Follow the schedule until the queue gives up.
    for (let i = 0; i < 60 && out.status === "unavailable" && !out.retry.expired; i++) {
      clock.advance((out.retry.nextAttemptAt?.getTime() ?? 0) - clock.now().getTime());
      const run = await svc.processRetries({ orgId: ids.orgId });
      const last = run.retried[0];
      if (last === undefined) throw new Error("a retry was due but none ran");
      out = last;
      if (out.status === "unavailable" && out.retry.expired) {
        // The report names the version that currently carries the pending status.
        expect(run.expired).toMatchObject([
          { partyTaxIdId: (await rows()).at(-1)?.id, taxId: "DE129274202" },
        ]);
      }
    }
    expect(out).toMatchObject({
      status: "unavailable",
      retry: { expired: true, nextAttemptAt: null },
    });
    // The last attempt was exactly at the deadline, 48 hours after the first.
    expect(clock.now().getTime() - T0.getTime()).toBe(48 * HOUR);

    const callsAtExpiry = vies.calls.length;
    clock.advance(100 * HOUR);
    const run = await svc.processRetries({ orgId: ids.orgId });
    expect(run.retried).toEqual([]);
    expect(run.expired).toMatchObject([
      { taxId: "DE129274202", since: T0, deadline: new Date(T0.getTime() + 48 * HOUR) },
    ]);
    expect(vies.calls).toHaveLength(callsAtExpiry);
    // It is still unavailable (pending), never promoted to valid or invalid.
    expect((await rows()).at(-1)?.validationStatus).toBe("pending");
    expect((await checks()).at(-1)?.result).toBe("unavailable");
  });
});

describe("reusing a recent valid result", () => {
  beforeEach(setup([validWithRef("REF-1"), validWithRef("REF-2")]));

  it("within 24 hours VIES is not asked again, and the answer says from when it is", async () => {
    const first = await check();
    clock.advance(23 * HOUR + 59 * MIN);
    const again = await check();
    expect(vies.calls).toHaveLength(1);
    expect(first.status === "valid" && !first.reused && first.checkId).toBeTruthy();
    expect(again).toEqual({
      status: "valid",
      reused: true,
      reusedFrom: {
        checkId: first.status === "valid" && !first.reused ? first.checkId : "",
        checkedAt: T0,
        consultationRef: "REF-1",
      },
    });
    expect(await checks()).toHaveLength(1);
    expect(await rows()).toHaveLength(2);
  });

  it("from 24 hours on VIES is asked again and a new consultation is recorded", async () => {
    await check();
    clock.advance(24 * HOUR);
    const again = await check();
    expect(vies.calls).toHaveLength(2);
    expect(again).toMatchObject({ status: "valid", reused: false, consultationRef: "REF-2" });
    expect(await checks()).toHaveLength(2);
  });

  it("another seller as requester needs its own consultation number", async () => {
    await check();
    await svc.checkPartyTaxId({
      orgId: ids.orgId,
      partyTaxIdId: ids.partyTaxIdId,
      requesterTaxId: "DE129274202",
    });
    expect(vies.calls).toHaveLength(2);
  });

  it("the window is configurable", async () => {
    svc = createTaxIdService({
      db,
      vies,
      clock,
      config: { reuseValidForMs: 1 * HOUR, rateLimit: { maxConcurrent: 1, minIntervalMs: 0 } },
    });
    await check();
    clock.advance(2 * HOUR);
    await check();
    expect(vies.calls).toHaveLength(2);
  });
});

describe("getTaxIdStatusAt", () => {
  beforeEach(setup([validWithRef("REF-1"), invalidReply()]));

  it("answers 'what was known at that moment', before and after each check", async () => {
    const before = new Date(T0.getTime() - HOUR);
    await check(); // valid at T0
    clock.advance(30 * HOUR);
    await check(); // invalid at T0+30h
    const t = (h: number) => new Date(T0.getTime() + h * HOUR);

    expect(await getTaxIdStatusAt(db, ids.partyTaxIdId, before)).toEqual({
      status: "unverified",
      validatedAt: null,
      consultationRef: null,
      validationSource: null,
      partyTaxIdRowId: null,
    });
    expect(await getTaxIdStatusAt(db, ids.partyTaxIdId, T0)).toMatchObject({
      status: "valid",
      validatedAt: T0,
      consultationRef: "REF-1",
      validationSource: "vies",
    });
    expect((await getTaxIdStatusAt(db, ids.partyTaxIdId, t(29))).status).toBe("valid");
    expect((await getTaxIdStatusAt(db, ids.partyTaxIdId, t(30))).status).toBe("invalid");
    expect((await getTaxIdStatusAt(db, ids.partyTaxIdId, t(500))).status).toBe("invalid");
  });

  it("works from any version of the same tax id, and shows pending while unavailable", async () => {
    await setup([errorReply("TIMEOUT"), validWithRef("REF-9")])();
    await check();
    clock.advance(5 * MIN);
    const [oldest] = await rows();
    expect((await getTaxIdStatusAt(db, oldest?.id ?? "", clock.now())).status).toBe("pending");
    await svc.processRetries({ orgId: ids.orgId });
    expect((await getTaxIdStatusAt(db, oldest?.id ?? "", clock.now())).status).toBe("valid");
    expect((await getTaxIdStatusAt(db, oldest?.id ?? "", T0)).status).toBe("pending");
  });

  it("an unknown id is TaxIdNotFoundError", async () => {
    await expect(
      getTaxIdStatusAt(db, "00000000-0000-7000-8000-000000000000", T0),
    ).rejects.toBeInstanceOf(TaxIdNotFoundError);
  });
});

describe("append-only evidence", () => {
  beforeEach(setup([validWithRef()]));

  it("tax_id_checks cannot be updated, deleted or truncated, even by the owner", async () => {
    await check();
    await expect(client.query("update tax_id_checks set result = 'invalid'")).rejects.toThrow(
      /append-only/,
    );
    await expect(client.query("delete from tax_id_checks")).rejects.toThrow(/append-only/);
    await expect(client.query("truncate tax_id_checks")).rejects.toThrow(/append-only/);
    expect((await checks()).map((c) => c.result)).toEqual(["valid"]);
  });

  it("the old party_tax_ids version stays as it was", async () => {
    await check();
    const [old] = await db.select().from(partyTaxIds).where(eq(partyTaxIds.id, ids.partyTaxIdId));
    expect(old?.validationStatus).toBe("unverified");
    await expect(client.query("update party_tax_ids set tax_id = tax_id")).rejects.toThrow(
      /append-only/,
    );
  });
});
