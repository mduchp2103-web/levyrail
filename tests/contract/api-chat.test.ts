// Chat approval and alert settings (docs/api-spec-v1.md §4.15; docs/debut/f2-chat-approval-spec.md
// §2, §5, §7; C4 7496136942 and 7500446683). Every negative case changes one part of a valid
// example. The routes are session routes; who the user is comes from the session, never a body.
import { describe, expect, it } from "vitest";
import {
  ChatIdentity,
  ChatIdentityList,
  ChatLink,
  ConfirmEmailCheckRequest,
  CreateChatLinkRequest,
  CreateEmailCheckRequest,
  EmailCheckAccepted,
  EmailCheckResult,
  NotificationSettings,
  PutNotificationSettingsRequest,
} from "../../packages/contracts/src/api/index.js";

const T = "2026-12-08T10:00:00.000Z";
const ID = "01900000-0000-7000-8000-000000000001";
const TOKEN = "q".repeat(43);

describe("POST /v1/chat/links", () => {
  it("takes a provider and nothing else", () => {
    expect(CreateChatLinkRequest.safeParse({ provider: "telegram" }).success).toBe(true);
    expect(CreateChatLinkRequest.safeParse({ provider: "slack" }).success).toBe(true);
    expect(CreateChatLinkRequest.safeParse({ provider: "email" }).success).toBe(false);
    expect(CreateChatLinkRequest.safeParse({}).success).toBe(false);
    // The user is the session's, never the body's (hard rule 2).
    expect(CreateChatLinkRequest.safeParse({ provider: "telegram", user_id: ID }).success).toBe(
      false,
    );
  });

  it("answers a 10-character Crockford base-32 code", () => {
    const ok = (code: string) => ChatLink.safeParse({ code, expires_at: T }).success;
    expect(ok("0123456789")).toBe(true);
    expect(ok("ABCDEFGHJK")).toBe(true);
    expect(ok("MNPQRSTVWX")).toBe(true);
    expect(ok("YZYZYZYZYZ")).toBe(true);
    for (const bad of ["ABCDEFGHJI", "ABCDEFGHJL", "ABCDEFGHJO", "ABCDEFGHJU"]) {
      expect(ok(bad)).toBe(false);
    }
    expect(ok("abcdefghjk")).toBe(false);
    expect(ok("012345678")).toBe(false);
    expect(ok("0123456789A")).toBe(false);
    expect(ChatLink.safeParse({ code: "0123456789", expires_at: T, extra: 1 }).success).toBe(false);
  });
});

describe("chat identities", () => {
  const live = {
    id: ID,
    provider: "telegram",
    destination_label: "@anna",
    state: "live",
    linked_at: T,
    revoked_at: null,
  };

  it("has revoked_at exactly when revoked", () => {
    expect(ChatIdentity.safeParse(live).success).toBe(true);
    expect(ChatIdentity.safeParse({ ...live, state: "pending" }).success).toBe(true);
    expect(ChatIdentity.safeParse({ ...live, state: "revoked", revoked_at: T }).success).toBe(true);
    expect(ChatIdentity.safeParse({ ...live, state: "revoked" }).success).toBe(false);
    expect(ChatIdentity.safeParse({ ...live, revoked_at: T }).success).toBe(false);
  });

  it("shows a label of at most 64 characters, never a token", () => {
    expect(ChatIdentity.safeParse({ ...live, destination_label: "x".repeat(64) }).success).toBe(
      true,
    );
    expect(ChatIdentity.safeParse({ ...live, destination_label: "x".repeat(65) }).success).toBe(
      false,
    );
    expect(ChatIdentity.safeParse({ ...live, destination_label: "" }).success).toBe(false);
    expect(ChatIdentity.safeParse({ ...live, token: "secret" }).success).toBe(false);
    expect(ChatIdentity.safeParse({ ...live, external_id: "42" }).success).toBe(false);
  });

  it("may show its own chat as destination: printable ASCII, 1 to 128 characters", () => {
    expect(ChatIdentity.safeParse({ ...live, destination: "123456789" }).success).toBe(true);
    expect(ChatIdentity.safeParse({ ...live, destination: "x".repeat(128) }).success).toBe(true);
    for (const bad of ["", "x".repeat(129), "12 34", "12\n", "é", 42, null])
      expect(ChatIdentity.safeParse({ ...live, destination: bad }).success, String(bad)).toBe(
        false,
      );
  });

  it("lists at most 20", () => {
    const list = (n: number) => ({ identities: Array.from({ length: n }, () => live) });
    expect(ChatIdentityList.safeParse(list(0)).success).toBe(true);
    expect(ChatIdentityList.safeParse(list(20)).success).toBe(true);
    expect(ChatIdentityList.safeParse(list(21)).success).toBe(false);
  });
});

