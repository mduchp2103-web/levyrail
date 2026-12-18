// The Mailchimp connect contract (docs/api-spec-v1.md §6.6g; docs/connectors/mailchimp.md §5,
// D-m1 to D-m4): what the person may send, that nothing in the body can name a host, that the forms
// agree with the database and the adapter, and that the read-only paste of §6.6a stays closed.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CreateConnectorAccountRequest,
  MAILCHIMP_API_KEY,
  MAILCHIMP_AUDIENCE_ID,
  MAILCHIMP_AUDIENCES_MAX,
  MailchimpConnectRequest,
} from "../../packages/contracts/src/api/index.js";
import { DATA_CENTER } from "../../packages/connectors-verified/src/index.js";
import { loadDoc, loadSpec } from "./doc.js";

const KEY = `${"0123456789abcdef".repeat(2)}-us19`;
const body = {
  label: "Newsletter",
  secret: KEY,
  audience_ids: ["a1b2c3d4e5", "f6a7b8c9d0"],
  writes_acknowledged: true,
};
const ok = (b: unknown): boolean => MailchimpConnectRequest.safeParse(b).success;

describe("MailchimpConnectRequest", () => {
  it("accepts a key with its data center, 1 to 20 distinct audiences and the acknowledgement", () => {
    expect(ok(body)).toBe(true);
    expect(ok({ ...body, audience_ids: ["a"] })).toBe(true);
    const twenty = Array.from({ length: MAILCHIMP_AUDIENCES_MAX }, (_, i) => `list${i}`);
    expect(ok({ ...body, audience_ids: twenty })).toBe(true);
    expect(ok({ ...body, secret: `${"f".repeat(32)}-us1` })).toBe(true);
  });

  it("takes the data center only as `us` and one or two digits, so no body names another host", () => {
    for (const secret of [
      `${"a".repeat(32)}-us123`,
      `${"a".repeat(32)}-eu1`,
      `${"a".repeat(32)}-us`,
      `${"a".repeat(32)}-us1.evil.example`,
      `${"a".repeat(32)}-us1/`,
      `${"a".repeat(32)}-US1`,
      "a".repeat(32),
      `${"a".repeat(31)}-us1`,
      `${"a".repeat(33)}-us1`,
      `${"A".repeat(32)}-us1`,
      ` ${KEY}`,
      `${KEY}\n`,
      "",
    ])
      expect(ok({ ...body, secret }), secret).toBe(false);
    expect(ok({ ...body, host: "us19.api.mailchimp.com" })).toBe(false);
    expect(ok({ ...body, data_center: "us19" })).toBe(false);
  });

  it("refuses no audience, more than 20, a repeated one and one of another form", () => {
    expect(ok({ ...body, audience_ids: [] })).toBe(false);
    const many = Array.from({ length: MAILCHIMP_AUDIENCES_MAX + 1 }, (_, i) => `list${i}`);
    expect(ok({ ...body, audience_ids: many })).toBe(false);
    expect(ok({ ...body, audience_ids: ["a1b2", "a1b2"] })).toBe(false);
    for (const id of ["A1B2", "a".repeat(21), "", "a-b", "../x", 12])
      expect(ok({ ...body, audience_ids: [id] }), String(id)).toBe(false);
    expect(ok({ ...body, audience_ids: "a1b2" })).toBe(false);
  });

  it("accepts the acknowledgement only as literally true", () => {
    for (const writes_acknowledged of [false, "true", 1, null, undefined])
      expect(ok({ ...body, writes_acknowledged }), String(writes_acknowledged)).toBe(false);
  });

  it("is closed and takes no tenant or provider from the body", () => {
    for (const extra of [{ org_id: "x" }, { provider: "mailchimp" }, { account_id: "1" }])
      expect(ok({ ...body, ...extra }), JSON.stringify(extra)).toBe(false);
    for (const field of Object.keys(body)) {
      const without = Object.fromEntries(Object.entries(body).filter(([k]) => k !== field));
      expect(ok(without), field).toBe(false);
    }
    expect(ok({ ...body, label: "" })).toBe(false);
    expect(ok({ ...body, label: "a".repeat(81) })).toBe(false);
    expect(ok({ ...body, label: "two\nlines" })).toBe(false);
  });
});

describe("the forms agree with the database and the adapter", () => {
  const migration = readFileSync(
    fileURLToPath(new URL("../../packages/db/drizzle/0138_connector_set_b.sql", import.meta.url)),
    "utf8",
  );

  it("audience ids are the form and the cap of the account row's CHECK", () => {
    expect(migration).toContain(`'${MAILCHIMP_AUDIENCE_ID.source}', ${MAILCHIMP_AUDIENCES_MAX})`);
  });

  it("every data center the key can carry is one the adapter and the host CHECK accept", () => {
    expect(migration).toContain("'^[a-z]{2,3}[0-9]{1,2}\\.api\\.mailchimp\\.com$'");
    for (const dc of ["us1", "us9", "us10", "us99"]) {
      expect(MAILCHIMP_API_KEY.test(`${"a".repeat(32)}-${dc}`), dc).toBe(true);
      expect(DATA_CENTER.test(dc), dc).toBe(true);
    }
  });
});

