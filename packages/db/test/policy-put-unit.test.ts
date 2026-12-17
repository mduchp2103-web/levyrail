// AC-V12 (ADR-026 §2.5): a serialization failure or a deadlock is never answered as a conflict.
// The database is faked: only the insert's failure matters, and what the function does with it.
import { expect, it } from "vitest";
import { type Db, PolicyVersionConflict, insertPolicyVersionIf } from "../src/index.js";

const fake = (insert: () => Promise<unknown[]>): Db =>
  ({ insert: () => ({ values: () => ({ returning: insert }) }) }) as unknown as Db;
const input = {
  orgId: "00000000-0000-4000-8000-000000000001",
  document: {},
  documentHash: "0".repeat(64),
  createdByUserId: "00000000-0000-4000-8000-000000000002",
};

for (const code of ["40001", "40P01"]) {
  it(`a ${code} error of the insert is passed on as it is, never as a conflict`, async () => {
    const e = Object.assign(new Error("could not serialize"), { code });
    const r = insertPolicyVersionIf(
      fake(() => Promise.reject(e)),
      { ...input, ifVersion: 3 },
    );
    await expect(r).rejects.toBe(e);
    await expect(r).rejects.not.toBeInstanceOf(PolicyVersionConflict);
  });
}

it("a stamped version one above the named one is stored, any other is a conflict", async () => {
  const row = (version: number) => [{ id: "x", version, ...input }];
  await expect(
    insertPolicyVersionIf(
      fake(() => Promise.resolve(row(4))),
      { ...input, ifVersion: 3 },
    ),
  ).resolves.toMatchObject({ version: 4 });
  await expect(
    insertPolicyVersionIf(
      fake(() => Promise.resolve(row(4))),
      { ...input, ifVersion: 2 },
    ),
  ).rejects.toBeInstanceOf(PolicyVersionConflict);
  await expect(
    insertPolicyVersionIf(
      fake(() => Promise.resolve(row(1))),
      { ...input, ifVersion: null },
    ),
  ).resolves.toMatchObject({ version: 1 });
  await expect(
    insertPolicyVersionIf(
      fake(() => Promise.resolve(row(2))),
      { ...input, ifVersion: null },
    ),
  ).rejects.toBeInstanceOf(PolicyVersionConflict);
});

it("a version that is not an integer of 1 or more, or null, is refused before anything is written", async () => {
  for (const v of [0, -1, 1.5, Number.NaN]) {
    const r = insertPolicyVersionIf(
      fake(() => Promise.reject(new Error("must not be called"))),
      { ...input, ifVersion: v },
    );
    await expect(r).rejects.toBeInstanceOf(RangeError);
  }
});
