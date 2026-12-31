import { verifyVerificationReceipt, type VerificationReceiptPayload } from "@levyrail/sdk";
import { Fragment, type ReactNode, useEffect, useState } from "react";
import { checkWords } from "./check-words.js";
import { isDefiniteRefusal, type ApiClient } from "./api.js";
import { LoadFailed, Loading } from "./PageState.js";
import { RECEIPT_KEYS_PATH } from "./receipt-verdict.js";
import { absoluteUtc } from "./ui/Time.js";
import { Badge } from "./ui/Badge.js";
import { Button } from "./ui/Button.js";
import "./public-receipt.css";

/**
 * The public page of a verify-only receipt (ADR-032 §9 point 5, §3.6a), at `/rv/<public_id>`. It
 * reads `GET /public/verifications/{public_id}` (api-spec §6.6k), whose answer is
 * `PublicVerificationV1`: an allowlist copy with the stored JWS in `signature`.
 *
 * What the page claims is only what the browser checks (C13, 8048459901): the JWS is well formed,
 * signed by an active (or retired) key of this deployment's issuer, and states this verdict. The
 * link from the public id to a record is the server's word, so the page says "Signed by
 * Levyrail" and never names the record it matches. Nothing is shown from a payload the verifier
 * did not accept: an unchecked or failed signature shows one line and no field.
 */
export const PUBLIC_VERIFICATION_SCHEMA = "levyrail.public_verification.v1";
export const PUBLIC_VERIFICATION_TITLE = "Verification · Levyrail";

/** What the page needs to check the JWS: the verifier and the issuer it must accept. */
export interface VerificationCheck {
  readonly verify: (
    jws: string,
    jwks: unknown,
    options: { readonly expectedIssuer: string; readonly expectedVerificationId: string },
  ) => Promise<{ readonly result: string; readonly payload?: VerificationReceiptPayload }>;
  readonly expectedIssuer: string;
}

/** A bare https origin, as `receipt-check.ts` asks of the issuer; anything else turns the check off. */
const STANDARD_URL = "https://levyrail.com/receipt-standard";

const ORIGIN = /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/;

/** The check of this build, or none when `VITE_RECEIPT_ISSUER` is not a bare https origin. */
export const verificationCheck = (): VerificationCheck | undefined => {
  const issuer: unknown = import.meta.env.VITE_RECEIPT_ISSUER;
  if (typeof issuer !== "string" || !ORIGIN.test(issuer)) return undefined;
  return { verify: verifyVerificationReceipt, expectedIssuer: issuer };
};

const field = (o: unknown, name: string): unknown =>
  typeof o === "object" && o !== null && !Array.isArray(o) && Object.hasOwn(o, name)
    ? (o as Record<string, unknown>)[name]
    : undefined;

/** `PublicVerificationV1`'s keys (api-spec §6.6k), sorted. zod stays out of this public page. */
const ANSWER_KEYS = [
  "checks",
  "object_sha256",
  "provider",
  "published_at",
  "schema",
  "signature",
  "since",
  "tier",
  "type",
  "verdict",
  "verification_id",
];
/** ADR-038 §2.5: the one type whose answer may carry a host. */
const PAGE_CHECK = "web.page_contains";
/** The contract's `PublicHost` (C3 #2809): lower case, `xn--` for an IDN, never an IP literal. */
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const exactKeys = (o: unknown, keys: readonly string[]): boolean => {
  if (typeof o !== "object" || o === null || Array.isArray(o)) return false;
  const own = Object.keys(o).sort();
  return own.length === keys.length && own.every((k, i) => k === keys[i]);
};

/**
 * The contract's keys and no other, this schema, a `VERIFIED` verdict, a record id and a stored
 * signature of two strings: anything else is not shown. Only the JWS and the record id are used:
 * every field the page shows is read from the payload the verifier accepted, never from here.
 */
