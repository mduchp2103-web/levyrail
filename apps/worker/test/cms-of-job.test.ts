// #1234 step 1: the CMS client of one job. Its credential is resolved once and the client is bound
// to that site; a credential that cannot be resolved gives a reader and writer that reject with no
// request. Two orgs, two sites.
import type { CmsSiteRef } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type CmsFactory,
  type SiteCredential,
  type SiteCredentialSource,
  CredentialError,
  cmsForJob,
  cmsOfJob,
} from "../src/index.js";
import { MemoryCms } from "./cms.js";

const A: CmsSiteRef = { id: "site-a", baseUrl: "https://a.example", credentialRef: "WP_A" };
const B: CmsSiteRef = { id: "site-b", baseUrl: "https://b.example", credentialRef: "WP_B" };
const CRED: Record<string, SiteCredential> = {
  "org-a/site-a": { username: "a-editor", applicationPassword: "a-password" },
  "org-b/site-b": { username: "b-editor", applicationPassword: "b-password" },
};

function fixture() {
  const asked: string[] = [];
  const built: { site: string; credential: SiteCredential }[] = [];
  const memory = new MemoryCms();
  const source: SiteCredentialSource = {
    credentialFor: (org, site) => {
      asked.push(`${org}/${site.id}`);
      const c = CRED[`${org}/${site.id}`];
      return c === undefined
        ? Promise.reject(new CredentialError("credential_unopenable", site.id))
        : Promise.resolve(c);
    },
  };
  const factory: CmsFactory = (site, credential) => {
    built.push({ site: site.id, credential });
    return memory;
  };
  return { asked, built, memory, cmsFor: cmsForJob(source, factory) };
}

describe("cmsForJob", () => {
  it("resolves the credential once per job; the read and the write use that one client", async () => {
    const f = fixture();
    const cms = await f.cmsFor("org-a", A);
    await cms.readPost(A, "1");
    await cms.publishPost(A, { postId: "1", title: "t", content: "c" });
    expect(f.asked).toEqual(["org-a/site-a"]);
    expect(f.built).toEqual([{ site: "site-a", credential: CRED["org-a/site-a"] }]);
    expect(f.memory.writes).toBe(1);
  });

  it("each org and site gets its own credential", async () => {
    const f = fixture();
    await f.cmsFor("org-a", A);
    await f.cmsFor("org-b", B);
    expect(f.built.map((b) => b.credential.username)).toEqual(["a-editor", "b-editor"]);
  });

  it("the client of one site refuses a call for another site, or the same site at another URL, with no request", async () => {
    const f = fixture();
    const cms = await f.cmsFor("org-a", A);
    await expect(cms.readPost(B, "1")).rejects.toBeInstanceOf(CredentialError);
    await expect(
      cms.publishPost(
        { ...A, baseUrl: "https://elsewhere.example" },
        { postId: "1", title: "t", content: "c" },
      ),
    ).rejects.toBeInstanceOf(CredentialError);
    expect(f.memory.writes).toBe(0);
  });

  it("another org's credential is not given for a site: the resolution fails and no client is built", async () => {
    const f = fixture();
    await expect(f.cmsFor("org-b", A)).rejects.toMatchObject({ code: "credential_unopenable" });
    expect(f.built).toEqual([]);
  });
});

