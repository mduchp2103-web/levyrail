// The evidence pack of an action receipt over HTTP, against a running stack, two tenants
// (ADR-034 §4.1 and §4.2, ADR-005 §2.11, hard rule 2). A customer downloads the
// pack of their own VERIFIED action with an agent key and checks it off-line against the issuer's
// published keys; another tenant gets the generic 404; after publication anyone with the link
// downloads the public pack, which holds nothing of the tenant; after a withdrawal the link is dead.
//
// Runs only with E2E_BASE_URL, E2E_OUTBOX_SECRET, E2E_VERIFY_URL, E2E_DATABASE_URL (a local
// throwaway database; see public-receipt-attack.test.ts for why a read is moved to `public`) and
// E2E_PACK=1; otherwise it is skipped. The stack must have receipt signing on.
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { verifyEvidencePack } from "../../packages/sdk-ts/src/index.js";
import { json } from "./client.js";
import { agentKey, outboxSecret, runAction, signUp, stack, target, waitFor } from "./support.js";
import type { Session } from "./support.js";

const verifyUrl = process.env.E2E_VERIFY_URL ?? "";
const verifyText = process.env.E2E_VERIFY_TEXT ?? "";
const dbUrl = process.env.E2E_DATABASE_URL ?? "";
const enabled =
  target !== null &&
  outboxSecret !== "" &&
  verifyUrl !== "" &&
  dbUrl !== "" &&
  process.env.E2E_PACK === "1";
const describePack = describe.skipIf(!enabled);

const run = Math.random().toString(36).slice(2, 10);
const NO_SUCH_ACTION = "0190f5d2-0000-7000-8000-00000000e2e2";
const NO_SUCH_PUBLIC = "A".repeat(22);

interface Tenant {
  session: Session;
  email: string;
  key: string;
  id: string;
}
const t: {
  a?: Tenant;
  b?: Tenant;
  jwks?: unknown;
  issuer?: string;
  publicId?: string;
  withheld?: string[];
} = {};
const need = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("an earlier step did not run");
  return v;
};

const LOCAL = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
/** Moves the action's stored reads to `public`, in a database on this machine only. */
const makePublic = (id: string): void => {
  if (!LOCAL.has(new URL(dbUrl).hostname))
    throw new Error("E2E_DATABASE_URL is not on this machine");
  const key = id.replace(/[^0-9a-f-]/g, "");
  execFileSync(
    "psql",
    [
      dbUrl,
      "-qAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      "begin",
      "-c",
      "set local session_replication_role = replica",
      "-c",
      `update verification_results set address_class = 'public' where action_id = '${key}'`,
      "-c",
      "commit",
    ],
    { encoding: "utf8" },
  );
};

