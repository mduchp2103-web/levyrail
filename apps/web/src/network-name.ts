import { CHAIN_NAMES } from "./anchor-lines.js";

/**
 * A wallet's network in words (walk 5, finding 7): the same names as the anchors page
 * (ADR-023 §4.3), without its "(test network)" tag, because the wallet pages add their own
 * "(test network: not real money)" from the asset list. An unknown network shows its CAIP-2 id.
 */
export function networkName(id: string): string {
  const name = Object.hasOwn(CHAIN_NAMES, id) ? CHAIN_NAMES[id] : undefined;
  return name === undefined ? id : name.replace(/ \(test network\)$/, "");
}
