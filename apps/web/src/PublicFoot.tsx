import { useEffect, useState } from "react";
import { useReadingNow } from "./busy.js";

/**
 * The foot of the public pages `/r` and `/rv` (R7-12e, C12 8135942890): a stranger who scanned the
 * QR can reach what a Levyrail receipt is, and who runs the service, as from the sign-in card.
 * A <footer> landmark beside the page's one <main>.
 */
export function PublicFoot() {
  // Not under "Loading…" (R7-12-F1, C12 8160765012): drawn there, it dropped when the answer
  // landed. The first draw waits one effect, so the page's <Loading> has counted itself by then.
  const reading = useReadingNow();
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  if (!mounted || reading) return null;
  return (
    <footer className="auth-foot public-foot">
      <a href="https://levyrail.com/receipt-standard">What is a Levyrail receipt?</a>
      <a href="https://levyrail.com">levyrail.com</a>
      <a href="https://levyrail.com/privacy">Privacy</a>
      <a href="https://levyrail.com/terms">Terms</a>
    </footer>
  );
}
