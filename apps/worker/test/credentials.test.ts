// Server-side credential resolver (LEV-003b). The secret never reaches a log, error or message.
import type { CmsSiteRef } from "@levyrail/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CredentialError,
  credentialVariable,
  envCredentialResolver,
  siteCms,
} from "../src/index.js";
import { MemoryCms } from "./cms.js";

const SECRET = "abcd EFGH 1234 ijkl MNOP 5678";
const siteA: CmsSiteRef = { id: "a", baseUrl: "https://a.example", credentialRef: "WP_DEMO_A" };
const siteB: CmsSiteRef = { id: "b", baseUrl: "https://b.example", credentialRef: "WP_DEMO_B" };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("envCredentialResolver", () => {
  it("reads LEVYRAIL_CRED_<REF> as username:application password", () => {
    expect(credentialVariable("WP_DEMO_A")).toBe("LEVYRAIL_CRED_WP_DEMO_A");
    // One canonical spelling: variants that would map to the same secret are refused, not
    // normalised (Codex review of #106).
    for (const variant of ["wp_demo-a", "WP-DEMO-A", "wp_demo_a", "WP DEMO A"])
      expect(() => credentialVariable(variant)).toThrow("invalid_credential_ref");
    const r = envCredentialResolver({ LEVYRAIL_CRED_WP_DEMO_A: `tech-a:${SECRET}` });
    expect(r.resolveCredential("WP_DEMO_A")).toEqual({
      username: "tech-a",
      applicationPassword: SECRET,
    });
  });

  it("a missing, malformed or invalid ref is a coded error that never carries the value", () => {
    const r = envCredentialResolver({ LEVYRAIL_CRED_WP_DEMO_A: SECRET });
    const errorOf = (ref: string) => {
      try {
        r.resolveCredential(ref);
      } catch (e) {
        return e as CredentialError;
      }
      throw new Error("expected an error");
    };
    expect(errorOf("WP_DEMO_B").code).toBe("credential_not_found");
    expect(errorOf("WP_DEMO_A").code).toBe("credential_malformed"); // no "user:" part
    expect(errorOf("bad ref!").code).toBe("invalid_credential_ref");
    for (const ref of ["WP_DEMO_B", "WP_DEMO_A"]) {
      const e = errorOf(ref);
      expect(e).toBeInstanceOf(CredentialError);
      expect(`${e.message} ${String(e.stack)} ${JSON.stringify(e)}`).not.toContain(SECRET);
    }
  });
});

describe("siteCms", () => {
  it("one client per site with that site's credential; nothing secret is logged", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const seen: string[] = [];
    const memory = new MemoryCms();
    const cms = siteCms(
      envCredentialResolver({
        LEVYRAIL_CRED_WP_DEMO_A: `tech-a:${SECRET}`,
        LEVYRAIL_CRED_WP_DEMO_B: "tech-b:other secret",
      }),
      (site, credential) => {
        seen.push(`${site.id}:${credential.username}`);
        return memory;
      },
    );
    await cms.readPost(siteA, "1");
    await cms.publishPost(siteB, { postId: "2", title: "T", content: "C" });
    expect(seen).toEqual(["a:tech-a", "b:tech-b"]);
    await expect(cms.readPost({ ...siteA, credentialRef: "MISSING" }, "1")).rejects.toMatchObject({
      code: "credential_not_found",
    });
    for (const spy of logs)
      for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(SECRET);
  });

  it("the undo's write goes to the site's own client; a client with none sends nothing", async () => {
    const sent: string[] = [];
    const memory = new MemoryCms();
    const cms = siteCms(
      envCredentialResolver({
        LEVYRAIL_CRED_WP_DEMO_A: `tech-a:${SECRET}`,
        LEVYRAIL_CRED_WP_DEMO_B: "tech-b:other secret",
      }),
      (site, credential) =>
        site.id === "a"
          ? {
              readPost: (s, id) => memory.readPost(s, id),
              publishPost: (s, r) => memory.publishPost(s, r),
              unpublishPost: (_s, r) => {
                sent.push(`${site.id}:${credential.username}:${r.postId}`);
                return Promise.resolve({ kind: "unknown", reason: "timeout" });
              },
            }
          : {
              readPost: (s, id) => memory.readPost(s, id),
              publishPost: (s, r) => memory.publishPost(s, r),
            },
    );
    expect(await cms.unpublishPost?.(siteA, { postId: "7" })).toEqual({
      kind: "unknown",
      reason: "timeout",
    });
    expect(await cms.unpublishPost?.(siteB, { postId: "8" })).toEqual({
      kind: "failed",
      errorClass: "adapter_misconfigured",
      httpStatus: null,
    });
    expect(sent).toEqual(["a:tech-a:7"]);
  });
});

describe("entry point diagnostics", () => {
  it("prints messages only of known safe error types; anything else is a fixed line", async () => {
    const { startupDiagnostic } = await import("../src/main.js");
    const { ConfigError } = await import("../src/index.js");
    expect(startupDiagnostic(new ConfigError("DATABASE_URL is required"))).toBe(
      "ConfigError: DATABASE_URL is required",
    );
    expect(startupDiagnostic(new Error(`connect failed with ${SECRET}`))).toBe(
      "worker stopped: unexpected error (details withheld)",
    );
    expect(startupDiagnostic("x")).not.toContain("x ");
  });

  it("a malformed connector key says which variable is wrong, and never its value", async () => {
    const { startupDiagnostic } = await import("../src/main.js");
    const { connectorKeyFromEnv } = await import("@levyrail/db");
    const diagnostic = (env: Record<string, string>): string => {
      try {
        connectorKeyFromEnv(env);
      } catch (e) {
        return startupDiagnostic(e);
      }
      return "no error";
    };
    const bad = diagnostic({ LEVYRAIL_CONNECTOR_SECRET_KEY: SECRET });
    expect(bad).toBe(
      "ConnectorKeyError: LEVYRAIL_CONNECTOR_SECRET_KEY must be 32 bytes, base64-encoded",
    );
    expect(bad).not.toContain(SECRET);
    const key = Buffer.alloc(32, 7).toString("base64");
    const badId = diagnostic({
      LEVYRAIL_CONNECTOR_SECRET_KEY: key,
      LEVYRAIL_CONNECTOR_SECRET_KEY_ID: `Bad Id ${SECRET}`,
    });
    expect(badId).toBe(
      "ConnectorKeyError: LEVYRAIL_CONNECTOR_SECRET_KEY_ID is 1 to 32 of a-z 0-9 _ -",
    );
    expect(badId).not.toContain(SECRET);
    expect(badId).not.toContain(key);
  });
});
