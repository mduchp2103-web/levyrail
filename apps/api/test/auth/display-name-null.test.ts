// #441 (C3, before api-v1-freeze): a user with no name is `null` in every answer of C2's routes,
// not "". The contract has `string | null` since #441; the column is NOT NULL, so "no name" is the
// empty (or blank) string. PGlite, the full `createApp`; two tenants: a user with a name and one
// without, each seen through the session, the key list and the verify answer.
import { randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { SessionResponse, VerifyResponse } from "@levyrail/contracts/api";
import { type Db, createApiKey, createMagicLink } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createOrg } from "../../../../packages/db/test/fixtures.js";
import { freshPglite } from "../../../../packages/db/test/pglite.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../../src/auth/session-cookie.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import {
  keyedHash,
  newToken,
  nameOrNull,
  normalizeEmail,
  tokenHash,
} from "../../src/auth/identity.js";
import { createApp } from "../../src/index.js";
import { awaitSafeWindow } from "./window-guard.js";

const SECRET = "s".repeat(40);
const KEY = "k".repeat(32);
let client: PGlite;
let db: Db;
beforeEach(async () => {
  await awaitSafeWindow();
  ({ client, db } = await freshPglite());
});
afterEach(async () => {
  await client.close();
});

const app = (ip = "203.0.113.7") =>
  createApp({
    db,
    apiKey: { pepper: "p".repeat(40) },
    session: { sessionSecret: SECRET },
    auth: {
      authDb: db,
      limitDb: db,
      humanCheck: fakeHumanCheck(),
      emailSender: new FakeEmailSender(),
      ipHashKey: KEY,
      appOrigin: "https://app.example.com",
      verify: { signupsPerIpDay: 5, freeBudgetMicros: 5_000_000n },
      socketAddress: () => ip,
    },
  });
async function issue(email: string): Promise<string> {
  const token = newToken();
  const hash = tokenHash(token);
  const address = normalizeEmail(email);
  if (hash === null || address === null) throw new Error("no hash");
  expect(
    await createMagicLink(db, {
      email: address,
      tokenHash: hash,
      ipHmac: keyedHash(KEY, "ip", "198.51.100.1"),
      ttlSeconds: 900,
      maxLive: 3,
    }),
  ).toBe(true);
  return token;
}
const verify = (a: ReturnType<typeof app>, token: string) =>
  a.request("/v1/auth/magic-link/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
interface Signed {
  cookie: string;
  csrf: string;
  user: string;
  org: string;
}
/** A person, a user of `org` named `name` (maybe ""), and a live session, as the verify route leaves them. */
async function signedIn(org: string, email: string, name: string): Promise<Signed> {
  const person = randomUUID();
  const user = randomUUID();
  const id = randomUUID();
  const { secret, secretHash } = newSessionSecret();
  await db.execute(sql`insert into people (id, email) values (${person}::uuid, ${email})`);
  await db.execute(
    sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, ${name}, ${person}::uuid)`,
  );
  await db.execute(sql`
    insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
           x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
  return {
    cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
    csrf: csrfToken(SECRET, id),
    user,
    org,
  };
}

describe("display_name is null for a user with no name (#441)", () => {
  it("nameOrNull: a name stays, empty and blank become null", () => {
    expect(nameOrNull("Ann")).toBe("Ann");
    expect(nameOrNull(" Ann ")).toBe(" Ann ");
    expect(nameOrNull("")).toBeNull();
    expect(nameOrNull("   ")).toBeNull();
    expect(nameOrNull("\u00a0")).toBeNull(); // no-break space
    expect(nameOrNull("\u200b")).toBeNull(); // zero width space
    expect(nameOrNull("\u3164")).toBeNull(); // Hangul filler
    expect(nameOrNull("\u2800")).toBeNull(); // braille blank
    expect(nameOrNull("An\u0000n")).toBeNull(); // a control character
    expect(nameOrNull("\u202eAnn")).toBeNull(); // a bidi override hides the real order
    expect(nameOrNull("Zoë O'Brien-Smith")).toBe("Zoë O'Brien-Smith");
    expect(nameOrNull(null)).toBeNull();
    expect(nameOrNull(undefined)).toBeNull();
  });

  it("the session, the human key list and a second sign-in say null for the unnamed user and the name for the named one", async () => {
    const orgA = await createOrg(db, "Org A");
    const orgB = await createOrg(db, "Org B");
    const ann = await signedIn(orgA, "ann@example.com", ""); // no name
    const bob = await signedIn(orgB, "bob@example.com", "Bob");
    const a = app();

    // The session route.
    const seen = async (s: Signed) =>
      SessionResponse.parse(
        await (await a.request("/v1/session", { headers: { Cookie: s.cookie } })).json(),
      );
    expect((await seen(ann)).user.display_name).toBeNull();
    expect((await seen(bob)).user.display_name).toBe("Bob");

    // A human key of each (made by a script, as the harness does): the list of its own org.
    for (const s of [ann, bob])
      await createApiKey(db, s.org, ["actions:read", "approvals:decide"], {
        pepper: "p".repeat(40),
        userId: s.user,
      });
    const names = async (s: Signed) =>
      (
        (await (
          await a.request("/v1/api-keys", { headers: { Cookie: s.cookie, "X-CSRF-Token": s.csrf } })
        ).json()) as { data: { user?: { display_name: string | null } }[] }
      ).data.map((k) => k.user?.display_name);
    expect(await names(ann)).toEqual([null]);
    expect(await names(bob)).toEqual(["Bob"]);

    // Signing in again as the known, unnamed person: the verify answer says null too.
    const again = await verify(app(), await issue("ann@example.com"));
    expect(again.status).toBe(200);
    expect(VerifyResponse.parse(await again.json()).user.display_name).toBeNull();
  });
});
