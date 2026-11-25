// Test-only CMS reader/writer over HTTP against wordpress-fake (the real adapter is #77). Links
// are rewritten from the fake's HTTP origin to the HTTPS front of https-site.ts.
import type {
  CmsPost,
  CmsPublishRequest,
  CmsReader,
  CmsSiteRef,
  CmsWriteResult,
  CmsWriter,
} from "@levyrail/contracts";

export interface FakeSite {
  readonly siteId: string; // wordpress-fake site id
  readonly host: string; // HTTPS host of that site (a.example / b.example)
  readonly username: string;
  readonly password: string;
}

export function fakeHttpCms(
  fake: { siteUrl(id: string): string },
  sites: Record<string, FakeSite>, // by Levyrail site id
  httpsUrl: (host: string, path: string) => string,
): CmsReader & CmsWriter {
  const call = async (site: CmsSiteRef, postId: string, body?: unknown) => {
    const s = sites[site.id];
    if (s === undefined) throw new Error("unmapped_site");
    const auth = Buffer.from(`${s.username}:${s.password}`).toString("base64");
    const res = await fetch(
      `${fake.siteUrl(s.siteId)}/wp-json/wp/v2/posts/${postId}?context=edit`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Basic ${auth}`, "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
    );
    return { s, status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const toPost = (s: FakeSite, postId: string, j: Record<string, unknown>): CmsPost => {
    const link = new URL(String(j.link));
    const path = link.pathname.replace(`/${s.siteId}`, "");
    return {
      postId: String(j.id),
      status: String(j.status),
      version: String(j.modified_gmt),
      title: (j.title as { raw: string }).raw,
      content: (j.content as { raw: string }).raw,
      link: httpsUrl(s.host, path),
    };
  };
  return {
    async readPost(site, postId) {
      const r = await call(site, postId);
      if (r.status !== 200) throw new Error(`http_${String(r.status)}`);
      return toPost(r.s, postId, r.json);
    },
    async publishPost(site, w: CmsPublishRequest): Promise<CmsWriteResult> {
      const r = await call(site, w.postId, {
        title: w.title,
        content: w.content,
        status: "publish",
      });
      if (r.status !== 200)
        return { kind: "failed", errorClass: `http_${String(r.status)}`, httpStatus: r.status };
      return { kind: "succeeded", post: toPost(r.s, w.postId, r.json) };
    },
  };
}