const isAnswer = (
  a: unknown,
): a is { verification_id: string; signature: { kid: string; jws: string }; host?: string } =>
  (exactKeys(a, ANSWER_KEYS) ||
    (exactKeys(a, [...ANSWER_KEYS, "host"].sort()) &&
      field(a, "type") === PAGE_CHECK &&
      typeof field(a, "host") === "string" &&
      (field(a, "host") as string).length <= 253 &&
      HOST.test(field(a, "host") as string))) &&
  field(a, "schema") === PUBLIC_VERIFICATION_SCHEMA &&
  field(a, "verdict") === "VERIFIED" &&
  typeof field(a, "verification_id") === "string" &&
  UUID.test(field(a, "verification_id") as string) &&
  exactKeys(field(a, "signature"), ["jws", "kid"]) &&
  typeof field(field(a, "signature"), "kid") === "string" &&
  typeof field(field(a, "signature"), "jws") === "string";

/**
 * The `verification_id` the JWS itself names: it must be the answer's own `verification_id`, which
 * the verifier is then asked to hold the signed payload to. Which record this is stays the
 * server's word (C13): the id is never shown and never claimed. `null` when the payload cannot be
 * read: the check then does not pass.
 */
export const namedVerificationId = (jws: string): string | null => {
  const part = jws.split(".")[1];
  if (part === undefined || !/^[A-Za-z0-9_-]+$/.test(part)) return null;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const id = field(
      JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="))),
      "verification_id",
    );
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
};

/**
 * Only `VERIFIED` is published (coordinator 8049566919, as for actions: "succeeded and verified").
 * Its words are C9's (8048951436). A signed payload with any other verdict is not shown: the page
 * reads it as not found, which says nothing about the record.
 */
const VERIFIED_LINE = "The object is there as expected, read at the source.";
const CHECK_WORDS: Record<"pass" | "fail" | "unknown", string> = {
  pass: "passed",
  fail: "failed",
  unknown: "unknown",
};

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" }
  | { readonly kind: "unchecked" }
  | { readonly kind: "bad" }
  | {
      readonly kind: "signed";
      readonly payload: VerificationReceiptPayload;
      readonly retired: boolean;
      readonly jws: string;
      /** A page check's host: the answer's, not signed (ADR-038 §2.5); `null` when none. */
      readonly host: string | null;
    };

/**
 * R7-12f: a check's name as `/rv` shows it. The public receipt's words where it has them, the name
 * kept in `title`; else the name as given, breaking only after an underscore, never inside a word.
 */
export function CheckName({ check }: { check: string }) {
  const words = checkWords(check);
  if (words !== undefined) return <span title={check}>{words}</span>;
  const parts = check.split(/(?<=_)/);
  return (
    <code>
      {parts.map((p, i) => (
        <Fragment key={i}>
          {i > 0 && <wbr />}
          {p}
        </Fragment>
      ))}
    </code>
  );
}

/**
 * R7-C6-3 (C6, C12 8162460237): the time of a read, its date and its hour each kept whole, so on a
 * narrow screen it wraps after the comma ("24 Dec 2026," / "12:00 UTC") rather than pushing the
 * table past the screen.
 */
function CheckedAt({ at }: { at: string }) {
  const text = absoluteUtc(at);
  const comma = text.indexOf(", ");
  if (comma < 0) return <>{text}</>;
  return (
    <>
      <span className="checked-at-part">{text.slice(0, comma + 1)}</span>{" "}
      <span className="checked-at-part">{text.slice(comma + 2)}</span>
    </>
  );
}

/**
 * A page check's host, each label whole with its dot, a line breaking only after a dot (C12
 * 8163103489): a break after a hyphen made part of a label read as a name of its own. A label wider
 * than the line still breaks inside (CSS). Copying gives the plain host.
 */
function HostName({ host }: { host: string }) {
  const labels = host.split(".");
  return (
    <code className="public-host">
      {labels.map((label, i) => {
        const last = i === labels.length - 1;
        return (
          <Fragment key={i}>
            <span className="public-host-label">{last ? label : `${label}.`}</span>
            {!last && <wbr />}
          </Fragment>
        );
      })}
    </code>
  );
}

