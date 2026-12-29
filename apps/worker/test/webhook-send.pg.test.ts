// REAL POSTGRES: the worker sends outbound webhooks as the runtime role (ADR-028 §2.5, AC-D1, AC-D2,
// AC-D3, AC-D8). Two orgs, each with its own endpoint and its own events. The request is replaced
// by a recorder; the claim, the reads of the event, the endpoint and its secret, the signature and
// the verdict rows are the real ones.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  type Db,
  type SendWebhook,
  enqueueEvent,
  kekFromBytes,
  outboxDeliveries,
  registerWebhookEndpoint,
  uuidv7,
  withOrg,
} from "@levyrail/db";
import { createOrg, createUser } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { webhookSendSettings } from "../src/main.js";
import { sendWebhooks } from "../src/index.js";

const kek = kekFromBytes(randomBytes(32));

describePg("sending webhooks as the worker (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const orgs = { A: "", B: "" };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const id = await createOrg(pgx.admin, k);
      orgs[k] = id;
      const user = await createUser(pgx.admin, id);
      await withOrg(app, id, async (tx) => {
        await registerWebhookEndpoint(
          tx,
          kek,
          id,
          `https://${k.toLowerCase()}.example/h`,
          ["com.levyrail.payment.settled"],
          user,
        );
        // Three events each, so a pass has six deliveries to send together.
        for (let i = 0; i < 3; i++)
          await enqueueEvent(
            tx,
            id,
            { id: uuidv7(), type: "com.levyrail.payment.settled", data: { n: i } },
            new Date(Date.now() - 60_000),
          );
      });
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const verdicts = async (org: string) =>
    (await withOrg(app, org, (tx) => tx.select().from(outboxDeliveries)))
      .sort((a, b) => a.seq - b.seq)
      .map((r) => `${r.status}${r.statusCode === null ? "" : `:${String(r.statusCode)}`}`);

  it("sends every due delivery of both orgs at the same time, signs it, writes each answer, and never sends an unknown one again", async () => {
    const seen: { host: string; headers: string[] }[] = [];
    let waiting = 0;
    let release: () => void = () => undefined;
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    // Org A answers 204; org B's receiver answers 500 (the request left: unknown).
    const send: SendWebhook = async (req) => {
      seen.push({ host: new URL(req.url).host, headers: Object.keys(req.headers).sort() });
      // Five requests (the pass's parallelism) must be in flight before any is answered: one after the other,
      // this never completes.
      if (++waiting === 5) release();
      await barrier;
      return { kind: "response", status: req.url.includes("//a.") ? 204 : 500, retryAfter: null };
    };
    const report = await sendWebhooks({ db: pgx.worker, kek, send });
    expect(report).toEqual({
      delivered: 3,
      retry: 0,
      failed: 0,
      unknown: 3,
      alreadyClosed: 0,
      unrecorded: 0,
    });
    expect(seen.filter((s) => s.host === "a.example")).toHaveLength(3);
    expect(seen.filter((s) => s.host === "b.example")).toHaveLength(3);
    for (const s of seen)
      expect(s.headers).toEqual(["webhook-id", "webhook-signature", "webhook-timestamp"]);
    // Each delivery has pending, claimed, then its verdict; org B's unknown is not A's rows.
    const a = await verdicts(orgs.A);
    const b = await verdicts(orgs.B);
    expect(a.filter((v) => v === "delivered:204")).toHaveLength(3);
    expect(a.filter((v) => v.startsWith("unknown"))).toHaveLength(0);
    expect(b.filter((v) => v === "unknown:500")).toHaveLength(3);
    expect(b.filter((v) => v.startsWith("delivered"))).toHaveLength(0);

    // A second pass finds nothing: a delivered one is done, an unknown one is never claimed again.
    let calls = 0;
    const again = await sendWebhooks({
      db: pgx.worker,
      kek,
      send: () => {
        calls++;
        return Promise.resolve({ kind: "response", status: 204, retryAfter: null });
      },
    });
    expect(again.delivered + again.unknown + again.retry + again.failed).toBe(0);
    expect(calls).toBe(0);
  });

  it("the process sender is off without a usable key, and with one it sends through the settings", async () => {
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(" "));
    });
    try {
      for (const env of [{}, { LEVYRAIL_PII_KEK: "not-a-key" }])
        expect(webhookSendSettings({ devPrivateHosts: [] }, env)).toBeUndefined();
      expect(errors).toHaveLength(2);
      // The line names the variable and nothing of its value.
      expect(errors.join("\n")).not.toContain("not-a-key");
    } finally {
      spy.mockRestore();
    }
    // A key that is not the one the secrets were sealed with cannot open them: the delivery is
    // closed as a known failure that nothing sent, and tried again later, never sent unsigned.
    const wrong = webhookSendSettings(
      { devPrivateHosts: [] },
      { LEVYRAIL_PII_KEK: randomBytes(32).toString("base64") },
      () => Promise.reject(new Error("must not be called")),
    );
    expect(wrong).toBeDefined();
    await withOrg(app, orgs.A, (tx) =>
      enqueueEvent(
        tx,
        orgs.A,
        { id: uuidv7(), type: "com.levyrail.payment.settled" },
        new Date(Date.now() - 60_000),
      ),
    );
    const r = await wrong?.run(pgx.worker);
    expect(r).toMatchObject({ retry: 1, delivered: 0, unknown: 0 });
  });
});
