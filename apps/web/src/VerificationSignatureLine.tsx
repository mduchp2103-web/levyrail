import { useEffect, useState } from "react";
import {
  signatureWords,
  type ShownFacts,
  type SignatureOutcome,
  type VerificationSignatureApi,
} from "./verification-check.js";
import { Button } from "./ui/Button.js";
import { Icon } from "./ui/Icon.js";

/**
 * One polite line under "Signed, key …": the browser's own check of the JWS. It keeps its place
 * while checking, so nothing below it moves; a signature that does not check out is a warning.
 */
export function VerificationSignatureLine({
  check,
  jws,
  id,
  shown,
  onWarning,
}: {
  check: VerificationSignatureApi;
  jws: string;
  id: string;
  shown: ShownFacts;
  /** Told whether the finished check is a warning, so the key's words above can follow (F16-20). */
  onWarning?: (warning: boolean) => void;
}) {
  const { verdict, type, provider, since } = shown;
  // A check that could not run is asked again by the button (C7 nit); the count restarts it.
  const [attempt, setAttempt] = useState(0);
  const [outcome, setOutcome] = useState<SignatureOutcome | { readonly kind: "checking" }>({
    kind: "checking",
  });
  useEffect(() => {
    let current = true;
    setOutcome({ kind: "checking" });
    void check.checkVerificationSignature(jws, id, { verdict, type, provider, since }).then((o) => {
      if (current) setOutcome(o);
    });
    return () => {
      current = false;
    };
  }, [check, jws, id, verdict, type, provider, since, attempt]);
  const warning =
    outcome.kind === "bad" || outcome.kind === "key_revoked" || outcome.kind === "differs";
  useEffect(() => {
    onWarning?.(warning);
  }, [onWarning, warning]);
  return (
    <>
      <span
        role="status"
        className="verification-signature-check"
        data-tone={warning ? "warning" : undefined}
      >
        {/* Not by colour alone (C12 S3): the icon is decoration, the words carry the meaning. */}
        {warning && (
          <>
            <Icon name="triangle-alert" />{" "}
          </>
        )}
        {signatureWords(outcome)}
      </span>
      {outcome.kind === "unchecked" && (
        <>
          {" "}
          <Button
            variant="ghost"
            size="sm"
            icon={<Icon name="refresh-cw" />}
            onClick={() => {
              setAttempt((n) => n + 1);
            }}
          >
            Try again
          </Button>
        </>
      )}
    </>
  );
}
