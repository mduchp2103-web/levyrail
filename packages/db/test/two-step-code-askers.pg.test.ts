// REAL POSTGRES: the customers' second sign-in step beside one code for each asker (ADR-005b §9). Two
// people on two networks may each hold a live code of one address. Red while the first step of a code
// still updates "the" one code of the address: the owner's right code is then an error, not a session.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => randomBytes(32).toString("hex");

describePg(
  "a sign-in code of each asker, with the second step's first step (real Postgres)",
  () => {
    let pgx: FreshPostgres;
    beforeAll(async () => {
      pgx = await freshPostgres();
      // Only until the migration of the codes per asker is on the branch: ASKER_SQL names its file.
      const file = process.env["ASKER_SQL"];
      if (file !== undefined) await pgx.adminPool.query(readFileSync(file, "utf8"));
    });
    afterAll(async () => {
      await pgx.close();
    });

    const ask = (email: string, ip: string, code: string) =>
      queryRows(
        pgx.admin,
        sql`select create_magic_link(${email}, ${fresh()}, ${hash(ip)}, interval '15 minutes', 3, decode(${hash(code)}, 'hex'))`,
      );
    const type = (email: string, code: string) =>
      queryRows<{ session_id: string | null }>(
        pgx.admin,
        sql`select session_id from verify_sign_in_code_first_step(${email}, decode(${hash(code)}, 'hex'), ${hash(email)},
            ${fresh()}, ${hash("own")}, interval '1 hour', 1000, 5000000, 'USD', ${fresh()}, ${fresh()})`,
      );

    it.each(["one@example.com", "two@example.com"])(
      "%s: a stranger's request leaves the owner's code usable",
      async (email) => {
        await ask(email, `own-${email}`, "111111");
        await ask(email, `stranger-${email}`, "222222");
        expect((await type(email, "999999")).length).toBe(0);
        expect((await type(email, "111111"))[0]?.session_id).toEqual(expect.any(String));
      },
    );
  },
);