describe("the read-only paste of §6.6a stays closed", () => {
  it("does not take Mailchimp or its fields", () => {
    const paste = { label: "x", secret: KEY, read_only_confirmed: true };
    expect(CreateConnectorAccountRequest.safeParse({ ...paste, provider: "stripe" }).success).toBe(
      true,
    );
    expect(
      CreateConnectorAccountRequest.safeParse({ ...paste, provider: "mailchimp" }).success,
    ).toBe(false);
    expect(
      CreateConnectorAccountRequest.safeParse({ ...paste, provider: "stripe", audience_ids: ["a"] })
        .success,
    ).toBe(false);
  });
});

describe("POST /v1/connectors/mailchimp/connect in the document", () => {
  const doc = loadDoc();
  const op = doc.paths["/v1/connectors/mailchimp/connect"]?.post as Record<string, unknown> & {
    requestBody?: { content?: Record<string, { schema?: Record<string, unknown> }> };
    responses?: Record<string, { content?: Record<string, { schema?: Record<string, unknown> }> }>;
    parameters?: { name?: string; in?: string; required?: boolean }[];
  };

  it("is a planned session route of the dashboard", () => {
    expect(op).toBeDefined();
    expect(op.operationId).toBe("connectMailchimp");
    expect(op["x-levyrail-status"]).toBe("planned");
    expect(op["x-levyrail-audience"]).toBe("dashboard");
    expect(op["x-levyrail-kind"]).toBe("session");
  });

  it("takes the closed body and answers the account, never the key", () => {
    expect(op.requestBody?.content?.["application/json"]?.schema).toEqual({
      $ref: "#/components/schemas/MailchimpConnectRequest",
    });
    expect(op.responses?.["201"]?.content?.["application/json"]?.schema).toEqual({
      $ref: "#/components/schemas/ConnectorAccount",
    });
    const req = doc.components.schemas["MailchimpConnectRequest"] as {
      additionalProperties?: unknown;
      required?: string[];
    };
    expect(req.additionalProperties).toBe(false);
    expect([...(req.required ?? [])].sort()).toEqual(
      ["audience_ids", "label", "secret", "writes_acknowledged"].sort(),
    );
    const account = JSON.stringify(doc.components.schemas["ConnectorAccount"]);
    expect(account).not.toMatch(/secret|credential_ref/);
  });

  it("asks for the CSRF token and lists its problem answers", () => {
    const csrf = (op.parameters ?? []).find((p) => p.name === "X-CSRF-Token");
    expect(csrf?.in).toBe("header");
    expect(csrf?.required).toBe(true);
    for (const status of ["400", "403", "409", "422", "429", "503"])
      expect(op.responses?.[status], status).toBeDefined();
    const said = JSON.stringify(op.responses);
    for (const code of [
      "connector_exists",
      "credential_refused",
      "rate_limited",
      "provider_unavailable",
      "service_unavailable",
      "insufficient_role",
      "csrf_failed",
    ])
      expect(said, code).toContain(code);
    const ids = (
      doc.components.schemas["MailchimpConnectRequest"] as {
        properties: Record<string, Record<string, unknown>>;
      }
    ).properties["audience_ids"];
    expect(ids?.["uniqueItems"]).toBe(true);
  });
});

describe("docs/api-spec-v1.md §6.6g", () => {
  const spec = loadSpec();
  const section = spec.slice(spec.indexOf("### 6.6g"), spec.indexOf("### 6.7 "));

  it("lists the route as planned and states the rules the gate checks", () => {
    expect(spec).toMatch(
      /\| `POST \/v1\/connectors\/mailchimp\/connect` +\| session \| .*`planned`/,
    );
    for (const text of [
      "`^[0-9a-f]{32}-us[0-9]{1,2}$`",
      "`^[0-9a-z]{1,20}$`",
      "`writes_acknowledged`: exactly `true`",
      "`GET /3.0/?fields=account_id`",
      "`LEVYRAIL_MAILCHIMP_CONNECT`",
      "never from the body (hard rule 2)",
      "`409 connector_exists`",
      "`422 credential_refused`",
      "`503 provider_unavailable`",
      "`403 insufficient_role`",
      "`packages/bounded-http`",
      "no redirect\n  followed",
      "It is `off` by default",
      "`^[0-9a-z]{1,64}$`",
      "ten per org per\nhour",
      "**The audiences are not read at connect**",
      "It can never give a false one.",
      "a `4xx` other than `429`",
      "**Before the switch goes on.**",
      "**Tests the route's PR carries**",
    ])
      expect(section, text).toContain(text);
  });
});
