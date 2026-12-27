/**
 * The gallery sample set (`VITE_LEVYRAIL_FAKE_SET=gallery` with `VITE_LEVYRAIL_FAKE_API=1`): a
 * sample agency workspace that reads like real use, for the launch images. Every value is sample
 * data: `example.test` addresses, no real company, ids and hashes made up once and fixed here.
 * It holds the states the images show, each told the way the app tells it:
 * - a post that waits for approval;
 * - a post published and VERIFIED, with the stored read-back evidence (hard rule 6);
 * - a delegated action the agent reported itself, so it is SELF-REPORTED, not verified;
 * - a post whose outcome is UNKNOWN, left for a person to check (hard rule 5);
 * - a post that is queued, with its cost still pending, never 0 (hard rule 7).
 * Development only: main.tsx loads it only when `import.meta.env.DEV` is true.
 *
 * Shelf life: the session and every action end at 2027-01-20T17:00:00Z (`GALLERY_EXPIRES`), and the fake
 * compares that with the real clock. Until then the pending post can be approved and the session
 * is live. After it, approving the pending post answers that the offer has ended, and the images
 * show an expired state: move `GALLERY_EXPIRES` (and the dates near it) forward before retaking them.
 */
import type { FakeAction } from "../fake-api.js";
import type { BudgetStatus } from "../budget.js";

/** When the set's session and offers end (the shelf life above). */
export const GALLERY_EXPIRES = "2027-01-20T17:00:00Z";

/** The sample agency. */
export const GALLERY_WORKSPACE = "Northwind Studio";
export const GALLERY_USER = {
  id: "4d1b7d50-2e19-4fab-ab15-919dac9ef6e0",
  display_name: "Maya Lindqvist",
};
const SITE_HARBOR = "34e6b077-12fa-4b18-95cd-ff476ae3a250";
const SITE_ORCHARD = "f3e5e683-5499-4e47-af8b-8f3c6b473667";
/** The sample sites' public hosts. */
const SITE_HOST: Readonly<Record<string, string>> = {
  [SITE_HARBOR]: "harbor-kitchen.example.test",
  [SITE_ORCHARD]: "orchard-books.example.test",
};
const WORKFLOW = "19647d90-bf10-4885-a55e-392394325a1c";

const HASH = {
  pending: "267a73975d79253604a0827567674f07fc2aa37f3202c6cab8bda79c505deef9",
  verified: "650c339ff241f241281480e20a417cc7cc196bfbdaef8d33eca58ce70b456abb",
  self: "f39cb163abf0dff225773cf0bd42b8c6dcf7117e364bcae6941a2ee7bf2d786d",
  unknown: "5a516784d5e689fc54bdf1ce6e0374a56175bb70a425b5615106526b6716f871",
  queued: "6b690c1b83a983bf0366c4b52a30b922f94eb684ef96217a0353a62aa3a2fcb2",
  body: "998f393ffa73e742039be2f776f70f329c1cc34a8c3de6c64c29fca387e52d1c",
};

type Status = FakeAction["status"];

function post(
  id: string,
  site: string,
  postId: string,
  hash: string,
  status: Status["status"],
  more: Partial<Status>,
): Status {
  return {
    action_id: id,
    workflow_id: WORKFLOW,
    type: "cms.publish_post",
    execution_mode: "managed",
    sandbox: false,
    evidence_level: null,
    site_id: site,
    post_id: postId,
    status,
    snapshot_hash: hash,
    expires_at: GALLERY_EXPIRES,
    closed_at: null,
    undoes: null,
    undo: null,
    undone_by: null,
    ...more,
  };
}

const VERIFIED_ID = "5115deed-d8be-45d2-b743-ba1bd17acf1d";
const VERIFIED_LINK = "https://harbor-kitchen.example.test/2027/01/winter-menu";

