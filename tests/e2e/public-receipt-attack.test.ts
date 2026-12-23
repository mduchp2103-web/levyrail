// The public receipt of a published, VERIFIED action, attacked from outside (C10, independent
// tester; api-spec §6.6, ADR-005 §2.11, hard rule 2). A person publishes; anyone with the link
// reads an allowlist and nothing else; a withdrawal works at once; a new publication has a new id
// and the old one stays 404; another tenant can neither publish nor withdraw it.
//
// A published receipt needs a read at a public address (api-spec §6.6 "Eligible"). A local stack
// has only a development-allowed one, so this file moves that one stored read to `public` in the
// local database with `psql` (E2E_DATABASE_URL, the owner's URL of a throwaway database), and says
// so. It needs, as signed-receipt.test.ts does: E2E_VERIFY_URL, and E2E_PUBLIC_RECEIPT=1 to run.
import { execFileSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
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
  process.env.E2E_PUBLIC_RECEIPT === "1";
const describePublic = describe.skipIf(!enabled);

describe("the fixture that switches triggers off", () => {
  it("refuses a database that is not on this machine (it fails, it does not skip)", () => {
    for (const url of [
      "postgresql://owner@db.internal.example:5432/levyrail",
      "postgresql://owner@10.0.0.5/levyrail",
      "postgresql://owner@localhost.evil.example/levyrail",
      "postgresql://owner@127.0.0.1.evil.example/levyrail",
      "not a url",
      "",
    ])
      expect(() => {
        assertLocalDatabase(url);
      }, url).toThrow(/this machine/);
    for (const url of [
      "postgresql://postgres@localhost:55433/e2e",
      "postgresql://postgres@127.0.0.1/e2e",
      "postgresql://postgres@[::1]:5432/e2e",
    ])
      expect(() => {
        assertLocalDatabase(url);
      }, url).not.toThrow();
  });
});
const run = Math.random().toString(36).slice(2, 10);
const b64u = (s: string) => Buffer.from(s, "base64url");

const ALLOWED_TOP = new Set([
  "schema",
  "action_id",
  "type",
  "snapshot",
  "target",
  "verification",
  "signatures",
  "unsigned_reason",
  "anchors",
]);

interface Owner {
  session: Session;
  key: string;
  id: string;
  token: string;
}
const state: {
  a?: Owner;
  b?: { session: Session; key: string };
  publicId?: string;
  first?: string;
} = {};
const need = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("an earlier step did not run");
  return v;
};

/**
 * This file turns the database's triggers off (append-only guards included) for one UPDATE, so it
 * refuses any database that is not on this machine: the case fails, it does not skip, when
 * E2E_DATABASE_URL names another host. Drop this fixture once the connector branch of ADR-037
 * (#1908) makes a public read unnecessary for a connector action.
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const assertLocalDatabase = (url: string): void => {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    // an unreadable URL is not a local one
  }
  if (!LOCAL_HOSTS.has(host))
    throw new Error(`E2E_DATABASE_URL must name a database on this machine, not "${host}"`);
};

/** Marks the action's stored reads as public, in the local database only; returns how many. */
const makePublic = (id: string): { changed: number; stored: number } => {
  assertLocalDatabase(dbUrl);
  const key = id.replace(/[^0-9a-f-]/g, "");
  const out = execFileSync(
    "psql",
    [
      dbUrl,
      "-qAt",
      "-F",
      ",",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      "begin",
      "-c",
      "set local session_replication_role = replica",
      "-c",
      `with u as (update verification_results set address_class = 'public' where action_id = '${key}' returning 1) select (select count(*) from u), (select count(*) from verification_results where action_id = '${key}')`,
      "-c",
      "commit",
    ],
    { encoding: "utf8" },
  );
  const line = out.split("\n").find((l) => /^\d+,\d+$/.test(l.trim()));
  const [touched = "0", total = "0"] = (line ?? "").trim().split(",");
  return { changed: parseInt(touched, 10), stored: parseInt(total, 10) };
};

const publish = (o: { session: Session }, id: string, on: boolean) =>
  stack().request(`/v1/actions/${id}/publication`, {
    session: { cookie: o.session.cookie, csrf: o.session.csrf },
    body: { public: on },
  });

