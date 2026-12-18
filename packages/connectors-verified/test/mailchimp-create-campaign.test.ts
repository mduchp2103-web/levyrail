// docs/connectors/mailchimp.md §1, §4, §6, §9: `mailchimp.create_campaign`. Pure, like
// `webflow.publish_item`: the campaign is the one the agent reported, made for the payload's audience,
// with the approved subject, still a draft, created at or after the token's second. A 404 or a
// malformed answer is `unknown`, never a fail. Two orgs, two accounts, two data centers.
import {
  AdapterPayloadError,
  SnapshotError,
  actionSnapshot,
  canonicalPayload,
  createRegistry,
} from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_READ_PORT,
  MAILCHIMP_CREATE_CAMPAIGN_ERROR_CODES,
  judgeMailchimpCampaign,
  mailchimpCreateCampaignAdapter as adapter,
  webflowPublishItemAdapter,
} from "../src/index.js";
import {
  FIXED_FIELDS,
  type FakeCampaign,
  type FakeMailchimpAccount,
  fakeMailchimp,
} from "./support/fake-mailchimp.js";

const never = (): never => {
  throw new Error("expected a value");
};
const omit = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const LIST = "a1b2c3d4e5";
const SUBJECT = "Spring sale: 20% off";
const ok = { list_id: LIST, subject_line: SUBJECT };
const prepare = (payload: unknown) => adapter.prepare(canonicalPayload(payload));
const refused = (payload: unknown): string => {
  try {
    prepare(payload);
  } catch (e) {
    if (e instanceof AdapterPayloadError) return `${e.code} ${e.path}`;
    throw e;
  }
  throw new Error("expected a refusal, but the payload was accepted");
};

describe("mailchimp.create_campaign prepare", () => {
  it("accepts the payload and names schema, the API host and the campaigns path", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.mailchimp_create_campaign.v1",
      payload: ok,
      target: { host: "api.mailchimp.com", url: "https://api.mailchimp.com/3.0/campaigns" },
    });
    const acct = "11111111-1111-4111-8111-111111111111";
    expect(prepare({ ...ok, account: acct }).payload).toMatchObject({ account: acct });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, content: "<p>x</p>" })).toBe("unknown_field $.content");
    expect(refused(omit(ok, "list_id"))).toBe("missing_field $.list_id");
    expect(refused(omit(ok, "subject_line"))).toBe("missing_field $.subject_line");
    expect(refused({ ...ok, account: "acct_1" })).toBe("invalid_account $.account");
  });

  it("the audience id is 1 to 20 lower-case letters or digits: no path, no URL, no number", () => {
    for (const ok20 of ["a", "a1", "x".repeat(20)])
      expect(prepare({ ...ok, list_id: ok20 })).toBeDefined();
    for (const bad of [
      "",
      "A1",
      "x".repeat(21),
      "../lists",
      "a/b",
      "a b",
      "a-b",
      "a.b",
      "é",
      7,
      null,
      ["a"],
    ])
      expect(refused({ ...ok, list_id: bad }), String(bad)).toBe("invalid_list_id $.list_id");
  });

  it("the subject is 1 to 150 characters on one line", () => {
    expect(prepare({ ...ok, subject_line: "x".repeat(150) })).toBeDefined();
    expect(prepare({ ...ok, subject_line: "😀".repeat(150) })).toBeDefined(); // code points, not units
    for (const bad of [
      "",
      "x".repeat(151),
      "😀".repeat(151),
      "a\nb",
      "a\rb",
      "a\tb",
      "a\u0000b",
      "a\u2028b",
      5,
      null,
    ])
      expect(refused({ ...ok, subject_line: bad }), JSON.stringify(bad)).toBe(
        "invalid_subject $.subject_line",
      );
  });

  it("every code it can raise is in the published closed list", () => {
    expect([...MAILCHIMP_CREATE_CAMPAIGN_ERROR_CODES].sort()).toEqual(
      [
        "invalid_account",
        "invalid_list_id",
        "invalid_subject",
        "missing_field",
        "unknown_field",
      ].sort(),
    );
  });
});

describe("mailchimp.create_campaign estimate (spec §2)", () => {
  const known = (amount_micros: string) =>
    ({ state: "known", amount_micros, currency: "USD", basis: "customer_estimate" }) as const;
  it("is the agent's declared cost of the call and must be 0: nothing is spent", () => {
    expect(adapter.estimate(prepare(ok), known("0"))).toEqual(known("0"));
    for (const [declared, code] of [
      [known("1"), "invalid_estimate"],
      [null, "estimate_required"],
    ] as const) {
      try {
        adapter.estimate(prepare(ok), declared);
        throw new Error(`expected ${code}`);
      } catch (e) {
        expect((e as SnapshotError).code).toBe(code);
      }
    }
  });
});