describe("cmsOfJob", () => {
  it("without cmsFor the process-wide reader and writer are used, unchanged", async () => {
    const memory = new MemoryCms();
    const got = await cmsOfJob({ reader: memory, writer: memory }, "org-a", A);
    expect(got.reader).toBe(memory);
    expect(got.writer).toBe(memory);
    expect(Object.keys(await cmsOfJob({ reader: memory }, "org-a", A))).toEqual(["reader"]);
  });

  it("with cmsFor the job's own client replaces both, and the process-wide ones are not called", async () => {
    const f = fixture();
    const unused = new MemoryCms();
    const got = await cmsOfJob({ reader: unused, writer: unused, cmsFor: f.cmsFor }, "org-a", A);
    await got.writer?.publishPost(A, { postId: "1", title: "t", content: "c" });
    expect(f.memory.writes).toBe(1);
    expect(unused.writes).toBe(0);
  });

  it("a credential that cannot be resolved: reader and writer reject with that error, no client, no write, no secret", async () => {
    const f = fixture();
    const unused = new MemoryCms();
    const got = await cmsOfJob({ reader: unused, writer: unused, cmsFor: f.cmsFor }, "org-b", A);
    const read = await got.reader.readPost(A, "1").then(
      () => null,
      (e: unknown) => e,
    );
    expect(read).toMatchObject({ code: "credential_unopenable", ref: "site-a" });
    await expect(
      got.writer?.publishPost(A, { postId: "1", title: "t", content: "c" }),
    ).rejects.toMatchObject({ code: "credential_unopenable" });
    expect((read as Error).message).not.toMatch(/password|editor/);
    expect(f.built).toEqual([]);
    expect(unused.writes + f.memory.writes).toBe(0);
  });

  it("an error that is not a refusal (the database away) is thrown, not turned into a failed read", async () => {
    const memory = new MemoryCms();
    const down = new Error("connection terminated");
    const cmsFor = () => Promise.reject(down);
    await expect(cmsOfJob({ reader: memory, writer: memory, cmsFor }, "org-a", A)).rejects.toBe(
      down,
    );
    expect(memory.writes).toBe(0);
  });
});

describe("the undo's write through the job's client (ADR-020 §3.2)", () => {
  /** A client that records unpublishes, or one with no unpublish at all. */
  const undoFixture = (withUnpublish: boolean) => {
    const calls: { site: string; postId: string }[] = [];
    const memory = new MemoryCms();
    const client = Object.assign(Object.create(memory) as MemoryCms, {
      ...(withUnpublish
        ? {
            unpublishPost: (site: CmsSiteRef, r: { postId: string }) => {
              calls.push({ site: site.id, postId: r.postId });
              return Promise.resolve({
                kind: "failed" as const,
                errorClass: "recorded",
                httpStatus: null,
              });
            },
          }
        : {}),
    });
    const source: SiteCredentialSource = {
      credentialFor: (org, site) => {
        const c = CRED[`${org}/${site.id}`];
        return c === undefined
          ? Promise.reject(new CredentialError("credential_unopenable", site.id))
          : Promise.resolve(c);
      },
    };
    return { calls, cmsFor: cmsForJob(source, () => client) };
  };

  it("is forwarded to the site's own client, for each org and site, and refused for another site", async () => {
    const f = undoFixture(true);
    const a = await f.cmsFor("org-a", A);
    const b = await f.cmsFor("org-b", B);
    await a.unpublishPost?.(A, { postId: "1" });
    await b.unpublishPost?.(B, { postId: "2" });
    expect(f.calls).toEqual([
      { site: "site-a", postId: "1" },
      { site: "site-b", postId: "2" },
    ]);
    await expect(a.unpublishPost?.(B, { postId: "1" })).rejects.toMatchObject({
      code: "credential_unopenable",
    });
    expect(f.calls).toHaveLength(2);
  });

  it("a client with no unpublish sends nothing and says so; a refused credential rejects", async () => {
    const none = await undoFixture(false).cmsFor("org-a", A);
    await expect(none.unpublishPost?.(A, { postId: "1" })).resolves.toEqual({
      kind: "failed",
      errorClass: "adapter_misconfigured",
      httpStatus: null,
    });
    const f = undoFixture(true);
    const memory = new MemoryCms();
    const got = await cmsOfJob({ reader: memory, writer: memory, cmsFor: f.cmsFor }, "org-b", A);
    await expect(got.writer?.unpublishPost?.(A, { postId: "1" })).rejects.toMatchObject({
      code: "credential_unopenable",
    });
    expect(f.calls).toEqual([]);
  });
});
