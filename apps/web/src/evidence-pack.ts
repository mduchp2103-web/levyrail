/**
 * The evidence pack download (ADR-034 §4.1, spec §6.6i, both `planned`; DRAFT, held for January).
 * One ZIP of a receipt's proofs, fetched through the API client (`file: "application/zip"`: the
 * session checks and the timeout of every request, the bytes kept as sent) and handed to the
 * browser to save. Every way it can end is a `PackAnswer`; nothing here says the file was opened
 * or checked.
 */
import { ApiProblem, type ApiClient, type FileAnswer } from "./api.js";

/** Off until the routes are in the contract and deployed: no planned route is asked while off. */
export const packDownloadOn = (): boolean => import.meta.env.VITE_EVIDENCE_PACK === "1";

export type PackTarget =
  | { readonly kind: "action"; readonly id: string }
  | { readonly kind: "verification"; readonly id: string }
  /** A public action receipt (`/r/<public_id>`): the public pack, no credential. */
  | { readonly kind: "public"; readonly publicId: string };

export type PackAnswer =
  | { readonly kind: "file"; readonly blob: Blob; readonly filename: string }
  | { readonly kind: "too_large" }
  | { readonly kind: "rate_limited"; readonly retryAfterSeconds: number | null }
  | { readonly kind: "missing" }
  | { readonly kind: "refused"; readonly code: string }
  /** A 5xx, no answer, or an answer that is not a ZIP: nothing was downloaded. */
  | { readonly kind: "failed" };

/** Ids as the routes take them: a UUID, or the 22-character public id (spec §6.6). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PUBLIC_ID = /^[A-Za-z0-9_-]{22}$/;

/** The route of a target, or null for an id the route would not take (nothing is asked then). */
export function packPath(t: PackTarget): string | null {
  if (t.kind === "public")
    return PUBLIC_ID.test(t.publicId) ? `/public/receipts/${t.publicId}/evidence-pack` : null;
  if (!UUID.test(t.id)) return null;
  return t.kind === "action"
    ? `/v1/actions/${t.id}/evidence-pack`
    : `/v1/verifications/${t.id}/evidence-pack`;
}

/**
 * The file's name, as spec §6.6i sends it (`levyrail-evidence-<id>.zip`, the public id on the
 * public route), made here and never read from the answer's headers.
 */
export const packFilename = (t: PackTarget): string =>
  `levyrail-evidence-${t.kind === "public" ? t.publicId : t.id}.zip`;

/** A failed request in the closed set. Never throws. */
export function packAnswerOf(err: unknown): PackAnswer {
  if (!(err instanceof ApiProblem)) return { kind: "failed" };
  const { status, code, retryAfterSeconds } = err.problem;
  if (status === 404) return { kind: "missing" };
  if (status === 413 && code === "pack_too_large") return { kind: "too_large" };
  if (status === 429) return { kind: "rate_limited", retryAfterSeconds: retryAfterSeconds ?? null };
  if (status >= 400 && status < 500 && code !== "unknown") return { kind: "refused", code };
  return { kind: "failed" };
}

/** Fetches one pack. Never rejects. */
export async function fetchPack(client: ApiClient, t: PackTarget): Promise<PackAnswer> {
  const path = packPath(t);
  if (path === null) return { kind: "missing" };
  try {
    const file = await client.request<FileAnswer>("GET", path, undefined, {
      file: "application/zip",
    });
    return {
      kind: "file",
      blob: new Blob([file.bytes], { type: "application/zip" }),
      filename: packFilename(t),
    };
  } catch (err) {
    return packAnswerOf(err);
  }
}

export interface PackApi {
  /** Never rejects: every way it can end is a `PackAnswer`. */
  downloadPack: (t: PackTarget) => Promise<PackAnswer>;
}

/** Through the session's client (the dashboard) or the anonymous one (the public receipt). */
export const createPackApi = (client: ApiClient): PackApi => ({
  downloadPack: (t) => fetchPack(client, t),
});

const NOTHING = "Nothing was downloaded.";

/** The public receipt page's own not-found line: a missing public pack says no more than it. */
export const PUBLIC_NOT_FOUND = "Not found. This receipt does not exist or is not public.";

/**
 * The line for an outcome other than a file (C9, levyrail-ops #4 8049820171). On the public page a
 * `404` reads as the page's own not-found line, so it does not say whether a pack ever existed.
 */
export function packWords(a: Exclude<PackAnswer, { kind: "file" }>, target?: PackTarget): string {
  switch (a.kind) {
    case "too_large":
      return `This evidence pack is over 25 MiB, too large to build. ${NOTHING}`;
    case "rate_limited":
      return a.retryAfterSeconds === null
        ? `Too many downloads for now. Try again later. ${NOTHING}`
        : `Too many downloads for now. Try again in ${String(Math.max(1, Math.ceil(a.retryAfterSeconds / 60)))} min. ${NOTHING}`;
    case "missing":
      return target?.kind === "public"
        ? `${PUBLIC_NOT_FOUND} ${NOTHING}`
        : `There is no evidence pack for this receipt. ${NOTHING}`;
    case "refused":
      if (a.code === "csrf_failed")
        return `This page is out of date. Reload it, then try again. ${NOTHING}`;
      if (a.code === "session_required") return `Sign in again to download it. ${NOTHING}`;
      if (a.code === "insufficient_role") return `Your role cannot download this pack. ${NOTHING}`;
      return `The evidence pack was refused (${a.code}). ${NOTHING}`;
    case "failed":
      return `The evidence pack could not be downloaded. ${NOTHING}`;
  }
}
