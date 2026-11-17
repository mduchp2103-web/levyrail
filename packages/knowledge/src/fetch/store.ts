import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const sha256 = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

export interface SnapshotMeta {
  source_id: string;
  fetched_at: string;
  url: string;
  final_url: string;
  http_status: number;
  content_type: string;
  raw_sha256: string;
  text_sha256: string;
  /** Paths relative to the store root. */
  raw_path: string;
  text_path: string;
}

export interface FetchAttempt {
  source_id: string;
  at: string;
  ok: boolean;
  error?: string;
}

export interface NewSnapshot {
  source_id: string;
  fetched_at: string;
  url: string;
  final_url: string;
  http_status: number;
  content_type: string;
  raw: Buffer;
  text: string;
}

/** Where snapshots live. Implementations must be append-only: nothing is ever overwritten. */
export interface SnapshotStore {
  save(snapshot: NewSnapshot): Promise<SnapshotMeta>;
  list(sourceId: string): Promise<SnapshotMeta[]>;
  latest(sourceId: string): Promise<SnapshotMeta | undefined>;
  readText(meta: SnapshotMeta): Promise<string>;
  recordAttempt(attempt: FetchAttempt): Promise<void>;
  attempts(sourceId: string): Promise<FetchAttempt[]>;
  recordChange(event: unknown): Promise<void>;
}

async function readJsonl<T>(file: string): Promise<T[]> {
  try {
    const text = await readFile(file, "utf8");
    return text
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as T);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/**
 * Local-disk store under `.knowledge-data/`:
 *  - blobs/<sha256>.raw and .txt are content-addressed and written with the `wx` flag
 *    (an existing blob already holds exactly these bytes, so it is never rewritten);
 *  - snapshots/, attempts/ and changes.jsonl are append-only JSON lines.
 */
export class FsSnapshotStore implements SnapshotStore {
  constructor(readonly root: string) {}

  private async writeBlob(name: string, data: Buffer | string): Promise<string> {
    const rel = join("blobs", name);
    await mkdir(join(this.root, "blobs"), { recursive: true });
    try {
      await writeFile(join(this.root, rel), data, { flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    return rel;
  }

  private async append(rel: string, record: unknown): Promise<void> {
    const file = join(this.root, rel);
    await mkdir(join(file, ".."), { recursive: true });
    await appendFile(file, `${JSON.stringify(record)}\n`);
  }

  async save(s: NewSnapshot): Promise<SnapshotMeta> {
    const rawSha = sha256(s.raw);
    const textSha = sha256(s.text);
    const meta: SnapshotMeta = {
      source_id: s.source_id,
      fetched_at: s.fetched_at,
      url: s.url,
      final_url: s.final_url,
      http_status: s.http_status,
      content_type: s.content_type,
      raw_sha256: rawSha,
      text_sha256: textSha,
      raw_path: await this.writeBlob(`${rawSha}.raw`, s.raw),
      text_path: await this.writeBlob(`${textSha}.txt`, s.text),
    };
    await this.append(join("snapshots", `${s.source_id}.jsonl`), meta);
    return meta;
  }

  list(sourceId: string): Promise<SnapshotMeta[]> {
    return readJsonl<SnapshotMeta>(join(this.root, "snapshots", `${sourceId}.jsonl`));
  }

  async latest(sourceId: string): Promise<SnapshotMeta | undefined> {
    return (await this.list(sourceId)).at(-1);
  }

  readText(meta: SnapshotMeta): Promise<string> {
    return readFile(join(this.root, meta.text_path), "utf8");
  }

  recordAttempt(attempt: FetchAttempt): Promise<void> {
    return this.append(join("attempts", `${attempt.source_id}.jsonl`), attempt);
  }

  attempts(sourceId: string): Promise<FetchAttempt[]> {
    return readJsonl<FetchAttempt>(join(this.root, "attempts", `${sourceId}.jsonl`));
  }

  recordChange(event: unknown): Promise<void> {
    return this.append("changes.jsonl", event);
  }
}
