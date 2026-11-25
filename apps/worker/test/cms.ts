import type {
  CmsPost,
  CmsPublishRequest,
  CmsReader,
  CmsSiteRef,
  CmsWriteResult,
  CmsWriter,
} from "@levyrail/contracts";

export type WriteMode = "normal" | "timeout_after_write" | "hold" | "reject";

/**
 * In-memory CMS for several sites. Counts every mutating request. `hold` keeps a write in
 * flight (answered `unknown`, like a timeout) until `release()` applies it — the case where a
 * read of the untouched draft must not conclude "not written" (ADR-001c §1).
 */
export class MemoryCms implements CmsReader, CmsWriter {
  readonly posts = new Map<string, CmsPost>();
  writes = 0;
  mode: WriteMode = "normal";
  #held: (() => void)[] = [];

  #key = (site: CmsSiteRef, postId: string) => `${site.id}:${postId}`;

  readPost(site: CmsSiteRef, postId: string): Promise<CmsPost> {
    return Promise.resolve(
      this.posts.get(this.#key(site, postId)) ?? {
        postId,
        status: "draft",
        version: "2027-03-04T09:00:00",
        title: "",
        content: "",
        link: `${site.baseUrl}/?p=${postId}`,
      },
    );
  }

  publishPost(site: CmsSiteRef, r: CmsPublishRequest): Promise<CmsWriteResult> {
    this.writes++;
    const apply = () => {
      const post: CmsPost = {
        postId: r.postId,
        status: "publish",
        version: "2027-03-04T10:00:01",
        title: r.title,
        content: r.content,
        link: `${site.baseUrl}/published/${r.postId}/`,
      };
      this.posts.set(this.#key(site, r.postId), post);
      return post;
    };
    switch (this.mode) {
      case "normal":
        return Promise.resolve({ kind: "succeeded", post: apply() });
      case "timeout_after_write":
        apply();
        return Promise.resolve({ kind: "unknown", reason: "timeout" });
      case "hold":
        this.#held.push(apply);
        return Promise.resolve({ kind: "unknown", reason: "timeout" });
      case "reject":
        return Promise.resolve({ kind: "failed", errorClass: "http_403", httpStatus: 403 });
    }
  }

  release(): void {
    for (const apply of this.#held.splice(0)) apply();
  }
}