/** Newest first, the order the server lists in (api-spec §1.9). */
export function galleryActions(): FakeAction[] {
  const actions: FakeAction[] = [
    {
      status: post(
        "1d63e74d-2ffc-46a4-8e30-13e541ff4ab1",
        SITE_ORCHARD,
        "318",
        HASH.pending,
        { authorization: "PENDING", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
        {},
      ),
      content: {
        title: "Five apple varieties to plant this spring",
        content:
          "Our growers picked five varieties that do well in cool, wet springs. Each one is listed with its harvest month and how much room it needs.",
      },
    },
    {
      status: post(
        VERIFIED_ID,
        SITE_HARBOR,
        "1204",
        HASH.verified,
        { authorization: "AUTHORIZED", execution: "SUCCEEDED", verification: "VERIFIED" },
        { evidence_level: "verified", closed_at: "2027-01-18T10:04:12Z" },
      ),
      content: {
        title: "Our winter menu is here",
        content:
          "Three new dishes join the menu this week, all made with fish from the morning boats. The kitchen is open from noon until ten.",
      },
      approval: {
        action_id: VERIFIED_ID,
        decision: "approve",
        snapshot_hash: HASH.verified,
        approver: { user_id: GALLERY_USER.id, display_name: GALLERY_USER.display_name },
        decided_at: "2027-01-18T10:03:41Z",
      },
      results: [
        {
          result_id: "d77a4a46-53d9-4a88-a3b7-c8b9468c2482",
          check: "rest_readback",
          result: "pass",
          checked_at: "2027-01-18T10:04:19Z",
          evidence: {
            fetched_at: "2027-01-18T10:04:18Z",
            post_id: "1204",
            status: "publish",
            modified_gmt: "2027-01-18T10:04:11",
            content_hash: HASH.body,
            expected_content_hash: HASH.body,
            checks: { post_id: true, published: true, content: true },
            link: VERIFIED_LINK,
            error: null,
          },
        },
        {
          result_id: "5f65dc2c-7749-4e48-8f7d-c7575cedc39f",
          check: "public_url",
          result: "pass",
          checked_at: "2027-01-18T10:04:22Z",
          evidence: {
            fetched_at: "2027-01-18T10:04:21Z",
            url: VERIFIED_LINK,
            final_url: VERIFIED_LINK,
            redirects: [],
            http_status: 200,
            address_class: "public",
            body_bytes: 48213,
            body_sha256: "c41f0e8a7d2b95e36a1f4c08b7d9e2a35f61c0d84b2e7a91f3c5d06e8b4a2f17",
            markers: { postid_class: true, title: true },
            error: null,
          },
        },
      ],
      cost: {
        currency: "USD",
        lines: [
          {
            kind: "generation",
            operation_id: "op_7Hq2Lx9",
            cost_status: "RECONCILED",
            amount: { state: "known", amount_micros: "42118", basis: "provider_billing" },
          },
          {
            kind: "publish",
            operation_id: null,
            cost_status: "NOT_APPLICABLE",
            amount: { state: "not_applicable", note: "Publishing has no provider fee." },
          },
        ],
        total: { state: "known", amount_micros: "42118" },
      },
    },
    {
      status: {
        ...post(
          "d2bceb81-1d05-42ea-920f-bed88d8c6d20",
          SITE_HARBOR,
          "0",
          HASH.self,
          { authorization: "AUTHORIZED", execution: "SUCCEEDED", verification: "NOT_CHECKED" },
          { evidence_level: "self_reported", closed_at: "2027-01-17T15:22:40Z" },
        ),
        type: "http.request",
        workflow_id: null,
        site_id: null,
        post_id: null,
        execution_mode: "delegated",
      },
      target: { host: "crm.example.test" },
      content: { note: "Add the winter menu launch to the newsletter list." },
    },
    {
      status: post(
        "16a9e76b-6378-4645-82bb-488f4df3e6b7",
        SITE_ORCHARD,
        "311",
        HASH.unknown,
        { authorization: "AUTHORIZED", execution: "UNKNOWN", verification: "NOT_CHECKED" },
        {},
      ),
      content: {
        title: "Opening hours over the holidays",
        content:
          "The farm shop closes on the first two days of the year. From the third, we are open every day from nine.",
      },
      cost: {
        currency: "USD",
        lines: [
          {
            kind: "generation",
            operation_id: "op_3Rt8Kp1",
            cost_status: "PENDING",
            amount: { state: "pending", reserved_micros: "60000" },
          },
        ],
        total: { state: "pending", known_micros: "0" },
      },
    },
    {
      status: post(
        "0c7a52e4-93b1-4d6f-8a2e-5b1f9c3d7e60",
        SITE_HARBOR,
        "1199",
        HASH.queued,
        { authorization: "AUTHORIZED", execution: "QUEUED", verification: "NOT_CHECKED" },
        {},
      ),
      content: {
        title: "Meet the team behind the bar",
        content:
          "Our new bar manager shares the three drinks she is proudest of. Each one uses something grown within twenty miles.",
      },
      cost: {
        currency: "USD",
        lines: [
          {
            kind: "generation",
            operation_id: "op_9Wm4Zc6",
            cost_status: "RESERVED",
            amount: { state: "pending", reserved_micros: "60000" },
          },
        ],
        total: { state: "pending", known_micros: "0" },
      },
    },
  ];
  // Each site's public host, as a receipt names it (R10-F2), so the action page leads with the
  // site's name rather than its id (C12's re-shoot, ops #5 8114806430).
  return actions.map((a) => {
    const host = a.status.site_id === null ? undefined : SITE_HOST[a.status.site_id];
    return host === undefined || a.target !== undefined ? a : { ...a, target: { host } };
  });
}

/** About 40% of the month's limit spent, a little held: realistic, and never all zeros. */
export function galleryBudget(base: BudgetStatus): BudgetStatus {
  return {
    ...base,
    period: { start: "2027-01-01T00:00:00Z", end: "2027-02-01T00:00:00Z" },
    limit_micros: "50000000",
    spent_micros: "19842118",
    held_micros: "120000",
    available_micros: "30037882",
    blocked: false,
    blocked_reason: null,
  };
}
