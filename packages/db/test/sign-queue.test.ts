// The boolean answers of the signing queues: a missing or strange one is an error, never a "no".
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { type Db, latestEvidencePack } from "../src/index.js";
import { signFlag } from "../src/sign-queue.js";

const answering = (rows: readonly object[]) => ({ execute: () => Promise.resolve({ rows }) }) as unknown as Db; // prettier-ignore
const ask = (rows: readonly object[]) => signFlag(answering(rows), "release_job", sql`select 1`);

it("takes true and false as they are", async () => {
  expect([await ask([{ ok: true }]), await ask([{ ok: false }])]).toEqual([true, false]);
});

it.each([[[]], [[{}]], [[{ ok: null }]], [[{ ok: "t" }]], [[{ ok: 1 }]]])(
  "refuses %j",
  async (rows) => {
    await expect(ask(rows)).rejects.toThrow("release_job: unexpected answer");
  },
);

it("a stored list whose summary was erased is read without one", async () => {
  const bytes = Buffer.from("{}");
  const row = { manifest: bytes, summary_pdf: null, kid: "k", payload: bytes, signature: bytes, signed_at: new Date(0), pending: false }; // prettier-ignore
  const read = (summary: Buffer | null) =>
    latestEvidencePack(answering([{ ...row, summary_pdf: summary }]), { kind: "action", receiptId: "00000000-0000-7000-8000-000000000001", audience: "private" }); // prettier-ignore
  expect((await read(null))?.summaryPdf).toBeNull();
  expect((await read(bytes))?.summaryPdf).toEqual(bytes);
});
