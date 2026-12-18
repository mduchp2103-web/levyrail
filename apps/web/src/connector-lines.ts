/**
 * What a verified read of a type does not prove, in closed words that follow from the type alone, so
 * nothing is stored (F1c D-c3, ADR-011c D-w3). Shown only beside a read that passed: a line that says
 * what was checked would be false next to an `unknown`.
 */
const LINES: Readonly<Record<string, string>> = {
  "woocommerce.create_product":
    "The product's description, price and images were not checked: only its name, status and store. Its date is the store's own and can be changed there.",
  "woocommerce.refund_order":
    "WooCommerce recorded a gateway refund; Levyrail did not confirm the payout.",
};

/** The closed line of an action type, or null when it has none. */
export const typeLine = (type: string | undefined): string | null =>
  type !== undefined && Object.hasOwn(LINES, type) ? (LINES[type] ?? null) : null;
