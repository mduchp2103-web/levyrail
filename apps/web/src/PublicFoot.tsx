/**
 * The foot of the public pages `/r` and `/rv` (R7-12e, C12 8135942890): a stranger who scanned the
 * QR can reach what a Levyrail receipt is, and who runs the service, as from the sign-in card.
 * A <footer> landmark beside the page's one <main>.
 */
export function PublicFoot() {
  return (
    <footer className="auth-foot public-foot">
      <a href="https://levyrail.com/receipt-standard">What is a Levyrail receipt?</a>
      <a href="https://levyrail.com">levyrail.com</a>
      <a href="https://levyrail.com/privacy">Privacy</a>
      <a href="https://levyrail.com/terms">Terms</a>
    </footer>
  );
}
