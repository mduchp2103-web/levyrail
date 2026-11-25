// LEV-002b-1 follow-ups from the Codex review of #91 (api-spec §1.4, §1.8).
import { normalizeText, ProposeActionRequest } from "@levyrail/contracts";
import { actions } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readBounded } from "../src/routes/actions.js";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const base = {
  workflow_id: "0190f5d2-0000-7000-8000-000000000001",
  content: "Body",
  expires_at: "2027-03-04T11:00:00Z",
};

describe("lengths count after NFC/LF normalisation", () => {
  it("decomposed and composed titles at the boundary are judged the same", () => {
    const composed = "é".repeat(500);
    const decomposed = "é".repeat(500);
    expect(normalizeText(decomposed)).toBe(composed);
    expect(ProposeActionRequest.safeParse({ ...base, title: composed }).success).toBe(true);
    expect(ProposeActionRequest.safeParse({ ...base, title: decomposed }).success).toBe(true);
    expect(ProposeActionRequest.safeParse({ ...base, title: "é".repeat(501) }).success).toBe(false);
    expect(ProposeActionRequest.safeParse({ ...base, title: "" }).success).toBe(false);
    // CRLF counts as one character once normalised to LF.
    expect(ProposeActionRequest.safeParse({ ...base, title: "a\r\n".repeat(250) }).success).toBe(
      true,
    );
  });
});

describe("bounded body read", () => {
  it("stops reading as soon as the limit is passed and cancels the stream", async () => {
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request("http://x/", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(await readBounded(req, 4096)).toBeNull();
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(6);
    expect(await readBounded(new Request("http://x/", { method: "POST", body: "héllo" }), 10)).toBe(
      "héllo",
    );
  });

  it("a body over 512 KiB without Content-Length → 400", async () => {
    const agent = await t.agentKey(t.A);
    const big = JSON.stringify({ site_id: t.A.sites[0], pad: "x".repeat(600 * 1024) });
    const r = await t.app.request("/v1/workflows", {
      method: "POST",
      headers: { Authorization: `Bearer ${agent}`, "Idempotency-Key": '"big"' },
      body: new Blob([big]).stream(),
      duplex: "half",
    } as RequestInit);
    expect([r.status, (await json(r)).detail]).toEqual([400, "body too large"]);
  });
});

describe("workflow ownership in the lookup", () => {
  it("another agent of the same org proposing on A1's workflow → generic 404, no action", async () => {
    const w = await json(
      await call(
        t.app,
        "POST",
        "/v1/workflows",
        await t.agentKey(t.A),
        { site_id: t.A.sites[0] },
        "w",
      ),
    );
    const r = await call(
      t.app,
      "POST",
      "/v1/actions",
      await t.agentKey(t.A, t.A.agent2),
      {
        workflow_id: w.workflow_id,
        title: "T",
        content: "B",
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      "k",
    );
    expect(r.status).toBe(404);
    expect(await t.db.select().from(actions)).toEqual([]);
  });
});
