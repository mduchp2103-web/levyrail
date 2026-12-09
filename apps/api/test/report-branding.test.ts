// F3 §3 (docs/debut/f3-whitelabel-report-spec.md; docs/api-spec-v1.md §4.12a): `GET` and `PUT
// /v1/report/branding`. PGlite with all migrations for the real session and key checks; the store
// is a recording stand-in until the table of #963 lands. Two tenants (A, B); the org and the user
// come from the session only.
import { randomUUID } from "node:crypto";
import { ReportBranding, ReportBrandingResponse } from "@levyrail/contracts/api";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import type {
  BrandingStore,
  BrandingValue,
  StoredBranding,
} from "../src/routes/report-branding.js";
import { PEPPER, T0, setupActions } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const PATH = "/v1/report/branding";

/** One row per org and one event per `replace`, like the real table will do in one transaction. */
class RecordingStore implements BrandingStore {
  readonly rows = new Map<string, StoredBranding>();
  readonly events: { orgId: string; userId: string; value: BrandingValue }[] = [];
  tick = 0;
  read(orgId: string): Promise<StoredBranding | null> {
    return Promise.resolve(this.rows.get(orgId) ?? null);
  }
  replace(orgId: string, userId: string, value: BrandingValue): Promise<StoredBranding> {
    const row = { ...value, updatedAt: new Date(T0.getTime() + ++this.tick * 1000) };
    this.rows.set(orgId, row);
    this.events.push({ orgId, userId, value });
    return Promise.resolve(row);
  }
}

let t: Awaited<ReturnType<typeof setupActions>>;
let store: RecordingStore;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  t = await setupActions();
  store = new RecordingStore();
  app = createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    session: { sessionSecret: SECRET },
    now: () => T0,
    branding: store,
    logger: { error: () => undefined },
  });
});
afterEach(async () => {
  await t.client.close();
});

interface Person {
  cookie: string;
  csrf: string;
  userId: string;
}
/** A session of a new person of `org`, as the verify route leaves it. */
async function signIn(org: string, name: string): Promise<Person> {
  const [person, user, id] = [randomUUID(), randomUUID(), randomUUID()];
  const { secret, secretHash } = newSessionSecret();
  await t.db.execute(
    sql`insert into people (id, email) values (${person}::uuid, ${`${name}@example.com`})`,
  );
  await t.db.execute(
    sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, ${name}, ${person}::uuid)`,
  );
  await t.db.execute(sql`
    insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
           x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
  return {
    cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
    csrf: csrfToken(SECRET, id),
    userId: user,
  };
}

const get = (p: Person, query = "") =>
  app.request(`${PATH}${query}`, { method: "GET", headers: { Cookie: p.cookie } });
