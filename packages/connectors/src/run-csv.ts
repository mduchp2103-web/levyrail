import { readFile } from "node:fs/promises";
import type { Db } from "@levyrail/db";
import { genericCsvConnector } from "./generic/connector.js";
import { ingest } from "./ingest.js";
import { formatReport, summarize } from "./summary.js";
import { BatchError, type IngestResult } from "./types.js";

export interface CsvRun {
  readonly report: string;
  readonly results: readonly IngestResult[];
  /** 0 all stored, 1 some rows invalid or in conflict, 2 the file itself is unusable. */
  readonly exitCode: 0 | 1 | 2;
}

export async function ingestCsvFile(db: Db, orgId: string, path: string): Promise<CsvRun> {
  const text = await readFile(path, "utf8");
  try {
    const results = await ingest(db, orgId, genericCsvConnector, text);
    const s = summarize(results);
    return { report: formatReport(results), results, exitCode: s.invalid + s.conflict > 0 ? 1 : 0 };
  } catch (e) {
    if (e instanceof BatchError) return { report: e.message, results: [], exitCode: 2 };
    throw e;
  }
}
