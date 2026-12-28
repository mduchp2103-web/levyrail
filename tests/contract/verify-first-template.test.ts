// templates/verify-first.md: one request that any tool with an HTTP step can send. The page's own
// request is replayed against the strict mock, and each refusal its table explains is one the API
// gives. The types it names are those the API's registry can check.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as connectors from "../../packages/connectors-verified/src/index.js";
import { DEFAULT_REGISTRY } from "../../apps/api/src/routes/delegated.js";
import { MockLevyrail, mockKey } from "./mock/server.js";

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), "utf8");
const md = read("templates/verify-first.md");
const NOW = new Date("2026-12-28T10:01:00.000Z");
const PARENT = "01900000-0000-7000-8000-0000000000c1";
const vars: Record<string, string> = {
  agent_key: mockKey("agent", 1),
  run_id: "order-4411",
  parent_page_id: PARENT,
  title: "Launch notes",
  page_id: "01900000-0000-7000-8000-0000000000d1",
  since: "2026-12-28T10:00:00.000Z",
};
const fill = (text: string, over: Record<string, string> = {}) =>
  text.replace(/\{\{([a-z_]+)\}\}/g, (all, name: string) => over[name] ?? vars[name] ?? all);

let mock: MockLevyrail;
beforeAll(async () => {
  mock = new MockLevyrail({ now: () => NOW });
  vars.base_url = await mock.start();
});
afterAll(() => mock.stop());

/** The request as the page writes it, with its placeholders filled. */
async function send(over: Record<string, string> = {}, change = (body: string) => body) {
  const [, method = "", url = ""] = /`(POST) ([^`]+)`/.exec(md) ?? [];
  const headers = [...md.matchAll(/- `([A-Za-z-]+): ([^`]+)`/g)].map((m): [string, string] => [m[1] ?? "", fill(m[2] ?? "", over)]); // prettier-ignore
  const [, body = ""] = /```json\n([\s\S]*?)```/.exec(md) ?? [];
  const r = await fetch(fill(url, over), { method, headers, body: change(fill(body, over)) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

describe("templates/verify-first.md", () => {
  it("its request is answered with a verdict, and the same request again with the same one", async () => {
    const first = await send();
    expect(first).toMatchObject({ status: 201, body: { state: "done", verdict: "VERIFIED" } });
    const again = await send();
    expect(again).toMatchObject({ status: 200, body: { verification_id: first.body.verification_id } }); // prettier-ignore
  });

  it("the later read it names answers the record", async () => {
    const { body } = await send();
    const [, url = ""] = /`GET ([^`]+)`/.exec(md) ?? [];
    const r = await fetch(fill(url, { verification_id: String(body.verification_id) }), {
      headers: { authorization: `Bearer ${vars.agent_key ?? ""}` },
    });
    expect(r.status).toBe(200);
  });

  it("explains the refusals the API gives", async () => {
    const long = "2026-12-20T10:00:00.000Z";
    const plain = PARENT.replaceAll("-", "");
    for (const [run_id, over, status, code, detail] of [
      ["r1", { parent_page_id: plain }, 422, "invalid_payload", "invalid_parent"],
      ["r2", { page_id: "" }, 400, "validation_failed", undefined],
      ["r3", { since: "2026-12-28 10:00" }, 400, "validation_failed", undefined],
      ["r4", { since: long }, 422, "invalid_since", undefined],
    ] as const) {
      const r = await send({ run_id, ...over });
      expect(r, run_id).toMatchObject({ status, body: { code } });
      if (detail !== undefined) expect(r.body.detail).toBe(detail);
      expect(md).toContain(`\`${String(status)} ${code}\``);
    }
    await send({ run_id: "r6" });
    const other = await send({ run_id: "r6", since: "2026-12-28T10:00:30.000Z" });
    expect(other).toMatchObject({ status: 409, body: { code: "idempotency_key_mismatch" } });
    expect(md).toContain("`409 idempotency_key_mismatch`");
    const bare = await send({ run_id: "r5" }, (b) => b.replace(/"object": \{[^}]*\},/, ""));
    expect(bare).toMatchObject({ status: 422, body: { code: "object_required" } });
  });

  it("names the types the API can check, and no other", () => {
    const [part = ""] = md.split("## What can be checked today")[1]?.split("What `expected`") ?? [];
    const named = [...part.matchAll(/`([a-z_]+\.[a-z_]+)`/g)].map((m) => m[1]);
    const types = Object.values(connectors as Record<string, unknown>)
      .flatMap((a) =>
        typeof a === "object" && a !== null && "types" in a && Array.isArray(a.types)
          ? (a.types as string[])
          : [],
      ) // prettier-ignore
      .filter((t) => DEFAULT_REGISTRY.verifiable(t) !== null);
    expect([...named].sort()).toEqual([...types].sort());
  });

  it("says where the receipt is: the dashboard has no list of verifications", () => {
    expect(md).toContain("/v/{{verification_id}}`");
    expect(read("apps/web/src/VerificationPage.tsx")).toContain("to={`/v/${");
  });

  it("says to look before the write is run again, and to turn the tool's own resend off", () => {
    expect(md.replace(/\s+/g, " ")).toMatch(/look in Notion before you run it again/);
    expect(md).toMatch(/Turn off\s+your tool's own resend/);
  });

  it("holds no key and asks for no tenant, policy or approval", () => {
    expect(md).not.toMatch(/lr_(test|live)_[A-Za-z0-9]|org_id|client_id|agent_id/);
    expect(md).toMatch(/no policy, no approval\s+and no budget/);
  });

  it.each(["templates/make/README.md", "templates/zapier/README.md", "templates/README.md"])(
    "%s sends a newcomer there first",
    (path) => {
      const text = read(path);
      const at = text.indexOf("verify-first.md)");
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(700);
    },
  );
});
