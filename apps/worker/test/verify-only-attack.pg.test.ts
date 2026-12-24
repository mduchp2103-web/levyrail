// REAL POSTGRES + the real registry, a FAKE connector port (C10, independent tester; C1's file
// verify-only-job.pg.test.ts holds the acceptance cases). Here the provider's answer is the
// attacker: a page that is not the one asked for, an old or archived one, a list cut short, two
// pages of one id, an answer that carries a secret, a port that throws or answers nonsense. The
// rule under test (ADR-032 §3.3, rule 6): only a read that shows the claimed state, of the object
// asked for, made since `since`, is VERIFIED; and nothing of the provider's answer is stored
// beyond the judge's own evidence. Two tenants, A and B.
import { randomUUID } from "node:crypto";
import { type Adapter, createRegistry } from "@levyrail/actions-core";
import * as connectors from "@levyrail/connectors-verified";
import {
  type ConnectorRead,
  type ConnectorReadRequest,
  notionUpdatePageAdapter,
} from "@levyrail/connectors-verified";
import {
  type VerificationJob,
  claimVerificationJobs,
  createVerification,
  uuidv7,
  verificationOf,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { H, type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { runVerificationJob } from "../src/verify/verify-only.js";

const ALL = Object.entries(connectors)
  .filter(([name]) => name.endsWith("Adapter"))
  .map(([, a]) => a as Adapter);
const registry = createRegistry(ALL);

const PAGE = {
  a: "1c2d3e4f-0000-4000-8000-00000000000a",
  b: "1c2d3e4f-0000-4000-8000-00000000000b",
};
const notionPrepared = (page: string) =>
  notionUpdatePageAdapter.prepare({ page_id: page, properties: { Status: "Done" } });

type Read = ConnectorRead<unknown>;
interface Seen {
  readonly orgId: string;
  readonly req: ConnectorReadRequest;
}

describePg(
  "verify-only job under attack: a source that lies, errors or leaks (real Postgres, fake port)",
  () => {
    let pgx: FreshPostgres;
    let w: ReturnType<typeof verificationWorld>;
    const seen: Seen[] = [];
    /** What the fake provider answers, by the verification the request names. */
    const answers = new Map<string, Read>();
    const port =
      (orgId: string) =>
      (req: ConnectorReadRequest): Promise<Read> => {
        seen.push({ orgId, req });
        const id = (req as { verification_id?: string }).verification_id ?? "";
        return Promise.resolve(answers.get(id) ?? { result: "unavailable", code: "read_failed" });
      };
    const deps = () => ({ db: pgx.worker, registry, port: port as never });

    beforeAll(async () => {
      pgx = await freshPostgres();
      w = verificationWorld(pgx, "Vj");
    });
    afterAll(async () => {
      await pgx.close();
    });
    beforeEach(() => {
      seen.length = 0;
      answers.clear();
    });

    /** What the API stores: `prepare`'s schema and payload (§3.4), or the object as given. */
    const stored = (p: object): Record<string, unknown> => {
      const rest: Record<string, unknown> = { ...p };
      delete rest.target;
      return rest;
    };
    const since = () => new Date(Date.now() - 120_000);
    /** A verification of `o` as its agent, still reading; its id. */
    const start = async (
      o: Org,
      over: { type?: string; provider?: string; account?: string; object?: string | null; payload?: object; since?: Date } = {}, // prettier-ignore
    ) => {
      const id = uuidv7();
      await withOrg(pgx.app, o.org, (tx) =>
        createVerification(tx, {
          id,
          orgId: o.org,
          agentId: o.agent,
          apiKeyId: o.keys[0],
          userId: null,
          type: over.type ?? "notion.update_page",
          provider: over.provider ?? "notion",
          accountId: over.account ?? o.notion,
          objectId: over.object === undefined ? null : over.object,
          since: over.since ?? since(),
          tier: "lite",
          wait: "async",
          external: null,
          idempotencyKey: `k-${randomUUID()}`,
          requestSha256: H,
          expectedSha256: H,
          payload: stored(over.payload ?? notionPrepared(PAGE.a)),
          maxPerDay: 1_000_000,
        }),
      );
      return id;
    };
    const claim = async (...ids: string[]): Promise<VerificationJob[]> => {
      const jobs = await claimVerificationJobs(pgx.worker, 100, 60);
      return ids.map((id) => {
        const j = jobs.find((x) => x.verificationId === id);
        if (j === undefined) throw new Error(`no job for ${id}`);
        return j;
      });
    };
    const run = (job: VerificationJob) => runVerificationJob(deps(), job);
    const read = (o: Org, id: string) =>
      withOrg(pgx.app, o.org, (tx) => verificationOf(tx, id, { agentId: o.agent }));
    const ok = (s: Date, objects: unknown[]): Read => ({
      result: "ok",
      context: { token_issued_at: s.toISOString(), reported_object_id: null },
      truncated: false,
      objects,
    });
    const page = (id: string, value: string, edited = new Date().toISOString()) => ({
      id,
      last_edited_time: edited,
      archived: false,
      properties: { Status: { kind: "string", value } },
    });

    /** Runs the claimed job of `id` once and returns what a reader of `o` sees. */
    const decide = async (o: Org, id: string) => {
      const [job] = await claim(id);
      await run(job as VerificationJob);
      const got = await read(o, id);
      return { state: got?.state, verdict: got?.verdict, code: got?.code, failed: got?.failed, checks: got?.checks.length }; // prettier-ignore
    };
    /** A verification of `o` for PAGE.a, answered with `resp`, decided once. */
    const ask = async (o: Org, resp: unknown, s = since()) => {
      const v = await start(o, { object: PAGE.a, payload: notionPrepared(PAGE.a), since: s });
      answers.set(v, resp as Read);
      return { id: v, ...(await decide(o, v)) };
    };
    const NOW = () => new Date().toISOString();
    const everyRowOf = async (id: string) =>
      (
        await queryRows<{ j: string }>(
          pgx.admin,
          sql`select (to_jsonb(v)::text
        || coalesce((select jsonb_agg(to_jsonb(r))::text from verification_checks r where r.verification_id = v.id), '')
        || coalesce((select jsonb_agg(to_jsonb(e))::text from verification_events e where e.verification_id = v.id), '')
        || coalesce((select jsonb_agg(to_jsonb(j))::text from verification_jobs j where j.verification_id = v.id), '')) as j
        from verifications v where v.id = ${id}::uuid`,
        )
      )[0]?.j ?? "";

    it("a read of another object, of two of one id, or cut short is never VERIFIED, and an empty cut-short list is not NOT_FOUND", async () => {
      const [a, b] = await w.pair();
      const s = since();
      for (const o of [a, b]) {
        const good = page(PAGE.a, "Done", NOW());
        const cases: [string, Read, string][] = [
        ["other page", ok(s, [page(PAGE.b, "Done", NOW())]), "MISMATCH"],
        ["two of one id, match last", ok(s, [page(PAGE.a, "Todo", NOW()), good]), "UNVERIFIABLE"],
        ["two of one id, match first", ok(s, [good, page(PAGE.a, "Todo", NOW())]), "UNVERIFIABLE"],
        ["archived", ok(s, [{ ...good, archived: true }]), "MISMATCH"],
        ["cut short, empty", { ...ok(s, []), truncated: true } as unknown as Read, "UNVERIFIABLE"],
        ["cut short, other page", { ...ok(s, [page(PAGE.b, "Done", NOW())]), truncated: true } as unknown as Read, "UNVERIFIABLE"],
        ["cut short, the page", { ...ok(s, [good]), truncated: true } as unknown as Read, "UNVERIFIABLE"],
      ]; // prettier-ignore
        for (const [name, resp, verdict] of cases) {
          const r = await ask(o, resp, s);
          expect(r, `${name} (${o.org})`).toMatchObject({ state: "done", verdict });
          expect(r.verdict, name).not.toBe("VERIFIED");
        }
        expect((await ask(o, { ...ok(s, []), truncated: true }, s)).code).toBe("read_truncated");
      }
    });

    it("the age: a page edited two minutes before `since` (Notion rounds to the minute), or a token issued after it, is never VERIFIED (UNVERIFIABLE, failed set)", async () => {
      const [a, b] = await w.pair();
      for (const o of [a, b]) {
        const s = since();
        const early = await ask(
          o,
          ok(s, [page(PAGE.a, "Done", new Date(s.getTime() - 125_000).toISOString())]),
          s,
        );
        expect(early).toMatchObject({ verdict: "UNVERIFIABLE", code: "object_older_than_token", failed: "object_older_than_token" }); // prettier-ignore
        const late = await ask(o, { ...ok(s, [page(PAGE.a, "Done", NOW())]), context: { token_issued_at: new Date(Date.now() + 3_600_000).toISOString(), reported_object_id: null } }, s); // prettier-ignore
        expect(late).toMatchObject({ verdict: "UNVERIFIABLE", code: "object_older_than_token" });
        for (const edited of ["yesterday", "", "0", "2026-13-45T00:00:00Z"]) {
          const r = await ask(o, ok(s, [page(PAGE.a, "Done", edited)]), s);
          expect(r.verdict, `edited ${JSON.stringify(edited)}`).not.toBe("VERIFIED");
          expect(r.state).toBe("done");
        }
      }
    });

    it("an answer of the wrong shape is UNVERIFIABLE and recorded, never a crash and never VERIFIED", async () => {
      const [a, b] = await w.pair();
      const s = since();
      const shapes: [string, unknown][] = [
        ["no context", { result: "ok", truncated: false, objects: [page(PAGE.a, "Done", NOW())] }],
        ["objects not a list", { result: "ok", context: { token_issued_at: s.toISOString(), reported_object_id: null }, truncated: false, objects: "x" }], // prettier-ignore
        ["a null object", ok(s, [null])],
        ["an object that is a string", ok(s, ["x"])],
        ["only a result", { result: "ok" }],
        ["a string", "x"],
        ["null", null],
        ["a number", 7],
        ["an unknown result", { result: "maybe" }],
      ];
      for (const o of [a, b])
        for (const [name, resp] of shapes) {
          const r = await ask(o, resp, s);
          expect(r, name).toMatchObject({ state: "done", verdict: "UNVERIFIABLE" });
        }
    });

    it("the value must be the one claimed, exactly: a trailing space or another case is MISMATCH", async () => {
      const [a, b] = await w.pair();
      const s = since();
      for (const o of [a, b])
        for (const value of ["Done ", "done", "DONE", " Done", "Done\u200b", "Dоne"]) {
          const r = await ask(o, ok(s, [page(PAGE.a, value, NOW())]), s);
          expect(r, JSON.stringify(value)).toMatchObject({ verdict: "MISMATCH", code: "properties", failed: "properties" }); // prettier-ignore
        }
    });

    it("a port error code that is not a plain word is stored as `malformed`, and a read's own names do not make NOT_FOUND or PENDING", async () => {
      const [a, b] = await w.pair();
      for (const o of [a, b]) {
        for (const c of [5, null, "x\nVERIFIED", "A".repeat(500), "", "page_not_found "]) {
          const r = await ask(o, { result: "unavailable", code: c });
          expect(r, JSON.stringify(c)).toMatchObject({ state: "done", verdict: "UNVERIFIABLE", code: "malformed" }); // prettier-ignore
        }
        // the words that mean NOT_FOUND or PENDING count only when a read answered: a port error that
        // says them is UNVERIFIABLE
        for (const c of ["page_not_found", "item_not_found", "pending", "not_published"]) {
          const r = await ask(o, { result: "unavailable", code: c });
          expect(r, c).toMatchObject({ verdict: "UNVERIFIABLE", code: c });
        }
      }
    });

    it("nothing of the provider's answer beyond the judge's evidence is stored: a secret in a field, a header or an error is in no row", async () => {
      const [a, b] = await w.pair();
      const SECRET = {
        [a.org]: "sk-live-a1b2c3d4-secret-of-a",
        [b.org]: "sk-live-e5f6a7b8-secret-of-b",
      };
      const seenIds: string[] = [];
      for (const o of [a, b]) {
        const sec = SECRET[o.org] as string;
        const s = since();
        const dirty = (value: string) => ({
          ...page(PAGE.a, value, NOW()),
          authorization: `Bearer ${sec}`,
          url: `https://x.example/?key=${sec}`,
          nested: { deep: { token: sec } },
          properties: { Status: { kind: "string", value }, Secret: { kind: "string", value: sec } },
        });
        const good = await ask(
          o,
          { ...ok(s, [dirty("Done")]), headers: { authorization: sec }, token: sec },
          s,
        );
        expect(good.verdict).toBe("VERIFIED");
        const bad = await ask(o, ok(s, [dirty(`Todo ${sec}`)]), s);
        expect(bad.verdict).toBe("MISMATCH");
        seenIds.push(good.id, bad.id);
        // a port that throws with the secret in its message
        const vt = await start(o, { object: PAGE.a, payload: notionPrepared(PAGE.a), since: s });
        const [job] = await claim(vt);
        const throwing = { ...deps(), port: () => () => Promise.reject(new Error(`boom ${sec}`)) };
        await runVerificationJob(throwing, job as VerificationJob);
        expect(await read(o, vt)).toMatchObject({ verdict: "UNVERIFIABLE", code: "read_failed" });
        seenIds.push(vt);
      }
      for (const id of seenIds)
        for (const sec of Object.values(SECRET)) expect(await everyRowOf(id)).not.toContain(sec);
    });

    it("a job is decided once: running it again with another answer changes nothing", async () => {
      const [a] = await w.pair();
      const s = since();
      const r = await ask(a, ok(s, [page(PAGE.a, "Done", NOW())]), s);
      expect(r.verdict).toBe("VERIFIED");
      const before = await everyRowOf(r.id);
      answers.set(r.id, ok(s, [page(PAGE.a, "Todo", NOW())]));
      const [none] = await claimVerificationJobs(pgx.worker, 100, 60).then((js) => js.filter((j) => j.verificationId === r.id)); // prettier-ignore
      expect(none).toBeUndefined();
      expect(await everyRowOf(r.id)).toBe(before);
      expect((await read(a, r.id))?.verdict).toBe("VERIFIED");
    });
  },
);
