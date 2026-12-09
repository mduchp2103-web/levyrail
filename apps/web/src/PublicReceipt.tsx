import { useEffect, useState } from "react";
import { isDefiniteRefusal, type ApiClient } from "./api.js";
import { fillPath } from "./levyrail-api.js";
import { LoadFailed, Loading } from "./PageState.js";

/**
 * `GET /public/receipts/{public_id}` (api-spec §6.6, ADR-005 §2.11): `planned`, typed by hand
 * until it is in the OpenAPI document. The API builds this answer by copying an allowlist.
 */
export interface PublicReceipt {
  readonly schema: string;
  readonly action_id: string;
  readonly type: string;
  readonly snapshot: { readonly hash: string };
  readonly target?: { readonly host?: string };
  readonly verification: {
    readonly checks: readonly {
      readonly check: string;
      readonly result: string;
      readonly checked_at: string;
    }[];
  };
}

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly receipt: PublicReceipt };

const SCHEMA = "levyrail.public_receipt.v1";
const text = (v: unknown): v is string => typeof v === "string";
const field = (o: unknown, name: string): unknown =>
  typeof o === "object" && o !== null ? (o as Record<string, unknown>)[name] : undefined;
/** Only a well-formed answer is shown; anything else is treated as a failure, never guessed. */
function isPublicReceipt(a: unknown): a is PublicReceipt {
  const checks = field(field(a, "verification"), "checks");
  return (
    field(a, "schema") === SCHEMA &&
    text(field(a, "action_id")) &&
    text(field(a, "type")) &&
    text(field(field(a, "snapshot"), "hash")) &&
    Array.isArray(checks) &&
    // §6.6: at least one and at most 50 checks; a receipt without evidence is not a receipt.
    checks.length >= 1 &&
    checks.length <= 50 &&
    checks.every(
      (c: unknown) =>
        // The projection carries passing checks only (§6.6); any other result means it is wrong.
        text(field(c, "check")) && field(c, "result") === "pass" && text(field(c, "checked_at")),
    )
  );
}

/**
 * Public receipt, for signed-out readers (spec LEV-005 §3.1). This screen asks only the public
 * route — never the session, never the private receipt — and it prints the allowlisted fields
 * one by one, so a field the answer should not carry is not shown either. An answer that is not
 * exactly a public receipt (another schema, a check that did not pass) is not shown at all.
 */
export function PublicReceiptPage({ client, publicId }: { client: ApiClient; publicId: string }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  useEffect(() => {
    let current = true;
    setState({ kind: "loading" });
    client
      .request<unknown>("GET", fillPath("/public/receipts/{public_id}", { public_id: publicId }))
      .then(
        (answer) => {
          if (!current) return;
          setState(
            isPublicReceipt(answer) ? { kind: "ready", receipt: answer } : { kind: "failed" },
          );
        },
        (err: unknown) => {
          if (!current) return;
          const missing = isDefiniteRefusal(err) && err.problem.status === 404;
          setState({ kind: missing ? "missing" : "failed" });
        },
      );
    return () => {
      current = false;
    };
  }, [client, publicId]);

  if (state.kind === "loading") return <Loading />;
  if (state.kind === "missing")
    return <p role="alert">Not found. This receipt does not exist or is not public.</p>;
  if (state.kind === "failed") return <LoadFailed>Could not load the receipt.</LoadFailed>;
  const { receipt } = state;
  const passed = receipt.verification.checks;
  return (
    <main>
      <h1>Levyrail receipt</h1>
      <dl>
        <dt>Action</dt>
        <dd>{receipt.action_id}</dd>
        <dt>Type</dt>
        <dd>{receipt.type}</dd>
        <dt>Snapshot hash</dt>
        <dd>{receipt.snapshot.hash}</dd>
        {text(receipt.target?.host) && (
          <>
            <dt>Target</dt>
            <dd>{receipt.target.host}</dd>
          </>
        )}
      </dl>
      <h2>Checks that passed</h2>
      <ul>
        {passed.map((c, i) => (
          <li key={i}>
            {c.check} at {c.checked_at}
          </li>
        ))}
      </ul>
    </main>
  );
}
