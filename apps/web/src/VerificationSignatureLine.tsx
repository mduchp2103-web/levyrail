import { useEffect, useState } from "react";
import {
  signatureWords,
  type SignatureOutcome,
  type VerificationSignatureApi,
} from "./verification-check.js";

/**
 * One polite line under "Signed, key …": the browser's own check of the JWS. It keeps its place
 * while checking, so nothing below it moves; a signature that does not check out is a warning.
 */
export function VerificationSignatureLine({
  check,
  jws,
  id,
}: {
  check: VerificationSignatureApi;
  jws: string;
  id: string;
}) {
  const [outcome, setOutcome] = useState<SignatureOutcome | { readonly kind: "checking" }>({
    kind: "checking",
  });
  useEffect(() => {
    let current = true;
    setOutcome({ kind: "checking" });
    void check.checkVerificationSignature(jws, id).then((o) => {
      if (current) setOutcome(o);
    });
    return () => {
      current = false;
    };
  }, [check, jws, id]);
  return (
    <span
      role="status"
      className="verification-signature-check"
      data-tone={outcome.kind === "bad" || outcome.kind === "key_revoked" ? "warning" : undefined}
    >
      {signatureWords(outcome)}
    </span>
  );
}