const put = (p: Person, body: unknown, headers: Record<string, string> = {}) =>
  app.request(PATH, {
    method: "PUT",
    headers: {
      Cookie: p.cookie,
      "X-CSRF-Token": p.csrf,
      "Content-Type": "application/json",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const code = async (r: Response) => ((await r.json()) as { code: string }).code;

const BRANDING = {
  display_name: "Acme Agency",
  logo_url: "https://cdn.acme.example/logo.png",
  accent_color: "#12ab34",
  footer_text: "Prepared by Acme.\nQuestions: hello@acme.example",
};

describe("who may call it", () => {
  it("nobody without a session, and a key is never enough", async () => {
    for (const method of ["GET", "PUT"]) {
      const r = await app.request(PATH, {
        method,
        headers: { "Content-Type": "application/json" },
        ...(method === "PUT" ? { body: JSON.stringify(BRANDING) } : {}),
      });
      expect([method, r.status]).toEqual([method, 401]);
    }
    const agent = await t.agentKey(t.A);
    const human = await t.humanKey(t.A);
    for (const [key, status, expected] of [
      [agent, 403, "wrong_principal_kind"],
      [human, 403, "session_required"],
    ] as const) {
      const r = await app.request(PATH, { headers: { Authorization: `Bearer ${key}` } });
      expect([r.status, await code(r)]).toEqual([status, expected]);
    }
    expect(store.events).toEqual([]);
  });

  it("a write needs the CSRF header", async () => {
    const ann = await signIn(t.A.org, "ann");
    const r = await app.request(PATH, {
      method: "PUT",
      headers: { Cookie: ann.cookie, "Content-Type": "application/json" },
      body: JSON.stringify(BRANDING),
    });
    expect([r.status, await code(r)]).toEqual([403, "csrf_failed"]);
    expect(store.events).toEqual([]);
  });

  it("is not registered when the store is not wired (the route stays planned)", async () => {
    const bare = createApp({
      db: t.db,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
    const ann = await signIn(t.A.org, "ann");
    const r = await bare.request(PATH, { headers: { Cookie: ann.cookie } });
    expect(r.status).toBe(404);
  });
});

describe("reading and replacing", () => {
  it("answers null before it was ever saved", async () => {
    const ann = await signIn(t.A.org, "ann");
    const r = await get(ann);
    expect(r.status).toBe(200);
    expect(ReportBrandingResponse.parse(await r.json())).toEqual({ branding: null });
  });

  it("stores what was sent, answers it with updated_at, and a GET reads it back", async () => {
    const ann = await signIn(t.A.org, "ann");
    const r = await put(ann, BRANDING);
    expect(r.status).toBe(200);
    const saved = ReportBranding.parse(await r.json());
    expect(saved).toMatchObject(BRANDING);
    expect(saved.updated_at).toBe(new Date(T0.getTime() + 1000).toISOString());
    const back = ReportBrandingResponse.parse(await (await get(ann)).json());
    expect(back.branding).toEqual(saved);
  });

  it("a PUT replaces the whole row: nulls clear the logo, the colour and the footer", async () => {
    const ann = await signIn(t.A.org, "ann");
    await put(ann, BRANDING);
    const r = await put(ann, {
      display_name: "Acme",
      logo_url: null,
      accent_color: null,
      footer_text: null,
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      display_name: "Acme",
      logo_url: null,
      accent_color: null,
      footer_text: null,
    });
    expect(store.rows.size).toBe(1);
  });

  it("stores the normalised text: NFC and LF (what the page shows)", async () => {
    const ann = await signIn(t.A.org, "ann");
    const r = await put(ann, {
      ...BRANDING,
      display_name: "Café Agency",
      footer_text: "line one\r\nline two",
    });
    expect(r.status).toBe(200);
    const saved = ReportBranding.parse(await r.json());
    expect(saved.display_name).toBe("Café Agency");
    expect(saved.footer_text).toBe("line one\nline two");
  });

  it("every PUT is one event by the person of the session, even when nothing changed", async () => {
    const ann = await signIn(t.A.org, "ann");
    await put(ann, BRANDING);
    await put(ann, BRANDING);
    expect(store.events.map((e) => [e.orgId, e.userId])).toEqual([
      [t.A.org, ann.userId],
      [t.A.org, ann.userId],
    ]);
  });

  it("an unknown query parameter on a read is refused", async () => {
    const ann = await signIn(t.A.org, "ann");
    const r = await get(ann, `?org_id=${t.B.org}`);
    expect([r.status, await code(r)]).toEqual([400, "validation_failed"]);
  });
});

describe("a refused body writes nothing", () => {
  const refused: [string, unknown][] = [
    ["not JSON", "{nope"],
    ["an unknown field (an org is never named)", { ...BRANDING, org_id: randomUUID() }],
    ["a missing field", { display_name: "Acme", logo_url: null, accent_color: null }],
    ["a blank name", { ...BRANDING, display_name: "   " }],
    ["a name with a line break", { ...BRANDING, display_name: "Acme\nAgency" }],
    ["a name over 80 characters", { ...BRANDING, display_name: "x".repeat(81) }],
    ["an http logo", { ...BRANDING, logo_url: "http://cdn.acme.example/logo.png" }],
    ["a logo with a fragment", { ...BRANDING, logo_url: "https://cdn.acme.example/l.png#x" }],
    ["a logo with a user name", { ...BRANDING, logo_url: "https://u:p@cdn.acme.example/l.png" }],
    ["an upper-case colour", { ...BRANDING, accent_color: "#12AB34" }],
    ["a footer with a tab", { ...BRANDING, footer_text: "a\tb" }],
    ["a footer over 300 characters", { ...BRANDING, footer_text: "x".repeat(301) }],
  ];
  for (const [name, body] of refused)
    it(`${name}: 400 validation_failed`, async () => {
      const ann = await signIn(t.A.org, "ann");
      const r = await put(ann, body);
      expect([r.status, await code(r)]).toEqual([400, "validation_failed"]);
      expect(store.events).toEqual([]);
    });

  it("a body over 8 KiB: 400 validation_failed", async () => {
    const ann = await signIn(t.A.org, "ann");
    const r = await put(ann, JSON.stringify({ ...BRANDING, footer_text: "x".repeat(9000) }));
    expect([r.status, await code(r)]).toEqual([400, "validation_failed"]);
    expect(store.events).toEqual([]);
  });
});

describe("two tenants", () => {
  it("A's branding is invisible to B, and B's write leaves A's row alone", async () => {
    const ann = await signIn(t.A.org, "ann");
    const bob = await signIn(t.B.org, "bob");
    await put(ann, BRANDING);
    const seenByB = ReportBrandingResponse.parse(await (await get(bob)).json());
    expect(seenByB.branding).toBeNull();
    await put(bob, { ...BRANDING, display_name: "Bob's Agency", logo_url: null });
    const a = ReportBrandingResponse.parse(await (await get(ann)).json());
    const b = ReportBrandingResponse.parse(await (await get(bob)).json());
    expect([a.branding?.display_name, b.branding?.display_name]).toEqual([
      "Acme Agency",
      "Bob's Agency",
    ]);
    expect(store.events.map((e) => e.orgId)).toEqual([t.A.org, t.B.org]);
  });
});
