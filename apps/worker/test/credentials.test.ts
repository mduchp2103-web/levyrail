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
const siteA: CmsSiteRef = { id: "a", baseUrl: "https://a.example", credentialRef: "wp_demo-a" };
const siteB: CmsSiteRef = { id: "b", baseUrl: "https://b.example", credentialRef: "WP_DEMO_B" };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("envCredentialResolver", () => {
  it("reads LEVYRAIL_CRED_<REF> as username:application password", () => {
    expect(credentialVariable("wp_demo-a")).toBe("LEVYRAIL_CRED_WP_DEMO_A");
    const r = envCredentialResolver({ LEVYRAIL_CRED_WP_DEMO_A: `tech-a:${SECRET}` });
    expect(r.resolveCredential("wp_demo-a")).toEqual({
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
    expect(errorOf("wp_demo-a").code).toBe("credential_malformed"); // no "user:" part
    expect(errorOf("bad ref!").code).toBe("invalid_credential_ref");
    for (const ref of ["WP_DEMO_B", "wp_demo-a"]) {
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
});