const snap = (payload: unknown = ok) => {
  const p = prepare(payload);
  return actionSnapshot({
    action_type: "mailchimp.create_campaign",
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    payload_schema: p.payload_schema,
    payload: p.payload,
    target: p.target,
    estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-10T00:00:00Z",
  }).snapshot;
};

describe("mailchimp.create_campaign verification plan and registry", () => {
  it("the plan names the audience and the subject, nothing else", () => {
    expect(adapter.verification_plan(snap())).toEqual([
      {
        check: "connector_read",
        params: { provider: "mailchimp", list_id: LIST, subject_line: SUBJECT },
      },
    ]);
    expect(adapter.verification_plan({ ...snap(), payload_schema: "levyrail.custom.v1" })).toEqual(
      [],
    );
    expect(adapter.verification_plan({ ...snap(), schema: "levyrail.other.v1" } as never)).toEqual(
      [],
    );
  });

  it("registers as a delegated-only adapter next to the others", () => {
    const reg = createRegistry([webflowPublishItemAdapter, adapter]);
    expect(reg.resolve("mailchimp.create_campaign", "delegated")).toBe(adapter);
    expect(reg.resolve("mailchimp.create_campaign", "managed")).toEqual({
      refused: "execution_mode_not_allowed",
    });
    expect(adapter.capabilities).toEqual({
      execute: false,
      observe: true,
      verify: true,
      report_cost: false,
    });
  });
});

const T0 = "2026-12-18T10:00:40.250Z"; // the token was issued
const CAMPAIGN = "f3a9c1d7b2";
const DRAFT: FakeCampaign = {
  id: CAMPAIGN,
  status: "save",
  create_time: "2026-12-18T10:01:05+00:00",
  subject_line: SUBJECT,
  list_id: LIST,
};
const ORG_A = "org-a";
const ORG_B = "org-b";
const acctA = (over: Partial<FakeCampaign> = {}, extra: Partial<FakeMailchimpAccount> = {}) =>
  ({
    org: ORG_A,
    data_center: "us19",
    list_ids: [LIST, "zz9"],
    campaigns: [{ ...DRAFT, ...over }],
    ...extra,
  }) satisfies FakeMailchimpAccount;

