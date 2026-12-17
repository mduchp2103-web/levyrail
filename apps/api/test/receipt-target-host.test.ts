// ADR-018a §2.5: `target.host` of a managed WordPress receipt is the host that was SIGNED, on the
// private receipt (`buildReceipt`) and the public one (`projectPublicReceipt`) alike; it is never
// recomputed from the site's address. A receipt without a signed host has none (the private field is
// optional and `planned`), and the public receipt keeps showing the host of its link as before.
// Tenants A and B each have two sites (rule 16); the posts here use each tenant's first site, whose base URL
// (`https://shop.example.com`, `https://shop-b.example.com`) differs from the host that is signed on purpose,
// and each tenant gets its own signed host.
// Every answer is checked against its contract schema.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { ActionReceiptV1, PublicReceiptV1 } from "@levyrail/contracts/api";
import {
  actions,
  beginDispatch,
  claimJobs,
  recordDispatchOutcome,
  recordVerification,
  withOrg,
  withOrgSnapshot,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectPublicReceipt } from "../src/public-receipt.js";
import { buildReceipt } from "../src/receipt-json.js";
import { signedTargetHost } from "../src/receipt-signing-fields.js";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
const ISS = "https://api.target-host.example";
const pair = generateKeyPairSync("ed25519");
const raw = Buffer.from(pair.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
const HASH = "c".repeat(64);
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

beforeEach(async () => {
  t = await setupActions();
  await t.db.execute(sql`select add_receipt_signing_key(${kid}, ${raw}, ${ISS})`);
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
let n = 0;

/** A managed publish, proposed, approved, dispatched and verified on stored evidence (public page). */
async function verifiedPost(o: Org, linkHost: string) {
  const agent = await t.agentKey(o);
  const key = `k-${String(++n)}`;
  const w = (await (
    await call(t.app, "POST", "/v1/workflows", agent, { site_id: o.sites[0] }, `w-${key}`)
  ).json()) as { workflow_id: string; post_id: string };
  const a = (await (
    await call(
      t.app,
      "POST",
      "/v1/actions",
      agent,
      {
        workflow_id: w.workflow_id,
        title: "Title",
        content: "Body",
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      key,
    )
  ).json()) as { action_id: string; snapshot_hash: string };
  const decided = await call(
    t.app,
    "POST",
    `/v1/approvals/${a.action_id}/decision`,
    await t.humanKey(o),
    { decision: "approve", snapshot_hash: a.snapshot_hash },
  );
  expect([200, 201]).toContain(decided.status);
  const dispatchJob = (await claimJobs(t.db, at(1), 600, 50, ["dispatch"])).find(
    (j) => j.actionId === a.action_id,
  );
  if (dispatchJob === undefined) throw new Error("no dispatch job");
  const d = await withOrg(t.db, o.org, (tx) => beginDispatch(tx, t.cms, dispatchJob, at(2)));
  if (d.outcome !== "dispatch") throw new Error(`dispatch was ${d.outcome}`);
  const link = `https://${linkHost}/p/`;
  await withOrg(t.db, o.org, (tx) =>
    recordDispatchOutcome(
      tx,
      dispatchJob,
      d.attemptNo,
      {
        kind: "succeeded",
        post: {
          postId: w.post_id,
          status: "publish",
          version: "v2",
          title: "Title",
          content: "Body",
          link,
        },
      },
      at(3),
    ),
  );
  const verifyJob = (await claimJobs(t.db, at(4), 600, 50, ["verify"])).find(
    (j) => j.actionId === a.action_id,
  );
  if (verifyJob === undefined) throw new Error("no verify job");
  const checkedAt = at(5);
  await withOrg(t.db, o.org, (tx) =>
    recordVerification(
      tx,
      verifyJob,
      [
        {
          check: "rest_readback",
          result: "pass",
          evidence: {
            fetched_at: "2027-03-04T17:00:04+07:00",
            post_id: w.post_id,
            status: "publish",
            modified_gmt: "2027-03-04T10:00:03",
            content_hash: HASH,
            expected_content_hash: HASH,
            checks: { post_id: true, published: true, content: true },
            link,
            error: null,
          },
          checkedAt,
        },
        {
          check: "public_url",
          result: "pass",
          addressClass: "public",
          evidence: {
            fetched_at: "2027-03-04T17:00:05+07:00",
            url: link,
            final_url: link,
            redirects: [],
            http_status: 200,
            body_bytes: 1200,
            body_sha256: HASH,
            markers: { postid_class: true, title: true },
            error: null,
          },
          checkedAt,
        },
      ],
      at(5),
    ),
  );
  return a.action_id;
}

/** What the worker's writer leaves: a signature row whose payload is `payload` (the database checks its shape, not the signature's truth). */
async function signed(o: Org, action: string, payload: string | Buffer, version = 1) {
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  await t.db.execute(sql`
    insert into receipt_signatures (id, org_id, action_id, receipt_version, kid, payload, payload_sha256,
                                    signature, basis_event_seq, basis_report_count)
    values (gen_random_uuid(), ${o.org}, ${action}, ${version}, ${kid}, ${bytes},
            ${createHash("sha256").update(bytes).digest()},
            ${sign(null, Buffer.from(`h.${bytes.toString("base64url")}`, "ascii"), pair.privateKey)}, 0, 0)`);
}
const payloadOf = (host: string | undefined, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ iss: ISS, ...(host === undefined ? {} : { target: { host } }), ...extra });

const privateReceipt = (o: Org, action: string, issuer: string | null = ISS) =>
  withOrgSnapshot(t.db, o.org, (tx) => buildReceipt(tx, o.org, action, "USD", issuer));
const checked = (r: unknown) => {
  const p = ActionReceiptV1.safeParse(r);
  expect(p.success, JSON.stringify(p.error?.issues)).toBe(true);
};
const publicOf = (r: Awaited<ReturnType<typeof privateReceipt>>) => {
  const p = projectPublicReceipt(r);
  if (p === null) throw new Error("the receipt is not public");
  expect(PublicReceiptV1.safeParse(p).success).toBe(true);
  return p;
};
const cmsHost = (r: Awaited<ReturnType<typeof privateReceipt>>) =>
  r.target.kind === "cms_post" ? r.target.host : "not-cms";

describe("target.host of a managed WordPress receipt is the signed host (ADR-018a §2.5)", () => {
  it("two tenants: each receipt shows its own signed host on both receipts, not the site's address", async () => {
    const a = await verifiedPost(t.A, "shop.example.com");
    const b = await verifiedPost(t.B, "shop-b.example.com");
    await signed(t.A, a, payloadOf("blog-a.example.com"));
    await signed(t.B, b, payloadOf("blog-b.example.com"));
    const ra = await privateReceipt(t.A, a);
    const rb = await privateReceipt(t.B, b);
    checked(ra);
    checked(rb);
    expect([cmsHost(ra), cmsHost(rb)]).toEqual(["blog-a.example.com", "blog-b.example.com"]);
    // The public receipt takes the same value; its link is on another host, so it is not shown.
    const pa = publicOf(ra);
    expect(pa.target).toMatchObject({ host: "blog-a.example.com" });
    expect(pa.target?.link).toBeUndefined();
    expect(publicOf(rb).target).toMatchObject({ host: "blog-b.example.com" });
    // A tenant's snapshot never reads the other's rows.
    expect(JSON.stringify(ra)).not.toContain("blog-b.example.com");
  });

  it("the link stays on the public receipt while it is on the signed host", async () => {
    const a = await verifiedPost(t.A, "shop.example.com");
    await signed(t.A, a, payloadOf("shop.example.com"));
    const p = publicOf(await privateReceipt(t.A, a));
    expect(p.target).toMatchObject({
      host: "shop.example.com",
      link: "https://shop.example.com/p/",
    });
  });

  it("unsigned (an issuer, no row): no host on the private receipt; the public one shows its link's host as before", async () => {
    const a = await verifiedPost(t.A, "shop.example.com");
    const r = await privateReceipt(t.A, a);
    checked(r);
    expect(cmsHost(r)).toBeUndefined();
    expect(publicOf(r).target).toMatchObject({
      host: "shop.example.com",
      link: "https://shop.example.com/p/",
    });
  });

  it("no issuer configured: no signing fields and no host, even when a row exists", async () => {
    const a = await verifiedPost(t.A, "shop.example.com");
    await signed(t.A, a, payloadOf("blog-a.example.com"));
    const r = await privateReceipt(t.A, a, null);
    checked(r);
    expect(cmsHost(r)).toBeUndefined();
    expect(r.signatures).toBeUndefined();
  });

  it("a signed payload without a public host gives no host, and the receipt is still served", async () => {
    const bad = [
      payloadOf(undefined),
      payloadOf("localhost"),
      payloadOf("BLOG-A.example.com"),
      payloadOf("blog-a.example.com:8443"),
      payloadOf("10.0.0.1"),
      JSON.stringify({ iss: ISS, target: "blog-a.example.com" }),
      JSON.stringify({ iss: ISS, target: { host: 7 } }),
    ];
    // One action; each later version is the newest, so each payload is the one that is read.
    const a = await verifiedPost(t.A, "shop.example.com");
    let version = 0;
    for (const payload of bad) {
      await signed(t.A, a, payload, ++version);
      const r = await privateReceipt(t.A, a);
      checked(r);
      expect(cmsHost(r), payload).toBeUndefined();
      expect(r.signatures, payload).toHaveLength(version);
    }
  });

  it("a payload that is not JSON gives no host; the receipt is still served (its signing fields may be left out)", async () => {
    const a = await verifiedPost(t.A, "shop.example.com");
    await signed(t.A, a, "not json at all");
    const r = await privateReceipt(t.A, a);
    checked(r);
    expect(cmsHost(r)).toBeUndefined();
    expect(r.signatures).toBeUndefined(); // the existing failure path: the signing block is left out, nothing else changes
  });

  it("a generic action's receipt never takes a host from a signed payload", async () => {
    const [row] = await t.db
      .insert(actions)
      .values({
        orgId: t.A.org,
        type: "http.request",
        agentId: t.A.agent,
        idempotencyKey: "generic-host",
        fingerprint: HASH,
        targetKind: "generic",
        executionMode: "delegated",
        snapshotSchema: "levyrail.action.v1",
        snapshotHash: HASH,
        expiresAt: at(3600),
      })
      .returning();
    if (row === undefined) throw new Error("no generic action");
    await signed(t.A, row.id, payloadOf("blog-a.example.com"));
    const r = await privateReceipt(t.A, row.id);
    checked(r);
    expect(r.target).toEqual({ kind: "generic" });
  });

  it("the newest receipt version decides when versions differ", async () => {
    const a = await verifiedPost(t.A, "shop.example.com");
    await signed(t.A, a, payloadOf("old.example.com"), 1);
    await signed(t.A, a, payloadOf("new.example.com"), 2);
    expect(cmsHost(await privateReceipt(t.A, a))).toBe("new.example.com");
  });
});

describe("signedTargetHost", () => {
  it("returns the host of a public target and nothing else", () => {
    const b = (s: string) => Buffer.from(s, "utf8");
    expect(signedTargetHost(b(payloadOf("blog.example.com")))).toBe("blog.example.com");
    expect(signedTargetHost(b(payloadOf("93.184.216.34")))).toBe("93.184.216.34");
    for (const bad of [
      payloadOf("localhost"),
      payloadOf("blog.example.com.", {}),
      "null",
      "[]",
      "{",
      "",
    ])
      expect(signedTargetHost(b(bad)), bad).toBeNull();
  });
});
