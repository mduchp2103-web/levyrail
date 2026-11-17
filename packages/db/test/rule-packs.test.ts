import { beforeAll, describe, expect, it } from "vitest";
import { type Db, getActiveRulePack, rulePacks } from "../src/index.js";
import { freshPglite, sha } from "./pglite.js";

let db: Db;
const d = (s: string) => new Date(s);

beforeAll(async () => {
  ({ db } = await freshPglite());
  const base = { jurisdictionCode: "PL", content: {}, contentHash: sha("c") };
  await db.insert(rulePacks).values([
    // v1: in force from 2025-01-01, known since 2024-12-01
    {
      ...base,
      version: "v1",
      status: "active",
      validFrom: d("2025-01-01T00:00:00Z"),
      recordedAt: d("2024-12-01T00:00:00Z"),
    },
    // v2: in force from 2026-01-01, but only recorded on 2026-03-01 (retroactive)
    {
      ...base,
      version: "v2",
      status: "active",
      validFrom: d("2026-01-01T00:00:00Z"),
      recordedAt: d("2026-03-01T00:00:00Z"),
    },
    // v3 draft: never selected
    {
      ...base,
      version: "v3",
      status: "draft",
      validFrom: d("2026-06-01T00:00:00Z"),
      recordedAt: d("2026-05-01T00:00:00Z"),
    },
    // DE: closed validity window
    {
      ...base,
      jurisdictionCode: "DE",
      version: "v1",
      status: "retired",
      validFrom: d("2025-01-01T00:00:00Z"),
      validTo: d("2026-01-01T00:00:00Z"),
      recordedAt: d("2024-12-01T00:00:00Z"),
    },
  ]);
});

const version = async (j: string, at: string, asOf?: string) =>
  (await getActiveRulePack(db, j, d(at), asOf === undefined ? undefined : d(asOf)))?.version;

describe("getActiveRulePack", () => {
  it("picks by validity time", async () => {
    expect(await version("PL", "2025-06-01T00:00:00Z")).toBe("v1");
    expect(await version("PL", "2026-02-01T00:00:00Z")).toBe("v2");
    expect(await version("PL", "2024-06-01T00:00:00Z")).toBeUndefined();
  });

  it("respects what was known at asOfRecorded (retroactive v2)", async () => {
    // On 2026-02-15 we did not yet know about v2, so v1 applied to February.
    expect(await version("PL", "2026-02-01T00:00:00Z", "2026-02-15T00:00:00Z")).toBe("v1");
    // From 2026-03-01 on, we know v2 has applied since January.
    expect(await version("PL", "2026-02-01T00:00:00Z", "2026-03-01T00:00:00Z")).toBe("v2");
    // Before v1 was recorded nothing was known.
    expect(await version("PL", "2025-06-01T00:00:00Z", "2024-11-01T00:00:00Z")).toBeUndefined();
  });

  it("ignores drafts and respects valid_to", async () => {
    expect(await version("PL", "2026-07-01T00:00:00Z")).toBe("v2");
    expect(await version("DE", "2025-12-31T23:59:59Z")).toBe("v1");
    expect(await version("DE", "2026-01-01T00:00:00Z")).toBeUndefined();
  });
});
