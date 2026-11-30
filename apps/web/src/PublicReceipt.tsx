import { useEffect, useState } from "react";
import { ApiProblem, type ApiClient } from "./api.js";
import { fillPath } from "./levyrail-api.js";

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

const text = (v: unknown): v is string => typeof v === "string";
const field = (o: unknown, name: string): unknown =>
  typeof o === "object" && o !== null ? (o as Record<string, unknown>)[name] : undefined;
/** Only a well-formed answer is shown; anything else is treated as a failure, never guessed. */
function isPublicReceipt(a: unknown): a is PublicReceipt {
  const checks = field(field(a, "verification"), "checks");
  return (
    text(field(a, "action_id")) &&
    text(field(a, "type")) &&
    text(field(field(a, "snapshot"), "hash")) &&
    Array.isArray(checks) &&
    checks.every(
      (c: unknown) =>
        text(field(c, "check")) && text(field(c, "result")) && text(field(c, "checked_at")),
    )
  );
}

/**
 * Public receipt, for signed-out readers (spec LEV-005 §3.1). This screen asks only the public
 * route — never the session, never the private receipt — and it prints the allowlisted fields
 * one by one, so a field the answer should not carry is not shown either. Only passing checks
 * are listed; the page states what was checked, nothing more.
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
          const missing = err instanceof ApiProblem && err.problem.status === 404;
          setState({ kind: missing ? "missing" : "failed" });
        },
      );
    return () => {
      current = false;
    };
  }, [client, publicId]);

  if (state.kind === "loading") return <p role="status">Loading…</p>;
  if (state.kind === "missing")
    return <p role="alert">Not found. This receipt does not exist or is not public.</p>;
  if (state.kind === "failed") return <p role="alert">Could not load the receipt.</p>;
  const { receipt } = state;
  const passed = receipt.verification.checks.filter((c) => c.result === "pass");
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
      <h2>Independent checks that passed</h2>
      {passed.length === 0 ? (
        <p>None is listed on this receipt.</p>
      ) : (
        <ul>
          {passed.map((c, i) => (
            <li key={i}>
              {c.check} at {c.checked_at}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
