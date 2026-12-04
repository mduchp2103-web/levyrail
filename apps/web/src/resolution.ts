/**
 * A person settles an UNKNOWN outcome (api-spec §4.7, `POST /v1/actions/{id}/resolution`). Path,
 * body and answer come from `generated/openapi.ts`. Kept apart from `LevyrailApi` so the screens
 * that never settle anything need no fake of it.
 */
import type { ApiClient } from "./api.js";
import { fillPath } from "./levyrail-api.js";
import type { components, paths } from "./generated/openapi.js";

export type ResolveRequest = components["schemas"]["ResolveUnknownRequest"];
export type ResolveResponse = components["schemas"]["ResolveUnknownResponse"];
export type Resolution = ResolveRequest["resolution"];

export interface ResolutionApi {
  /**
   * Idempotent by its natural key: the same resolution again answers the same 200, so a lost
   * answer may be sent again. The cost never changes (api-spec §4.7).
   */
  resolveAction(id: string, body: ResolveRequest): Promise<ResolveResponse>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

export function createResolutionApi(client: ApiClient): ResolutionApi {
  return {
    resolveAction: (id, body) =>
      client.request("POST", fillPath(route("/v1/actions/{id}/resolution"), { id }), body),
  };
}

export const NOTE_MAX = 1000;
/** Bidirectional override and isolate characters, and the tag block (api-spec §4.7). */
const HIDING = /[‪-‮⁦-⁩\u{E0000}-\u{E007F}]/u;
// eslint-disable-next-line no-control-regex -- the point is to find them
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
// In unicode mode a pair is one code point, so only an unpaired surrogate matches.
const LONE_SURROGATE = /\p{Cs}/u;
// Fillers that read as a symbol or a letter but show nothing (api-spec §4.7 counts them as blank).
const FILLERS = /[\u115F\u1160\u180E\u2800\u3164\uFFA0]/gu;
const READABLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

export type NoteCheck =
  { readonly ok: true; readonly note: string } | { readonly ok: false; readonly why: string };

/**
 * The rule of api-spec §4.7 for the note, checked before a request leaves so a person is not sent
 * to a 400. The server is the authority and checks again; this only mirrors it: NFC and LF, well-
 * formed Unicode, at most 1000 characters, no control character except line feed and tab, no
 * hiding character, at least one letter, digit, punctuation mark or symbol.
 */
export function checkNote(raw: string): NoteCheck {
  if (LONE_SURROGATE.test(raw))
    return { ok: false, why: "The note has a character that is not valid text." };
  const note = raw.normalize("NFC").replace(/\r\n?/g, "\n");
  if (CONTROL.test(note)) return { ok: false, why: "The note has a control character." };
  if (HIDING.test(note))
    return { ok: false, why: "The note has a character that can hide or reorder text." };
  if (!READABLE.test(note.replace(FILLERS, "")))
    return { ok: false, why: "Write a note a person can read." };
  if (Array.from(note).length > NOTE_MAX)
    return { ok: false, why: `The note is longer than ${NOTE_MAX} characters.` };
  return { ok: true, note };
}