/** Every file of a ZIP as text, `path<TAB>content`, read with Python's own unzipper (not the SDK's). */
const filesOf = (zip: Uint8Array): Map<string, string> => {
  const out = execFileSync(
    "python3",
    [
      "-I",
      "-c",
      "import sys,zipfile,io,json;z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()));" +
        "print(json.dumps({n:z.read(n).decode('latin-1') for n in z.namelist()}))",
    ],
    { input: Buffer.from(zip), maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
  );
  return new Map(Object.entries(JSON.parse(out) as Record<string, string>));
};

/** A GET whose body is kept as bytes (the client's `text` would damage a ZIP); no redirect is followed. */
const download = async (path: string, bearer?: string, cookie?: string) => {
  const r = await fetch(new URL(path, stack().baseUrl), {
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
    headers: {
      ...(bearer === undefined ? {} : { Authorization: `Bearer ${bearer}` }),
      ...(cookie === undefined ? {} : { Cookie: cookie }),
    },
  });
  const body = new Uint8Array(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, body, text: new TextDecoder().decode(body) };
};

describePack("the evidence pack of an action receipt, two tenants", () => {
  it("A and B each run an action to VERIFIED; the issuer's keys are fetched live", async () => {
    for (const name of ["a", "b"] as const) {
      const email = `e2e-pack-${name}-${run}@example.com`;
      const session = await signUp(email);
      const key = await agentKey(session);
      const flow = await runAction(
        session,
        key,
        `pack-${name}-${run}`,
        verifyUrl,
        verifyText || undefined,
      );
      await waitFor("verification", async () => {
        const r = await stack().request(`/v1/actions/${flow.id}`, { bearer: key });
        const s = json(r) as { status: { verification: string } };
        return s.status.verification === "NOT_CHECKED" ? undefined : s.status.verification;
      });
      t[name] = { session, email, key, id: flow.id };
    }
    const keys = await stack().request("/.well-known/levyrail-receipt-keys.json");
    expect(keys.status).toBe(200);
    t.jwks = json(keys);
    t.issuer = (t.jwks as { issuer: string }).issuer;
  });

  it("A downloads the pack with an agent key: a ZIP that verifies off-line, of A's receipt only", async () => {
    const a = need(t.a);
    const b = need(t.b);
    const verdict = await waitFor("a valid pack", async () => {
      const r = await download(`/v1/actions/${a.id}/evidence-pack`, a.key);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("application/zip");
      const v = await verifyEvidencePack(r.body, t.jwks, {
        expectedKind: "action",
        expectedReceiptId: a.id,
        expectedIssuer: need(t.issuer),
      });
      return v.result === "valid" ? { v, body: r.body } : undefined;
    });
    // An agent key is not a person of approver rank: the list is the withheld one (ADR-034 §4.1).
    expect(verdict.v.audience).toBe("private_withheld");
    const files = filesOf(verdict.body);
    t.withheld = [...files.keys()].sort();
    expect(files.has("manifest.json")).toBe(true);
    const all = [...files.values()].join("\n");
    expect(all).toContain(a.id);
    // Nothing of the other tenant: not its action, its address, its org, nor its key.
    for (const secret of [b.id, b.email, b.session.org, b.key]) expect(all).not.toContain(secret);
    // The pack of A's action does not verify as B's action (the receipt id is expected, not read).
    const wrong = await verifyEvidencePack(verdict.body, t.jwks, {
      expectedKind: "action",
      expectedReceiptId: b.id,
      expectedIssuer: need(t.issuer),
    });
    expect(wrong.result).not.toBe("valid");
  });

  it("A's signed-in approver downloads the full private pack; a human API key gets the withheld one", async () => {
    const a = need(t.a);
    const v = await waitFor("a valid private pack", async () => {
      const r = await download(`/v1/actions/${a.id}/evidence-pack`, undefined, a.session.cookie);
      expect(r.status).toBe(200);
      const verdict = await verifyEvidencePack(r.body, t.jwks, {
        expectedKind: "action",
        expectedReceiptId: a.id,
        expectedIssuer: need(t.issuer),
      });
      return verdict.result === "valid" ? { verdict, body: r.body } : undefined;
    });
    expect(v.verdict.audience).toBe("private");
    const names = [...filesOf(v.body).keys()].sort();
    const withheld = need(t.withheld);
    // A plain http.request action has no `snapshot/` file: the two lists name the same files and
    // differ in their signed audience only.
    expect(names).toEqual(withheld);
    // A human API key has a key id: it is not a session, so it gets the withheld list (ADR-034 §4.1).
    const made = await stack().request("/v1/api-keys", {
      session: a.session,
      body: { kind: "human" },
    });
    expect(made.status).toBe(201);
    const human = (json(made) as { key: string }).key;
    const viaKey = await download(`/v1/actions/${a.id}/evidence-pack`, human);
    expect(viaKey.status).toBe(200);
    const kv = await verifyEvidencePack(viaKey.body, t.jwks, {
      expectedKind: "action",
      expectedReceiptId: a.id,
      expectedIssuer: need(t.issuer),
    });
    expect(kv.audience).toBe("private_withheld");
    expect([...filesOf(viaKey.body).keys()].sort()).toEqual(withheld);
  });

  it("B, no key and a wrong key get the generic 404 or 401, the same as for an unknown id", async () => {
    const a = need(t.a);
    const b = need(t.b);
    const unknown = await download(`/v1/actions/${NO_SUCH_ACTION}/evidence-pack`, b.key);
    expect(unknown.status).toBe(404);
    const foreign = await download(`/v1/actions/${a.id}/evidence-pack`, b.key);
    expect(foreign.status).toBe(404);
    expect(foreign.text).toBe(unknown.text.replaceAll(NO_SUCH_ACTION, a.id));
    expect((await download(`/v1/actions/${a.id}/evidence-pack`)).status).toBe(401);
    expect((await download(`/v1/actions/${a.id}/evidence-pack`, "lr_e2e_no_such_key")).status).toBe(
      401,
    );
    // and the mirror
    expect((await download(`/v1/actions/${b.id}/evidence-pack`, a.key)).status).toBe(404);
  });

  it("A publishes: the public pack needs no credential, verifies as public, and holds nothing of A", async () => {
    const a = need(t.a);
    const b = need(t.b);
    makePublic(a.id);
    const published = await stack().request(`/v1/actions/${a.id}/publication`, {
      session: { cookie: a.session.cookie, csrf: a.session.csrf },
      body: { public: true },
    });
    expect(published.status).toBe(200);
    const publicId = (json(published) as { public_id: string }).public_id;
    expect(publicId).toHaveLength(22);
    t.publicId = publicId;
    const body = await waitFor("a valid public pack", async () => {
      const r = await download(`/public/receipts/${publicId}/evidence-pack`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("application/zip");
      const v = await verifyEvidencePack(r.body, t.jwks, {
        expectedKind: "action",
        expectedReceiptId: a.id,
        expectedIssuer: need(t.issuer),
      });
      return v.result === "valid" && v.audience === "public" ? r.body : undefined;
    });
    const all = [...filesOf(body).values()].join("\n");
    // The public pack is for a stranger: no person, no org, no agent key, nothing of B.
    for (const secret of [a.email, a.session.org, a.key, b.id, b.email, b.session.org, b.key])
      expect(all).not.toContain(secret);
    expect(body.length).toBeGreaterThan(0);
  });

  it("a withdrawal kills the link at once; an unknown public id answers the same", async () => {
    const a = need(t.a);
    const b = need(t.b);
    const publicId = need(t.publicId);
    const foreign = await stack().request(`/v1/actions/${a.id}/publication`, {
      session: { cookie: b.session.cookie, csrf: b.session.csrf },
      body: { public: false },
    });
    expect(foreign.status).toBe(404);
    expect((await download(`/public/receipts/${publicId}/evidence-pack`)).status).toBe(200);
    const off = await stack().request(`/v1/actions/${a.id}/publication`, {
      session: { cookie: a.session.cookie, csrf: a.session.csrf },
      body: { public: false },
    });
    expect(off.status).toBe(200);
    const gone = await download(`/public/receipts/${publicId}/evidence-pack`);
    const never = await download(`/public/receipts/${NO_SUCH_PUBLIC}/evidence-pack`);
    expect(gone.status).toBe(404);
    expect(never.status).toBe(404);
    expect(gone.text).toBe(never.text);
  });
});
