// A one-off operator step: give a person who has never signed in a user of an existing org, so
// that their first Google, GitHub or e-mail sign-in opens that org (ADR-005 §2.2: in the beta a
// person has one user, the oldest). Used for the demo client, whose seeded users have no person.
// Run by a person on the environment it is for, never in CI:
//
//   MIGRATION_DATABASE_URL=… pnpm exec tsx packages/db/src/ops/link-person.ts <org-uuid>  < address-on-stdin
//
// The address is read from stdin only, so it is in no argv or shell history, and nothing printed
// ever contains it. `users` is append-only (0013, 0109) and only the owner sets `person_id`
// (0027), so this is an INSERT of a new user by the owner, never a change of an existing one.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Db } from "../db.js";
import * as schema from "../schema.js";
import { createPinnedPool } from "../session-settings.js";

/** A refusal before anything is written. Its message is fixed text: never a value. */
export class LinkUsageError extends Error {
  override readonly name = "LinkUsageError";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** As the API's `normalizeEmail` (apps/api/src/auth/identity.ts), so sign-in finds the person. */
export function normalizeAddress(raw: string): string {
  const email = raw.normalize("NFC").trim().toLowerCase().normalize("NFC");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || Buffer.byteLength(email) > 254)
    throw new LinkUsageError("the address on stdin is not one e-mail address");
  return email;
}

export interface LinkedPerson {
  readonly userId: string;
  readonly orgId: string;
}

type Rows<T> = { rows: T[] };
async function rows<T>(db: Db, q: ReturnType<typeof sql>): Promise<T[]> {
  const result: unknown = await db.execute(q);
  return (result as Rows<T>).rows;
}

/**
 * Creates the person of `address` and a new user of `orgId` for them, in one transaction of the
 * owner's connection. Refuses (`LinkUsageError`, nothing written) when the address already
 * belongs to a person (their oldest user would stay theirs) or the org is unknown, erased or
 * locked. The person is new, so this user is their only one: sign-in opens `orgId`.
 */
export async function linkPerson(
  owner: Db,
  orgId: string,
  address: string,
  displayName = "Demo approver",
): Promise<LinkedPerson> {
  if (!UUID.test(orgId)) throw new LinkUsageError("the org id must be a lower-case uuid");
  const email = normalizeAddress(address);
  return owner.transaction(async (tx) => {
    // The org row is locked so a concurrent erasure or lock waits for this transaction.
    const [org] = await rows<{ erased: boolean; locked: boolean }>(
      tx,
      sql`select exists (select 1 from org_content_erasures e where e.org_id = o.id) as erased,
                 org_locked(o.id) as locked
          from organizations o where o.id = ${orgId}::uuid for no key update`,
    );
    if (org === undefined) throw new LinkUsageError("no such org");
    if (org.erased || org.locked) throw new LinkUsageError("the org is erased or locked");
    const known = await rows<{ id: string }>(
      tx,
      sql`select id from people where email = ${email} for update`,
    );
    if (known.length > 0)
      throw new LinkUsageError(
        "this address already belongs to a person: use an address that has never signed in",
      );
    const [person] = await rows<{ id: string }>(
      tx,
      sql`insert into people (id, email) values (gen_random_uuid(), ${email}) returning id`,
    );
    const [user] = await rows<{ id: string }>(
      tx,
      sql`insert into users (id, org_id, display_name, person_id)
          values (gen_random_uuid(), ${orgId}::uuid, ${displayName}, ${person?.id ?? null}::uuid)
          returning id`,
    );
    return { userId: user?.id ?? "", orgId };
  });
}

export interface LinkCliIo {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin: () => Promise<string>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Tests give their own connection; otherwise one is opened on MIGRATION_DATABASE_URL. */
  readonly owner?: Db;
}

export const NOT_LINKED =
  "not linked: database error (if the connection was lost while committing, the outcome is unknown: check before running again)";

const USAGE = "usage: link-person.ts <org-uuid>  (the e-mail address on stdin)";

/** 0 linked; 2 usage or refusal; 1 database. Prints no address, ever. */
export async function runLinkCli(io: LinkCliIo): Promise<number> {
  if (io.argv.length !== 1) {
    io.err(io.argv.length > 1 ? `${USAGE}; the address is never an argument` : USAGE);
    return 2;
  }
  const url = io.env.MIGRATION_DATABASE_URL;
  if (io.owner === undefined && (url === undefined || url === "")) {
    io.err("MIGRATION_DATABASE_URL is required (only the owner may give a person a user)");
    return 2;
  }
  let pool: ReturnType<typeof createPinnedPool> | null = null;
  try {
    const address = await io.stdin();
    pool = io.owner === undefined ? createPinnedPool({ connectionString: url, max: 1 }) : null;
    pool?.on("error", () => undefined);
    const owner = io.owner ?? drizzle(pool as NonNullable<typeof pool>, { schema });
    const linked = await linkPerson(owner, io.argv[0] ?? "", address);
    io.out(`linked user=${linked.userId} org=${linked.orgId}`);
    return 0;
  } catch (e) {
    if (e instanceof LinkUsageError) {
      io.err(e.message);
      return 2;
    }
    // A database error can quote the address: only fixed text is printed.
    io.err(NOT_LINKED);
    return 1;
  } finally {
    await pool?.end().catch(() => undefined);
  }
}

/** True when this file is the program run (also through a symlink or a path with spaces). */
const isMain = (): boolean => {
  const arg = process.argv[1];
  if (arg === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(arg)).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  process.exitCode = await runLinkCli({
    argv: process.argv.slice(2),
    env: process.env,
    stdin: async () => {
      const chunks: Buffer[] = [];
      for await (const c of process.stdin)
        chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
      return Buffer.concat(chunks).toString("utf8");
    },
    out: (l) => {
      console.log(l);
    },
    err: (l) => {
      console.error(l);
    },
  });
}
