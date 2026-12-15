// The TypeScript SDK checks a signed payload (ADR-018 §2) with its own copies of rules the contract
// also holds: it has no dependency on the contracts package. This test feeds the same samples to
// both and requires the same answer, so the copies cannot drift apart (issue #1394).
import { describe, expect, it } from "vitest";
import {
  ActionTypeName,
  CheckLabel,
  EVIDENCE_LEVELS,
  PublicHost,
  ReceiptIssuer,
} from "../../packages/contracts/src/api/index.js";
import { checkSignedReceiptPayload } from "../../packages/sdk-ts/src/index.js";

const base = {
  iss: "https://api.levyrail.com",
  schema: "levyrail.signed_receipt.v1",
  action_id: "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a01",
  receipt_version: 1,
  type: "cms.publish_post",
  snapshot: { hash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" },
  target: { host: "shop-a.example.com" },
  execution: { status: "SUCCEEDED", closed_at: "2026-12-16T14:00:00.000Z" },
  verification: {
    status: "VERIFIED",
    evidence_level: "verified",
    checks: [{ check: "post_status", result: "pass", checked_at: "2026-12-16T14:00:05.120Z" }],
  },
};
const sdkAccepts = (payload: unknown): boolean => checkSignedReceiptPayload(payload).ok;
const label63 = "a".repeat(63);

const HOSTS = [
  "shop-a.example.com",
  "xn--bcher-kva.de",
  "93.184.216.34",
  "8.8.8.8",
  `${label63}.${label63}.${label63}.${"b".repeat(57)}.com`,
  `${label63}.${label63}.${label63}.${"b".repeat(58)}.com`,
  "shop",
  "localhost",
  "shop.internal",
  "shop.example",
  "a.local",
  "a.test",
  "127.1",
  "a.0x7f",
  "a.123",
  "2130706433",
  "10.0.0.1",
  "172.16.0.1",
  "172.32.0.1",
  "192.168.1.1",
  "100.64.0.1",
  "100.128.0.1",
  "169.254.1.1",
  "192.0.2.1",
  "198.51.100.1",
  "203.0.113.1",
  "198.18.0.1",
  "224.0.0.1",
  "255.255.255.255",
  "0.1.2.3",
  "256.1.1.1",
  "08.8.8.8",
  "8.8.8",
  "8.8.8.8.8",
  "Shop.example.com",
  "shop-.example.com",
  "-shop.example.com",
  "shop..example.com",
  "shop.example.com.",
  "shop.example.com:443",
  "shop.example.com\n",
  "shop_a.example.com",
  "",
  "a.localhost",
  "a.localdomain",
  "a.lan",
  "a.home",
  "a.corp",
  "a.intranet",
  "a.invalid",
  "127.0.0.1",
  "223.255.255.254",
  "100.63.255.255",
  "100.127.0.1",
  "169.253.1.1",
  "172.15.0.1",
  "172.31.255.255",
  "192.0.0.1",
  "192.0.1.1",
  "198.17.0.1",
  "198.19.0.1",
  "198.20.0.1",
  "198.51.101.1",
  "203.0.114.1",
  "8.8.8.255",
  "8.8.8.256",
  `${"a".repeat(64)}.com`,
  "a.0x",
  "a.1a",
  "a.0xg",
];

const ISSUERS = [
  "https://api.levyrail.com",
  "https://api.levyrail.com:8443",
  "http://localhost",
  "http://localhost:8080",
  "http://127.0.0.1:3000",
  "http://api.levyrail.com",
  "https://api.levyrail.com/",
  "https://api.levyrail.com/v1",
  "https://API.levyrail.com",
  "https://api.levyrail.com:123456",
  `https://${[label63, label63, label63, label63].join(".")}`,
  `https://${[label63, label63, label63, label63, label63].join(".")}`,
  "https://",
  "ftp://api.levyrail.com",
  `https://${[label63, label63, label63, label63, "aaa"].join(".")}`,
  `https://${[label63, label63, label63, label63, "aaaa"].join(".")}`,
  "https://api.levyrail.com:12345",
  "https://api.levyrail.com:",
  "https://api.levyrail.com:1",
  "https://localhost",
  "https://api",
  "http://127.0.0.2",
  "https://api.levyrail.com\n",
];

const TYPES = [
  "cms.publish_post",
  "custom.send_invoice_reminder",
  `${"a".repeat(32)}.b`,
  `${"a".repeat(33)}.b`,
  `a.${"b".repeat(64)}`,
  `a.${"b".repeat(65)}`,
  "cms",
  "Cms.publish_post",
  "cms.publish-post",
  "1cms.publish_post",
  "cms.publish.post",
  "a.1b",
  "a._b",
  "_a.b",
  "cms2.publish_post",
  ".b",
  "a.",
  "cms.publish_post\n",
];

const LABELS = [
  "post_status",
  "a",
  `a${"b".repeat(63)}`,
  `a${"b".repeat(64)}`,
  "Post",
  "1a",
  "a-b",
  "",
  "http_200",
  "_a",
  "post_status\n",
];

describe("the SDK's payload check agrees with the contract (issue #1394)", () => {
  it.each(HOSTS)("target.host %j", (host) => {
    expect(sdkAccepts({ ...base, target: { host } })).toBe(PublicHost.safeParse(host).success);
  });

  it.each(ISSUERS)("iss %j", (iss) => {
    expect(sdkAccepts({ ...base, iss })).toBe(ReceiptIssuer.safeParse(iss).success);
  });

  it.each(TYPES)("type %j", (type) => {
    expect(sdkAccepts({ ...base, type })).toBe(ActionTypeName.safeParse(type).success);
  });

  it.each(LABELS)("check label %j", (check) => {
    const checks = [{ check, result: "pass", checked_at: "2026-12-16T14:00:05.120Z" }];
    const payload = { ...base, verification: { ...base.verification, checks } };
    expect(sdkAccepts(payload)).toBe(CheckLabel.safeParse(check).success);
  });

  it.each([...EVIDENCE_LEVELS, "strong", "VERIFIED", "", null])("evidence_level %j", (level) => {
    const payload = { ...base, verification: { ...base.verification, evidence_level: level } };
    const contract = level === null || (EVIDENCE_LEVELS as readonly string[]).includes(level);
    expect(sdkAccepts(payload)).toBe(contract);
  });

  it("the samples cover both answers for every rule", () => {
    for (const [schema, samples] of [
      [PublicHost, HOSTS],
      [ReceiptIssuer, ISSUERS],
      [ActionTypeName, TYPES],
      [CheckLabel, LABELS],
    ] as const) {
      const answers = new Set(samples.map((s) => schema.safeParse(s).success));
      expect(answers).toEqual(new Set([true, false]));
    }
  });
});