export function PublicVerificationFrame({ children }: { children: ReactNode }) {
  return (
    <main>
      <h1>Levyrail verification</h1>
      {children}
    </main>
  );
}

/** Results that mean the signature was checked and is not good: nothing of the payload is shown. */
const BAD = new Set(["malformed", "invalid_signature", "wrong_issuer", "key_revoked"]);

/** The answer, then the keys, then the verifier: the page's state, never a rejection. */
async function read(
  client: ApiClient,
  publicId: string,
  check: VerificationCheck | undefined,
): Promise<State> {
  let answer: unknown;
  try {
    answer = await client.request<unknown>(
      "GET",
      `/public/verifications/${encodeURIComponent(publicId)}`,
    );
  } catch (err: unknown) {
    const missing = isDefiniteRefusal(err) && err.problem.status === 404;
    return { kind: missing ? "missing" : "failed" };
  }
  if (!isAnswer(answer)) return { kind: "failed" };
  if (check === undefined) return { kind: "unchecked" };
  const jws = answer.signature.jws;
  // A JWS of another record than the one the answer names is a bad signature here.
  if (namedVerificationId(jws) !== answer.verification_id) return { kind: "bad" };
  try {
    const jwks = await client.request<unknown>("GET", RECEIPT_KEYS_PATH);
    const v = await check.verify(jws, jwks, {
      expectedIssuer: check.expectedIssuer,
      expectedVerificationId: answer.verification_id,
    });
    if ((v.result === "valid" || v.result === "valid_key_retired") && v.payload) {
      if (v.payload.verdict !== "VERIFIED") return { kind: "missing" };
      // The host is not signed, so it stands only beside the signed type it belongs to.
      if (answer.host !== undefined && v.payload.type !== PAGE_CHECK) return { kind: "failed" };
      return {
        kind: "signed",
        payload: v.payload,
        retired: v.result === "valid_key_retired",
        jws,
        host: answer.host ?? null,
      };
    }
    return { kind: BAD.has(v.result) ? "bad" : "unchecked" };
  } catch {
    // No keys, or a verifier that threw: nothing is claimed either way.
    return { kind: "unchecked" };
  }
}

