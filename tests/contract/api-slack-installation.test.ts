// F2 §6 (docs/api-spec-v1.md §4.15, "Slack installation"): an org installs Levyrail's Slack app
// once, per workspace. The four routes are `implemented` since they are served. Every negative case
// changes one part of a valid example.
import { PROBLEMS } from "../../packages/contracts/src/problem.js";
import {
  SlackInstallStartResponse,
  SlackInstallationRead,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";
import { loadDoc, loadSpec } from "./doc.js";

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;
const A1 = "01900000-0000-7000-8000-0000000000a1";
const AUTHORIZE =
  "https://slack.com/oauth/v2/authorize?client_id=1.2&scope=chat%3Awrite%2Cim%3Awrite%2Cim%3Ahistory&state=s";

describe("POST /v1/chat/slack/install", () => {
  it("answers the address of Slack's consent page, and nothing else", () => {
    expect(SlackInstallStartResponse.safeParse({ authorize_url: AUTHORIZE }).error).toBeUndefined();
    expect(ok(SlackInstallStartResponse, {})).toBe(false);
    expect(ok(SlackInstallStartResponse, { authorize_url: AUTHORIZE, state: "s" })).toBe(false);
  });

  it("is an https address on one line", () => {
    for (const bad of [
      "http://slack.com/oauth/v2/authorize",
      "slack.com/oauth/v2/authorize",
      "https://",
      "https://slack.com/oauth v2",
      "https://slack.com/\nx",
      `https://${"a".repeat(2041)}`,
      "",
      42,
      null,
    ])
      expect(ok(SlackInstallStartResponse, { authorize_url: bad }), String(bad)).toBe(false);
  });
});

describe("GET and DELETE /v1/chat/slack/installation", () => {
  const live = { id: A1, team_id: "T024BE7LD", installed_at: "2026-12-09T18:00:00.000Z" };

  it("is the org's live installation or null (null is also the answer of a revoke)", () => {
    expect(SlackInstallationRead.safeParse({ installation: live }).error).toBeUndefined();
    expect(ok(SlackInstallationRead, { installation: null })).toBe(true);
    expect(ok(SlackInstallationRead, {})).toBe(false);
  });

  it("names a workspace by its team id: T and 2 to 20 upper-case letters or digits", () => {
    const team = (team_id: unknown) =>
      ok(SlackInstallationRead, { installation: { ...live, team_id } });
    expect(team("T00")).toBe(true);
    expect(team(`T${"A".repeat(20)}`)).toBe(true);
    for (const bad of [
      "T0",
      `T${"A".repeat(21)}`,
      "t024BE7LD",
      "T024be7ld",
      "E024BE7LD",
      "U024BE7LD",
      " T024BE7LD",
      "T024BE7LD\n",
      "",
      42,
      null,
    ])
      expect(team(bad), JSON.stringify(bad)).toBe(false);
  });

  it("is closed: never a token, a scope, a user or an org", () => {
    expect(ok(SlackInstallationRead, { installation: null, org_id: A1 })).toBe(false);
    for (const extra of ["bot_token", "access_token", "scope", "org_id", "user_id", "team_name"])
      expect(ok(SlackInstallationRead, { installation: { ...live, [extra]: "x" } }), extra).toBe(
        false,
      );
    for (const missing of ["id", "team_id", "installed_at"] as const) {
      const rest = Object.fromEntries(Object.entries(live).filter(([k]) => k !== missing));
      expect(ok(SlackInstallationRead, { installation: rest }), missing).toBe(false);
    }
    expect(ok(SlackInstallationRead, { installation: { ...live, id: "x" } })).toBe(false);
    expect(
      ok(SlackInstallationRead, {
        installation: { ...live, installed_at: "2026-12-09T19:00:00+01:00" },
      }),
    ).toBe(false);
  });
});

describe("slack_already_installed", () => {
  it("is a 409 that a retry does not cure", () => {
    expect(PROBLEMS.slack_already_installed).toMatchObject({ status: 409, retryable: false });
  });

  it("is named by the spec with that status", () => {
    expect(loadSpec().replace(/\s+/g, " ")).toContain(
      "Problem codes added: `slack_already_installed` (409, not retryable).",
    );
  });

  it("is a problem, and slack_team_taken is not (it is only a code of the callback's redirect)", () => {
    expect(Object.keys(PROBLEMS)).not.toContain("slack_team_taken");
  });
});

describe("the OpenAPI document", () => {
  const doc = loadDoc();
  type Obj = Record<string, unknown>;
  const op = (path: string, method: string) =>
    doc.paths[path]?.[method] as
      | (Obj & {
          parameters?: Obj[];
          responses?: Record<string, Obj & { headers?: Obj }>;
          requestBody?: unknown;
        })
      | undefined;
  const SESSION_ROUTES = [
    ["/v1/chat/slack/install", "post", "startSlackInstall"],
    ["/v1/chat/slack/installation", "get", "getSlackInstallation"],
    ["/v1/chat/slack/installation", "delete", "revokeSlackInstallation"],
  ] as const;
  const CALLBACK = "/v1/chat/slack/install/callback";
  const describes = (path: string, method: string, status: string) =>
    String(op(path, method)?.responses?.[status]?.description);
  const param = (path: string, method: string, name: string) =>
    op(path, method)?.parameters?.find((p) => p.name === name);

  it("has the three session routes, for the dashboard, implemented since they are served", () => {
    for (const [path, method, id] of SESSION_ROUTES) {
      const o = op(path, method);
      expect(o, `${method} ${path}`).toBeDefined();
      expect(o?.operationId).toBe(id);
      expect(o?.["x-levyrail-status"]).toBe("implemented");
      expect(o?.["x-levyrail-kind"]).toBe("session");
      expect(o?.["x-levyrail-audience"]).toBe("dashboard");
      expect(o?.security).toEqual([{ sessionCookie: [] }]);
    }
  });

  it("asks every one of them for the CSRF token, the read too (it names a workspace)", () => {
    for (const [path, method] of SESSION_ROUTES) {
      expect(param(path, method, "X-CSRF-Token")?.required, `${method} ${path}`).toBe(true);
      expect(describes(path, method, "403")).toContain("csrf_failed");
    }
  });

  it("refuses an agent key and a person's key the way the other session-only routes do", () => {
    for (const [path, method] of SESSION_ROUTES) {
      const forbidden = describes(path, method, "403");
      for (const code of ["wrong_principal_kind", "session_required", "account_locked"])
        expect(forbidden, `${method} ${path} ${code}`).toContain(code);
      expect(op(path, method)?.responses?.["429"]?.headers).toHaveProperty("Retry-After");
    }
  });

  it("starts with no body and answers the consent page, or 409 slack_already_installed", () => {
    const path = "/v1/chat/slack/install";
    expect(op(path, "post")?.requestBody).toBeUndefined();
    expect(JSON.stringify(op(path, "post")?.responses?.["200"]?.content)).toContain(
      "#/components/schemas/SlackInstallStartResponse",
    );
    expect(describes(path, "post", "409")).toContain("slack_already_installed");
    expect(describes(path, "post", "409")).toContain("session_changed");
    expect(param(path, "post", "Idempotency-Key")).toBeUndefined();
  });

  it("reads and revokes with one body, the installation or null; neither takes an id", () => {
    for (const method of ["get", "delete"]) {
      const o = op("/v1/chat/slack/installation", method);
      expect(JSON.stringify(o?.responses?.["200"]?.content), method).toContain(
        "#/components/schemas/SlackInstallationRead",
      );
      expect(o?.requestBody, method).toBeUndefined();
      expect(o?.responses?.["404"], method).toBeUndefined();
      expect(param("/v1/chat/slack/installation", method, "Idempotency-Key")).toBeUndefined();
    }
  });

  it("has the callback, open (the redirect is cross-site), every case a 303 to settings", () => {
    const o = op(CALLBACK, "get");
    expect(o?.operationId).toBe("completeSlackInstall");
    expect(o?.["x-levyrail-status"]).toBe("implemented");
    expect(o?.["x-levyrail-kind"]).toBe("none");
    expect(o?.["x-levyrail-audience"]).toBe("dashboard");
    expect(o?.security).toEqual([]);
    expect(param(CALLBACK, "get", "X-CSRF-Token")).toBeUndefined();
    for (const q of ["code", "state", "error"])
      expect(param(CALLBACK, "get", q)?.in, q).toBe("query");
    const redirect = o?.responses?.["303"];
    expect(redirect?.content).toBeUndefined();
    expect(redirect?.headers?.Location).toMatchObject({ required: true });
    expect(String(redirect?.description)).toContain("/settings/notifications?slack=installed");
    expect(String(redirect?.description)).toContain("/settings/notifications?error=<code>");
    expect(o?.responses?.["200"]).toBeUndefined();
  });

  it("keeps the answers' schemas the contract's: the team id pattern, an https address", () => {
    const text = JSON.stringify(doc.components.schemas.SlackInstallationRead);
    expect(text).toContain("^T[A-Z0-9]{2,20}$");
    expect(JSON.stringify(doc.components.schemas.SlackInstallStartResponse)).toContain("https");
  });
});