describe("what a read of the reported campaign proves (spec §4)", () => {
  const plan = () => (adapter.verification_plan(snap())[0] ?? never()).params;
  const req = () => ({
    provider: "mailchimp" as const,
    operation: "campaign" as const,
    params: plan() as never,
    action_id: "a1",
  });
  const read = async (
    f: ReturnType<typeof fakeMailchimp>,
    o: { issued?: string; reported?: string | null; org?: string } = {},
  ) =>
    judgeMailchimpCampaign(
      plan(),
      await f.port(o.org ?? ORG_A, {
        token_issued_at: o.issued ?? T0,
        reported_object_id: o.reported === undefined ? CAMPAIGN : o.reported,
      })(req()),
    );
  const one = (over: Partial<FakeCampaign> = {}, extra: Partial<FakeMailchimpAccount> = {}) =>
    fakeMailchimp([acctA(over, extra)]);

  it("passes for the reported draft of the payload's audience with the approved subject", async () => {
    const f = one();
    const r = await read(f);
    expect(r.result).toBe("pass");
    expect(r.evidence).toEqual({
      provider: "mailchimp",
      verdict: "pass",
      // data center and campaign id, with no time in the key (spec §4.5)
      object_id: `us19/campaign/${CAMPAIGN}`,
      object_status: "save",
      created_at: "2026-12-18T10:01:05.000Z",
      failed: null,
      matched_by: "reported",
      error: null,
    });
    // reads only: one GET of the account's own data center, the fixed path and the fixed fields
    expect(f.calls).toEqual([
      {
        method: "GET",
        host: "us19.api.mailchimp.com",
        path: `/3.0/campaigns/${CAMPAIGN}`,
        query: `fields=${FIXED_FIELDS}`,
      },
    ]);
  });

  it("no evidence holds the subject, the audience id or any other text", async () => {
    const r = await read(one({ subject_line: SUBJECT }));
    const text = JSON.stringify(r.evidence);
    for (const secret of [SUBJECT, "Spring", LIST]) expect(text, secret).not.toContain(secret);
    // a canary in every text field of the answer, on a mismatch too
    const canary = "CANARY-9f2c";
    const bad = await read(one({ subject_line: canary, list_id: `${LIST}x` }));
    expect(bad.result).toBe("fail");
    expect(JSON.stringify(bad.evidence)).not.toContain(canary);
  });

  it("a different audience, or none yet, is wrong_parent", async () => {
    for (const list_id of ["zz9", "other", null]) {
      const r = await read(one({ list_id }));
      expect(r.result, String(list_id)).toBe("fail");
      expect(r.evidence).toMatchObject({ verdict: "mismatch", failed: "wrong_parent" });
    }
  });

  it("another subject, or none, is title", async () => {
    for (const subject_line of ["Spring sale: 30% off", ` ${SUBJECT}`, `${SUBJECT} `, "", null]) {
      const r = await read(one({ subject_line }));
      expect(r.result, String(subject_line)).toBe("fail");
      expect(r.evidence).toMatchObject({ failed: "title" });
    }
  });

  it("a campaign that has left draft is status, never created", async () => {
    for (const status of ["sent", "sending", "schedule", "paused", "canceled"]) {
      const r = await read(one({ status }));
      expect(r.result, status).toBe("fail");
      expect(r.evidence).toMatchObject({ failed: "status", object_status: status });
    }
  });

  it("a campaign made before the token's second is older_than_token; inside it is unknown", async () => {
    const older = await read(one({ create_time: "2026-12-18T10:00:39+00:00" }));
    expect(older.result).toBe("fail");
    expect(older.evidence).toMatchObject({ failed: "object_older_than_token", error: null });
    // Mailchimp stamps whole seconds: 10:00:40 is before 10:00:40.250 yet in the token's own second
    const skew = await read(one({ create_time: "2026-12-18T10:00:40+00:00" }));
    expect(skew.result).toBe("unknown");
    expect(skew.evidence).toMatchObject({ error: "same_second_as_token", failed: null });
    // the next second, and an offset spelling of the same instant, pass
    expect((await read(one({ create_time: "2026-12-18T10:00:41+00:00" }))).result).toBe("pass");
    expect((await read(one({ create_time: "2026-12-18T12:00:41+02:00" }))).result).toBe("pass");
  });

  it("a campaign created in the very second the token was issued, to the millisecond, passes", async () => {
    const r = await read(one({ create_time: "2026-12-18T10:00:40+00:00" }), {
      issued: "2026-12-18T10:00:40.000Z",
    });
    expect(r.result).toBe("pass");
  });

  it("a definite mismatch is named before a skewed clock can hide it", async () => {
    const r = await read(one({ create_time: "2026-12-18T10:00:40+00:00", subject_line: "x" }));
    expect(r.evidence).toMatchObject({ failed: "title" });
  });

  it("a campaign that was already there before the token proves nothing, even with the right subject", async () => {
    const r = await read(one({ create_time: "2026-11-01T09:00:00+00:00" }));
    expect(r.evidence).toMatchObject({ failed: "object_older_than_token" });
  });

  it("the reported id: none is reported_missing and nothing is sent; another form is malformed and nothing is sent", async () => {
    const none = one();
    expect((await read(none, { reported: null })).evidence).toMatchObject({
      error: "reported_missing",
      object_id: null,
    });
    expect(none.calls).toEqual([]);
    const empty = one();
    expect((await read(empty, { reported: "" })).evidence).toMatchObject({
      error: "reported_missing",
    });
    expect(empty.calls).toEqual([]);
    for (const bad of ["../lists", "a/b", "a b", "x".repeat(21), "é", "a?fields=x"]) {
      const f = one();
      const r = await read(f, { reported: bad });
      expect(r.result, bad).toBe("unknown");
      expect(r.evidence, bad).toMatchObject({ error: "malformed" });
      expect(f.calls, bad).toEqual([]);
    }
  });

  it("an answer for another campaign, or two campaigns, is malformed, never a pass", async () => {
    expect((await read(one({ answer_id: "ffffffffff" }))).evidence).toMatchObject({
      error: "malformed",
    });
    const two = one();
    two.state.mode = "two";
    expect((await read(two)).evidence).toMatchObject({ error: "malformed" });
  });

  it("a broken answer is malformed: a bad data center, a bad time, a status or a list of another form", async () => {
    for (const f of [
      fakeMailchimp([acctA({}, { data_center: "US19" })]),
      fakeMailchimp([acctA({}, { data_center: "us19.evil.io" })]),
      one({ create_time: "yesterday" }),
      one({ status: "Save It" }),
      one({ list_id: "a/b" }),
    ]) {
      const r = await read(f);
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({ error: "malformed" });
    }
  });

  it("a 404 (a deleted campaign, or one of another Mailchimp account) is item_not_found, never a fail", async () => {
    const none = fakeMailchimp([acctA({}, { campaigns: [] })]);
    expect((await read(none)).evidence).toMatchObject({ error: "item_not_found", object_id: null });
    expect(none.calls).toHaveLength(1);
  });

  it("two orgs, two accounts, two data centers: a campaign of org A is not found by org B", async () => {
    const f = fakeMailchimp([
      acctA(),
      {
        org: ORG_B,
        data_center: "us2",
        list_ids: [LIST],
        campaigns: [{ ...DRAFT, id: "bbbbbbbbbb" }],
      },
    ]);
    const forB = await read(f, { org: ORG_B });
    expect(forB.result).toBe("unknown");
    expect(forB.evidence).toMatchObject({ error: "item_not_found" });
    // B's own campaign verifies for B under B's data center, and its key is B's
    const mine = await read(f, { org: ORG_B, reported: "bbbbbbbbbb" });
    expect(mine.result).toBe("pass");
    expect(mine.evidence).toMatchObject({ object_id: "us2/campaign/bbbbbbbbbb" });
    expect(f.calls.map((c) => c.host)).toEqual(["us2.api.mailchimp.com", "us2.api.mailchimp.com"]);
  });

  it("an audience not on the account's stored list is account_mismatch and nothing is sent", async () => {
    const f = fakeMailchimp([acctA({}, { list_ids: ["zz9"] })]); // the list was removed meanwhile
    const r = await read(f);
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "account_mismatch", object_id: null });
    expect(f.calls).toEqual([]);
  });

  it("an unreadable token time is unknown invalid_plan, never a pass", async () => {
    const r = await read(one(), { issued: "not a time" });
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "invalid_plan", failed: null });
  });

  it("no answer is unknown with the port's reason, never a fail", async () => {
    for (const [mode, error] of [
      ["no_credential", "no_credential"],
      ["unavailable", "provider_unavailable"],
      ["truncated", "read_truncated"],
    ] as const) {
      const f = one();
      f.state.mode = mode;
      const r = await read(f);
      expect(r.result, mode).toBe("unknown");
      expect(r.evidence.error, mode).toBe(error);
    }
  });

  it("a plan that is not Mailchimp's is unknown invalid_plan and reads nothing", async () => {
    const f = one();
    const port = f.port(ORG_A, { token_issued_at: T0, reported_object_id: CAMPAIGN });
    const good = plan() as Record<string, unknown>;
    for (const bad of [
      null,
      {},
      { ...good, provider: "webflow" },
      { ...good, list_id: "a/b" },
      { ...good, subject_line: "" },
    ])
      expect(judgeMailchimpCampaign(bad, await port(req())).evidence.error).toBe("invalid_plan");
  });
});

