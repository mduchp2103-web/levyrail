// The receipt's evidence allowlist (Codex reviews of #128), as a pure function: stored evidence
// is never sent verbatim — typed, bounded, known codes only, the persisted address class.
import { ActionReceipt } from "@levyrail/contracts";
import { expect, it } from "vitest";
import { verificationItem } from "../src/receipt-json.js";

const T = "2027-03-04T10:00:00.000Z";
const ID = "01900000-0000-7000-8000-000000000001";
type Check = "rest_readback" | "public_url";
const item = (check: Check, stored: unknown, addressClass: string | null = null) =>
  verificationItem({ id: ID, check, result: "unknown", evidence: stored, addressClass }, T)[0];

const hostile = {
  fetched_at: "+010000-01-01T00:00:00Z",
  url: "https://u:pw@a1.example/p/?token=s3cret#frag",
  final_url: "javascript:alert(1)",
  redirects: [
    { status: 301, location: "ftp://a1.example/1" },
    { status: 301.5, location: "https://a1.example/2" },
    "junk",
    { status: 302, location: "https://a1.example/4?q=1" },
    { status: 99999, location: "https://a1.example/5" },
  ],
  http_status: -5,
  address_class: "public",
  body_bytes: -1,
  body_sha256: "not-a-hash",
  markers: { postid_class: "maybe", title: true },
  error: "connect_refused_10_0_0_5",
  raw_body: "<html>secret</html>",
  ip: "10.0.0.5",
  request_headers: { authorization: "Basic xyz" },
};

it.each<[string, Check, unknown, string | null, Record<string, unknown>]>([
  [
    "hostile public_url: URLs cut, statuses bounded, code-shaped unknown error, DB class wins",
    "public_url",
    hostile,
    "dev_allowed",
    {
      fetched_at: T, // year 10000 is not RFC 3339 → the row time
      url: "https://a1.example/p/",
      final_url: null,
      redirects: [
        { status: 301, location: null }, // kept: it explains a blocked redirect
        { status: 302, location: "https://a1.example/4" },
      ],
      http_status: null,
      address_class: "dev_allowed",
      body_bytes: null,
      body_sha256: null,
      markers: null,
      error: "unrecognised",
    },
  ],
  [
    "public_url without a JSON class keeps the persisted dev_allowed",
    "public_url",
    { error: "timeout" },
    "dev_allowed",
    { address_class: "dev_allowed", error: "timeout", fetched_at: T },
  ],
  [
    "a JSON class is ignored when the column is empty",
    "public_url",
    { address_class: "dev_allowed" },
    null,
    { address_class: null },
  ],
  [
    "rest_readback: CMS strings by pattern, impossible date, unknown code",
    "rest_readback",
    {
      fetched_at: "2027-02-30T00:00:00Z",
      post_id: "1<script>",
      status: "<script>alert(1)</script>",
      modified_gmt: "not a time\u0001",
      error: "auth_failed_for_admin",
    },
    null,
    { fetched_at: T, post_id: null, status: null, modified_gmt: null, error: "unrecognised" },
  ],
  [
    "evidence that is an array or a string is an empty, valid evidence",
    "rest_readback",
    ["a", "b"],
    null,
    { fetched_at: T, link: null, checks: null, error: null },
  ],
  [
    "a known verifier code passes through",
    "rest_readback",
    { error: "read_failed" },
    null,
    { error: "read_failed" },
  ],
  [
    "another check's code is unrecognised",
    "rest_readback",
    { error: "timeout" },
    null,
    { error: "unrecognised" },
  ],
])("%s", (_name, check, stored, cls, expected) => {
  const out = item(check, stored, cls);
  expect(out?.evidence).toMatchObject(expected);
  // Every item fits the contract, and nothing outside the allowlist leaks.
  const parsed = ActionReceipt.shape.verification.shape.results.element.safeParse(out);
  expect(parsed.success).toBe(true);
  const text = JSON.stringify(out);
  for (const leak of [
    "s3cret",
    "pw@",
    "frag",
    "raw_body",
    "10.0.0.5",
    "Basic xyz",
    "javascript",
    "q=1",
    "<script>",
    "connect_refused",
  ])
    expect(text).not.toContain(leak);
});

it("an unknown check is never disclosed", () => {
  expect(
    verificationItem(
      { id: ID, check: "other", result: "pass", evidence: {}, addressClass: null },
      T,
    ),
  ).toEqual([]);
});

it("dates: years 0001–0099 are real; impossible WordPress times are null; offsets never leave 0001–9999", () => {
  expect(item("public_url", { fetched_at: "0050-06-01T00:00:00Z" })?.evidence).toMatchObject({
    fetched_at: "0050-06-01T00:00:00.000Z",
  });
  expect(item("public_url", { fetched_at: "0001-01-01T00:30:00+01:00" })?.evidence).toMatchObject({
    fetched_at: T, // would be year 0000 after the offset → the row time
  });
  expect(item("rest_readback", { modified_gmt: "2027-13-45T99:99:99" })?.evidence).toMatchObject({
    modified_gmt: null,
  });
  expect(item("rest_readback", { modified_gmt: "2028-02-29T23:59:59" })?.evidence).toMatchObject({
    modified_gmt: "2028-02-29T23:59:59",
  });
});

it("only own properties are read: nothing inherited reaches the receipt", () => {
  const inherited = Object.create({ error: "timeout", url: "https://a1.example/x" }) as object;
  expect(item("public_url", inherited)?.evidence).toMatchObject({ error: null, url: null });
});

it("the contract itself refuses what the serializer never produces (OpenAPI is generated from it)", () => {
  const evidence = item("public_url", {})?.evidence as Record<string, unknown>;
  const schema = ActionReceipt.shape.verification.shape.results.element;
  const ok = (e: Record<string, unknown>) =>
    schema.safeParse({
      result_id: ID,
      check: "public_url",
      result: "unknown",
      checked_at: T,
      evidence: e,
    }).success;
  expect(ok(evidence)).toBe(true);
  for (const url of [
    "javascript:alert(1)",
    "https://u:pw@a.example/x",
    "https://a.example/x?token=1",
    "https://a.example/x#f",
    "",
    "file:///etc/passwd",
  ])
    expect(ok({ ...evidence, url })).toBe(false);
  expect(ok({ ...evidence, redirects: [{ status: 301, location: "file:///etc/passwd" }] })).toBe(
    false,
  );
});
