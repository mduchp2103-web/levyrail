import { verifyVerificationReceipt, type VerificationReceiptPayload } from "@levyrail/sdk";
import { type ReactNode, useEffect, useState } from "react";
import { isDefiniteRefusal, type ApiClient } from "./api.js";
import { LoadFailed, Loading } from "./PageState.js";
import { RECEIPT_KEYS_PATH } from "./receipt-verdict.js";
import { absoluteUtc } from "./ui/Time.js";
import { Badge, type Tone } from "./ui/Badge.js";
import { Button } from "./ui/Button.js";
import "./public-receipt.css";

/**
 * The public page of a verify-only receipt (ADR-032 §9 point 5), at `/rv/<public_id>`. DRAFT,
 * held for January: `GET /public/verifications/{public_id}` is not in the contract yet, and its
 * shape here is the short spec of levyrail-ops #4 (8048243678): the signature and nothing else.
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

/** Exactly `{ schema, kid, jws }`, with this schema and two strings: anything else is not shown. */
const isAnswer = (a: unknown): a is { schema: string; kid: string; jws: string } =>
  typeof a === "object" &&
  a !== null &&
  !Array.isArray(a) &&
  Object.keys(a).length === 3 &&
  field(a, "schema") === PUBLIC_VERIFICATION_SCHEMA &&
  typeof field(a, "kid") === "string" &&
  typeof field(a, "jws") === "string";

/**
 * The `verification_id` the JWS itself names, only to hand it to the verifier, which requires
 * one. Taking it from the answer proves nothing about which record this is (C13): it is never
 * shown and never claimed. `null` when the payload cannot be read: the check then does not pass.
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

/** The verdict in words (C9, levyrail-ops #4 8048951436). Not "verified" for anything but VERIFIED. */
const VERDICT_WORDS: Record<
  VerificationReceiptPayload["verdict"],
  { readonly word: string; readonly line: string; readonly tone: Tone }
> = {
  VERIFIED: {
    word: "Verified",
    line: "The object is there as expected, read at the source.",
    tone: "success",
  },
  MISMATCH: {
    word: "Mismatch",
    line: "The object is there but differs from what was expected.",
    tone: "danger",
  },
  NOT_FOUND: {
    word: "Not found",
    line: "Levyrail could not find the object at the source. It may not exist, or it may not be visible to Levyrail.",
    tone: "danger",
  },
  PENDING: { word: "Pending", line: "Not decided yet at the source.", tone: "warning" },
  UNVERIFIABLE: {
    word: "Cannot be verified",
    line: "Levyrail cannot say whether this happened. This is not a pass.",
    tone: "neutral",
  },
};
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
    };

export function PublicVerificationFrame({ children }: { children: ReactNode }) {
  return (
    <main>
      <h1>Public verification</h1>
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
  const id = namedVerificationId(answer.jws);
  if (id === null) return { kind: "bad" };
  try {
    const jwks = await client.request<unknown>("GET", RECEIPT_KEYS_PATH);
    const v = await check.verify(answer.jws, jwks, {
      expectedIssuer: check.expectedIssuer,
      expectedVerificationId: id,
    });
    if ((v.result === "valid" || v.result === "valid_key_retired") && v.payload)
      return {
        kind: "signed",
        payload: v.payload,
        retired: v.result === "valid_key_retired",
        jws: answer.jws,
      };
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
  const { payload: p, retired, jws } = state;
  const verdict = VERDICT_WORDS[p.verdict];
  return (
    <main>
      <h1>Levyrail verification</h1>
      <p className="public-receipt-lead">
        A record of one check Levyrail made at the source: what was looked for and what was found.
      </p>
      <p className="public-receipt-lead">Checked by Levyrail. Not run or approved by Levyrail.</p>
      {/* The answer first (C12 S1): the word in a badge, never the colour alone, then one line. */}
      <div className="public-verification-verdict">
        <Badge tone={verdict.tone}>{verdict.word}</Badge>
        <p>{verdict.line}</p>
      </div>
      <dl>
        <dt>Type</dt>
        <dd>
          <code>{p.type}</code>
        </dd>
        <dt>Provider</dt>
        <dd>{p.provider}</dd>
        <dt>Checked since</dt>
        <dd>{absoluteUtc(p.since)}</dd>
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
                  <code>{c.check}</code>
                </td>
                <td>{CHECK_WORDS[c.result]}</td>
                <td>{absoluteUtc(c.checked_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p role="group" aria-label="Signature" className="signature-note" data-tone="neutral">
        {retired
          ? "Signed by Levyrail, with a key that has since been retired."
          : "Signed by Levyrail."}
      </p>
      <p className="public-receipt-how">
        Anyone can check this record's signature with Levyrail's{" "}
        <a href={RECEIPT_KEYS_PATH}>public keys</a>. <a href={STANDARD_URL}>How to check it</a>{" "}
        <Button
          onClick={() => {
            copy(jws).then(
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