describe("observe_result (ADR-007 §2.4)", () => {
  const ctx = (port: unknown) =>
    ({ snapshot: snap(), action_id: "a1", ports: { [CONNECTOR_READ_PORT]: port } }) as never;
  const ports = (f: ReturnType<typeof fakeMailchimp>, reported: string | null = CAMPAIGN) =>
    f.port(ORG_A, { token_issued_at: T0, reported_object_id: reported });
  it("present with the evidence and the object id on a pass", async () => {
    const f = fakeMailchimp([acctA()]);
    expect(await adapter.observe_result?.(ctx(ports(f)))).toMatchObject({
      kind: "present",
      external_action_id: `us19/campaign/${CAMPAIGN}`,
    });
  });
  it("inconclusive when the campaign is not found or has no id, or there is no port; not_seen on a mismatch", async () => {
    const none = fakeMailchimp([acctA({}, { campaigns: [] })]);
    expect(await adapter.observe_result?.(ctx(ports(none)))).toEqual({
      kind: "inconclusive",
      code: "item_not_found",
    });
    expect(await adapter.observe_result?.(ctx(ports(fakeMailchimp([acctA()]), null)))).toEqual({
      kind: "inconclusive",
      code: "reported_missing",
    });
    expect(await adapter.observe_result?.(ctx(undefined))).toEqual({
      kind: "inconclusive",
      code: "no_port",
    });
    const sent = fakeMailchimp([acctA({ status: "sent" })]);
    expect(await adapter.observe_result?.(ctx(ports(sent)))).toMatchObject({ kind: "not_seen" });
  });
});