export function PublicVerificationPage({
  client,
  publicId,
  check,
  copy = (text) => {
    return navigator.clipboard.writeText(text);
  },
}: {
  client: ApiClient;
  publicId: string;
  check?: VerificationCheck | undefined;
  copy?: ((text: string) => Promise<void>) | undefined;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [copied, setCopied] = useState<"" | "done" | "failed">("");
  useEffect(() => {
    let current = true;
    setState({ kind: "loading" });
    void read(client, publicId, check).then((s) => {
      if (current) setState(s);
    });
    return () => {
      current = false;
    };
  }, [client, publicId, check, attempt]);

  const again = (
    <p>
      <Button
        onClick={() => {
          setAttempt((n) => n + 1);
        }}
      >
        Try again
      </Button>
    </p>
  );
  if (state.kind === "loading")
    return (
      <PublicVerificationFrame>
        <Loading />
      </PublicVerificationFrame>
    );
  if (state.kind === "missing")
    return (
      <PublicVerificationFrame>
        <p role="alert">There is no public verification at this address.</p>
      </PublicVerificationFrame>
    );
  if (state.kind === "failed")
    return (
      <PublicVerificationFrame>
        <LoadFailed>Could not load this verification.</LoadFailed>
        {again}
      </PublicVerificationFrame>
    );
  if (state.kind === "unchecked")
    return (
      <PublicVerificationFrame>
        <p role="alert">
          The signature could not be checked right now, so nothing of this verification is shown.
        </p>
        {again}
      </PublicVerificationFrame>
    );
  if (state.kind === "bad")
    return (
      <PublicVerificationFrame>
        {/* The one result that means "do not trust this": the receipt page's bad-signature tone. */}
        <p role="alert" className="signature-note" data-tone="warning">
          This verification's signature does not check out, so nothing of it is shown.
        </p>
      </PublicVerificationFrame>
    );
  const { payload: p, retired, jws, host } = state;
  const pageCheck = p.type === PAGE_CHECK;
  return (
    <main>
      <h1>Levyrail verification</h1>
      <p className="public-receipt-lead">
        A record of one check Levyrail made at the source: what was looked for and what was found.
      </p>
      <p className="public-receipt-lead">Checked by Levyrail. Not run or approved by Levyrail.</p>
      {/* The answer first (C12 S1): the word in a badge, never the colour alone, then one line. */}
      <div className="public-verification-verdict">
        <Badge tone="success">Verified</Badge>
        <p>{VERIFIED_LINE}</p>
      </div>
      <dl>
        <dt>Type</dt>
        <dd>
          <code>{p.type}</code>
        </dd>
        <dt>Provider</dt>
        <dd>{p.provider}</dd>
        {/* A page has no "since": it is only the moment of asking (ADR-038 §2.5), not shown. */}
        {!pageCheck && (
          <>
            <dt>Checked since</dt>
            <dd>{absoluteUtc(p.since)}</dd>
          </>
        )}
        {host !== null && (
          <>
            <dt>Site</dt>
            <dd>
              <HostName host={host} />
            </dd>
          </>
        )}
        <dt>Tier</dt>
        <dd>{p.tier === "full" ? "Full" : "Lite"}</dd>
      </dl>
      {p.checks.length > 0 && (
        // Three columns, the time right-aligned (C12 S2, as the client's link page in #2203).
        <table
          tabIndex={0}
          aria-labelledby="public-verification-checks"
          className="public-verification-checks"
        >
          <caption id="public-verification-checks">Checks</caption>
          <thead>
            <tr>
              <th scope="col">Check</th>
              <th scope="col">Result</th>
              <th scope="col">Checked at</th>
            </tr>
          </thead>
          <tbody>
            {p.checks.map((c) => (
              <tr key={`${c.check}-${c.checked_at}`}>
                <td>
                  <CheckName check={c.check} />
                </td>
                <td>{CHECK_WORDS[c.result]}</td>
                <td>
                  <CheckedAt at={c.checked_at} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {pageCheck && (
        // ADR-038 §2.5's fixed sentences, and C9's meaning line (8138203848 item 3).
        <>
          <p>
            This says the page showed this text to Levyrail at that time. It does not say the text
            is true, or who wrote it.
          </p>
          {host !== null && <p>Other people may be able to publish on this host.</p>}
        </>
      )}
      <p role="group" aria-label="Signature" className="signature-note" data-tone="neutral">
        {retired
          ? "Signed by Levyrail, with a key that has since been retired."
          : "Signed by Levyrail."}
      </p>
      {pageCheck && (
        // With no host (cleared after 90 days, ADR-038 §2.6), no line speaks of one (C9 8160007561).
        <p>
          {host !== null
            ? "The signature covers a hash of the full address. This page shows only its host; whoever has the full address can check that they belong together."
            : "The signature covers a hash of the full address. The address was removed after 90 days; whoever still has it can check that it belongs."}
        </p>
      )}
      <p className="public-receipt-how">
        Anyone can check this record's signature with Levyrail's{" "}
        <a href={RECEIPT_KEYS_PATH}>public keys</a>. <a href={STANDARD_URL}>How to check it</a>{" "}
        <Button
          onClick={() => {
            // No clipboard (not a secure context, some embedded browsers) throws before any
            // promise (C7 S2): it reads as a failed copy, as CopyCommand does.
            Promise.resolve()
              .then(() => copy(jws))
              .then(
                () => {
                  setCopied("done");
                },
                () => {
                  setCopied("failed");
                },
              );
          }}
        >
          Copy receipt (JWS)
        </Button>{" "}
        <span role="status">
          {copied === "done" ? "Copied." : copied === "failed" ? "Could not copy." : ""}
        </span>
      </p>
    </main>
  );
}