describe("notification settings", () => {
  const dest = {
    channel: "telegram",
    destination: "-1001234567890",
    events: ["kill_switch_on", "anomaly_alert"],
    enabled: true,
  };
  const body = {
    chat_enabled: true,
    chat_ceiling: { amount_micros: "50000000", currency: "EUR" },
    destinations: [
      dest,
      { channel: "slack", destination: "C0123ABCD", events: ["anomaly_alert"], enabled: true },
      {
        channel: "email",
        destination: "ops@example.com",
        events: ["verification_mismatch"],
        enabled: false,
      },
    ],
  };
  const put = (v: unknown) => PutNotificationSettingsRequest.safeParse(v).success;

  it("takes the whole object", () => {
    expect(put(body)).toBe(true);
    expect(put({ ...body, chat_ceiling: null })).toBe(true);
    expect(put({ ...body, destinations: [] })).toBe(true);
    expect(put({ chat_enabled: true, chat_ceiling: null })).toBe(false);
    expect(put({ ...body, org_id: ID })).toBe(false);
  });

  it("keeps money an integer string in one currency (hard rule 1)", () => {
    const ceiling = (c: unknown) => put({ ...body, chat_ceiling: c });
    expect(ceiling({ amount_micros: 50000000, currency: "EUR" })).toBe(false);
    expect(ceiling({ amount_micros: "50.5", currency: "EUR" })).toBe(false);
    expect(ceiling({ amount_micros: "050", currency: "EUR" })).toBe(false);
    expect(ceiling({ amount_micros: "9223372036854775808", currency: "EUR" })).toBe(false);
    expect(ceiling({ amount_micros: "1", currency: "eur" })).toBe(false);
    expect(ceiling({ amount_micros: "1" })).toBe(false);
  });

  it("refuses an id in a request destination", () => {
    expect(put({ ...body, destinations: [{ ...dest, id: ID }] })).toBe(false);
  });

  it("needs each event once, at least one, from the three", () => {
    const events = (e: unknown) => put({ ...body, destinations: [{ ...dest, events: e }] });
    expect(events(["verification_mismatch"])).toBe(true);
    expect(events([])).toBe(false);
    expect(events(["anomaly_alert", "anomaly_alert"])).toBe(false);
    // Approval prompts go to linked identities only, never to a destination (F2 §3).
    expect(events(["approval_pending"])).toBe(false);
  });

  it("takes weekly_report on an email destination only (ADR-027 §2.4 item 1)", () => {
    const email = { channel: "email", destination: "ops@example.com", enabled: true };
    const on = (d: object, events: unknown) => put({ ...body, destinations: [{ ...d, events }] });
    expect(on(email, ["weekly_report"])).toBe(true);
    expect(
      on(email, ["anomaly_alert", "kill_switch_on", "verification_mismatch", "weekly_report"]),
    ).toBe(true);
    expect(on(email, ["weekly_report", "weekly_report"])).toBe(false);
    expect(on(dest, ["weekly_report"])).toBe(false);
    expect(on(dest, ["anomaly_alert", "weekly_report"])).toBe(false);
    expect(on({ ...dest, channel: "slack", destination: "C0123ABCD" }, ["weekly_report"])).toBe(
      false,
    );
    const answer = (channel: string, destination: string) =>
      NotificationSettings.safeParse({
        chat_enabled: true,
        chat_ceiling: null,
        destinations: [{ id: ID, channel, destination, events: ["weekly_report"], enabled: true }],
      }).success;
    expect(answer("email", "ops@example.com")).toBe(true);
    expect(answer("telegram", "-1001234567890")).toBe(false);
  });

  it("allows at most 20 destinations", () => {
    expect(put({ ...body, destinations: Array.from({ length: 20 }, () => dest) })).toBe(true);
    expect(put({ ...body, destinations: Array.from({ length: 21 }, () => dest) })).toBe(false);
  });

  it("checks the form of a destination for its channel", () => {
    const d = (channel: string, destination: string) =>
      put({ ...body, destinations: [{ ...dest, channel, destination }] });
    expect(d("telegram", "123456789")).toBe(true);
    expect(d("telegram", "@anna")).toBe(false);
    expect(d("telegram", "0")).toBe(false);
    expect(d("slack", "G0123ABCD")).toBe(true);
    expect(d("slack", "#general")).toBe(false);
    expect(d("email", "a@b.example")).toBe(true);
    expect(d("email", "not-an-address")).toBe(false);
    expect(d("email", `${"a".repeat(250)}@b.example`)).toBe(false);
    expect(d("sms", "+48123456789")).toBe(false);
  });

  it("answers every destination with its id", () => {
    const answer = {
      ...body,
      destinations: body.destinations.map((x) => ({ ...x, id: ID })),
    };
    expect(NotificationSettings.safeParse(answer).success).toBe(true);
    expect(NotificationSettings.safeParse(body).success).toBe(false);
    // An answer's amount is not bounded to 64 bits (OutMicros), but still an integer string.
    expect(
      NotificationSettings.safeParse({
        ...answer,
        chat_ceiling: { amount_micros: "99999999999999999999", currency: "EUR" },
      }).success,
    ).toBe(true);
    expect(
      NotificationSettings.safeParse({
        ...answer,
        chat_ceiling: { amount_micros: 1, currency: "EUR" },
      }).success,
    ).toBe(false);
  });
});

describe("e-mail check", () => {
  it("takes one address", () => {
    expect(CreateEmailCheckRequest.safeParse({ email: "ops@example.com" }).success).toBe(true);
    expect(CreateEmailCheckRequest.safeParse({ email: "nope" }).success).toBe(false);
    expect(
      CreateEmailCheckRequest.safeParse({ email: "ops@example.com", user_id: ID }).success,
    ).toBe(false);
    expect(EmailCheckAccepted.safeParse({ expires_at: T }).success).toBe(true);
    expect(EmailCheckAccepted.safeParse({ expires_at: T, token: TOKEN }).success).toBe(false);
  });

  it("is confirmed by POST with the token in the body (C4 7500446683)", () => {
    expect(ConfirmEmailCheckRequest.safeParse({ token: TOKEN }).success).toBe(true);
    expect(ConfirmEmailCheckRequest.safeParse({ token: "q".repeat(42) }).success).toBe(false);
    expect(ConfirmEmailCheckRequest.safeParse({ token: `${"q".repeat(42)}=` }).success).toBe(false);
    expect(ConfirmEmailCheckRequest.safeParse({}).success).toBe(false);
    expect(EmailCheckResult.safeParse({ state: "verified" }).success).toBe(true);
    expect(EmailCheckResult.safeParse({ state: "pending" }).success).toBe(false);
  });
});
