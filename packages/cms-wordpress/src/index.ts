import type {
  CmsPost,
  CmsPublishRequest,
  CmsUnpublishRequest,
  CmsReader,
  CmsSiteRef,
  CmsWriter,
  CmsWriteResult,
} from "@levyrail/contracts";
import { developmentHosts, httpsPostEndpoint, WordPressError, type HttpsOptions } from "./https.js";

export interface WordPressOptions {
  readonly site: CmsSiteRef;
  readonly allowedHosts: readonly string[];
  readonly username: string;
  readonly applicationPassword: string;
  readonly ca?: string;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new WordPressError("malformed");
  return value as Record<string, unknown>;
}

function parsePost(value: unknown, postId: string): CmsPost {
  const { id, status, title, content, modified_gmt: version, link } = record(value);
  const rawTitle = record(title).raw;
  const rawContent = record(content).raw;
  if (
    id !== Number(postId) ||
    typeof status !== "string" ||
    typeof version !== "string" ||
    typeof link !== "string" ||
    typeof rawTitle !== "string" ||
    typeof rawContent !== "string"
  ) {
    throw new WordPressError("malformed");
  }
  return { postId, status, version, link, title: rawTitle, content: rawContent };
}

const preWriteRejections: ReadonlyMap<number, readonly string[]> = new Map([
  [400, ["rest_invalid_param", "rest_invalid_json", "rest_post_invalid_id"]],
  [401, ["incorrect_password", "invalid_username", "rest_not_logged_in", "rest_cannot_edit"]],
  [403, ["application_passwords_disabled", "rest_cannot_edit", "rest_cannot_publish"]],
  [404, ["rest_post_invalid_id", "rest_no_route"]],
]);

function wasRejected(status: number, data: unknown): boolean {
  if (typeof data !== "object" || data === null || !("code" in data)) return false;
  return (
    typeof data.code === "string" && (preWriteRejections.get(status)?.includes(data.code) ?? false)
  );
}

export class WordPressAdapter implements CmsReader, CmsWriter {
  readonly #site: CmsSiteRef;
  readonly #authorization: string;
  readonly #options: HttpsOptions;

  constructor({ site, allowedHosts, username, applicationPassword, ca }: WordPressOptions) {
    if (ca !== undefined && process.env.LEVYRAIL_ENV !== "development") {
      throw new WordPressError("dev_ca_outside_development");
    }
    this.#site = { ...site };
    const credential = Buffer.from(`${username}:${applicationPassword.replaceAll(" ", "")}`);
    this.#authorization = `Basic ${credential.toString("base64")}`;
    this.#options = {
      allowedHosts: new Set(allowedHosts.map((host) => host.toLowerCase())),
      developmentHosts: developmentHosts(),
      ca,
    };
  }

  #endpoint(site: CmsSiteRef, postId: string) {
    if (
      site.id !== this.#site.id ||
      site.baseUrl !== this.#site.baseUrl ||
      site.credentialRef !== this.#site.credentialRef
    )
      throw new WordPressError("wrong_site");
    if (!/^[1-9][0-9]*$/.test(postId) || !Number.isSafeInteger(Number(postId))) {
      throw new WordPressError("invalid_post_id");
    }
    if (!URL.canParse(this.#site.baseUrl)) throw new WordPressError("blocked_host");
    const url = new URL(this.#site.baseUrl);
    url.pathname = `${url.pathname.replace(/\/$/, "")}/wp-json/wp/v2/posts/${postId}`;
    url.search = "?context=edit";
    url.hash = "";
    return url;
  }

  async readPost(site: CmsSiteRef, postId: string): Promise<CmsPost> {
    const response = await httpsPostEndpoint(
      this.#endpoint(site, postId),
      this.#authorization,
      this.#options,
    );
    if (response.status < 200 || response.status >= 300) {
      throw new WordPressError(`http_${response.status}`);
    }
    return parsePost(response.data, postId);
  }

  async publishPost(
    site: CmsSiteRef,
    { postId, title, content }: CmsPublishRequest,
  ): Promise<CmsWriteResult> {
    return this.#write(site, postId, () => JSON.stringify({ title, content, status: "publish" }));
  }

  /** The undo of a publish: the status only, never the title or content (ADR-020 §3.2). */
  async unpublishPost(site: CmsSiteRef, { postId }: CmsUnpublishRequest): Promise<CmsWriteResult> {
    return this.#write(site, postId, () => JSON.stringify({ status: "draft" }));
  }

  /** One write request, never retried (rule 5); the same result classes for every write. */
  async #write(site: CmsSiteRef, postId: string, body: () => string): Promise<CmsWriteResult> {
    try {
      const url = this.#endpoint(site, postId);
      const response = await httpsPostEndpoint(url, this.#authorization, this.#options, body());
      const httpStatus = response.status;
      const code = `http_${httpStatus}`;
      if (wasRejected(httpStatus, response.data))
        return { kind: "failed", errorClass: code, httpStatus };
      if (httpStatus < 200 || httpStatus >= 300) return { kind: "unknown", reason: code };
      const post = parsePost(response.data, postId);
      return { kind: "succeeded", post };
    } catch (error) {
      const reason = error instanceof WordPressError ? error.message : "transport";
      if (["wrong_site", "invalid_post_id", "blocked_host", "blocked_address"].includes(reason)) {
        return { kind: "failed", errorClass: reason, httpStatus: null };
      }
      return { kind: "unknown", reason };
    }
  }
}