describePublic(
  "the public receipt: an allowlist, a withdrawal that works, a new id each time",
  () => {
    it("runs the sample action to VERIFIED for A (with B beside it), and moves its read to public locally", async () => {
      const sa = await signUp(`e2e-pr-a-${run}@example.com`);
      const sb = await signUp(`e2e-pr-b-${run}@example.com`);
      const keyA = await agentKey(sa);
      const flow = await runAction(sa, keyA, `pr-${run}`, verifyUrl, verifyText || undefined);
      await waitFor("verification", async () => {
        const r = await stack().request(`/v1/actions/${flow.id}`, { bearer: keyA });
        const s = json(r) as { status: { verification: string } };
        return s.status.verification === "NOT_CHECKED" ? undefined : s;
      });
      const marked = makePublic(flow.id);
      // the stored reads of this one action, and only of it: at least one, never more than it has
      expect(marked.changed).toBeGreaterThanOrEqual(1);
      expect(marked.changed).toBe(marked.stored);
      state.a = { session: sa, key: keyA, id: flow.id, token: flow.token };
      state.b = { session: sb, key: await agentKey(sb) };
    });

    it("nobody can read it before it is published: the generic 404", async () => {
      const a = need(state.a);
      const r = await stack().request(`/public/receipts/${a.id}`);
      expect(r.status).toBe(404);
    });

    it("another tenant cannot publish it, and the refusal changes nothing", async () => {
      const a = need(state.a);
      const b = need(state.b);
      const foreign = await publish(b, a.id, true);
      expect(foreign.status).toBe(404);
      const own = await publish(a, a.id, false);
      expect(json(own)).toMatchObject({ public: false, public_id: null });
    });

    it("the owner publishes: 200 with a 22-character public id, the same on a second call", async () => {
      const a = need(state.a);
      const first = await publish(a, a.id, true);
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe("no-store");
      const id = (json(first) as { public_id: string }).public_id;
      expect(id).toMatch(/^[A-Za-z0-9_-]{21}[AQgw]$/);
      const again = await publish(a, a.id, true);
      expect((json(again) as { public_id: string }).public_id).toBe(id);
      state.publicId = id;
      state.first = id;
    });

    it("anyone reads it with no credential: only the allowlist, nothing of the tenant, the payload or a secret", async () => {
      const a = need(state.a);
      const id = need(state.publicId);
      const r = await stack().request(`/public/receipts/${id}`);
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("no-store");
      const body = json(r) as Record<string, unknown>;
      expect(body["schema"]).toBe("levyrail.public_receipt.v1");
      expect(body["action_id"]).toBe(a.id);
      for (const k of Object.keys(body))
        expect(ALLOWED_TOP.has(k), `top-level field ${k}`).toBe(true);
      const checks = (body["verification"] as { checks: Record<string, unknown>[] }).checks;
      expect(checks.length).toBeGreaterThan(0);
      for (const c of checks) {
        expect(Object.keys(c).sort()).toEqual(["check", "checked_at", "result"]);
        expect(c["result"]).toBe("pass");
      }
      // Booleans, so a failure never prints the value.
      const forbidden: Record<string, string> = {
        "the org id": a.session.org,
        "the agent key": a.key,
        "the execution token": a.token,
        "the session cookie": a.session.cookie.split("=").slice(1).join("="),
        "the csrf token": a.session.csrf,
        "the email address": `e2e-pr-a-${run}`,
        "the summary the agent wrote": "tester flow",
        "the cost": "amount_micros",
        "the estimate": "250000",
        "the verify page the worker read": verifyUrl,
      };
      for (const [name, value] of Object.entries(forbidden))
        expect(r.text.includes(value), `${name} in the public receipt`).toBe(false);
      expect(r.text).not.toMatch(
        /"(org_id|user_id|agent_id|api_key_id|payload|policy|cost|estimate|email)"/,
      );
    });

    it("its signature, if signed, verifies against the published key and covers this action", async () => {
      const a = need(state.a);
      const r = await stack().request(`/public/receipts/${need(state.publicId)}`);
      const sigs = (json(r) as { signatures?: { kid: string; jws: string }[] }).signatures ?? [];
      if (process.env.E2E_SIGNED_RECEIPTS !== "1") return;
      expect(sigs.length).toBeGreaterThan(0);
      const keys = json(await stack().request("/.well-known/levyrail-receipt-keys.json")) as {
        keys: { kid: string; x: string }[];
      };
      for (const s of sigs) {
        const key = keys.keys.find((k) => k.kid === s.kid);
        expect(key, s.kid).toBeDefined();
        const [h = "", p = "", sg = ""] = s.jws.split(".");
        const pub = createPublicKey({
          key: { kty: "OKP", crv: "Ed25519", x: key?.x ?? "" },
          format: "jwk",
        });
        expect(verify(null, Buffer.from(`${h}.${p}`), pub, b64u(sg))).toBe(true);
        expect(b64u(p).toString("utf8")).toContain(a.id);
      }
    });

    it("another tenant cannot withdraw it; the owner can, and the link stops working at once", async () => {
      const a = need(state.a);
      const b = need(state.b);
      const id = need(state.publicId);
      const foreign = await publish(b, a.id, false);
      expect(foreign.status).toBe(404);
      expect((await stack().request(`/public/receipts/${id}`)).status).toBe(200);
      const off = await publish(a, a.id, false);
      expect(json(off)).toMatchObject({ public: false, public_id: null });
      const gone = await stack().request(`/public/receipts/${id}`);
      expect(gone.status).toBe(404);
      const never = await stack().request(`/public/receipts/${"A".repeat(21)}A`);
      expect(gone.text.replace(/"instance":"[^"]*"/, "")).toBe(
        never.text.replace(/"instance":"[^"]*"/, ""),
      );
    });

    it("publishing again mints a new id; the old one stays 404 forever", async () => {
      const a = need(state.a);
      const old = need(state.first);
      const on = await publish(a, a.id, true);
      const fresh = (json(on) as { public_id: string }).public_id;
      expect(fresh).not.toBe(old);
      expect((await stack().request(`/public/receipts/${old}`)).status).toBe(404);
      expect((await stack().request(`/public/receipts/${fresh}`)).status).toBe(200);
      await publish(a, a.id, false);
      expect((await stack().request(`/public/receipts/${fresh}`)).status).toBe(404);
    });
  },
);
