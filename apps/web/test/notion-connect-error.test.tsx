import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONNECT_ERROR_SENTENCES,
  connectResultOf,
  type ConnectorsApi,
  forgetConnectResult,
  UNKNOWN_CONNECT_ERROR,
} from "../src/connectors.js";
import { Connectors } from "../src/Connectors.js";

/**
 * After a failed connect the API sends the browser to `/connections?error=oauth_failed` for every
 * provider, Notion and WooCommerce alike: the address names no provider (connect-oauth.ts `failed`,
 * woocommerce-connect/routes.ts). The page cannot tell a Notion person from a store owner, so it
 * does not guess: the sentence leads with what anyone can do (try again), and the WooCommerce key
 * advice stays, word for word, as an aside that starts with "If you were connecting a WooCommerce
 * store", which a Notion person can skip.
 */
afterEach(() => {
  cleanup();
  forgetConnectResult();
  window.history.replaceState(null, "", "/");
});

const WOO_ASIDE =
  "If you were connecting a WooCommerce store, a key named Levyrail may be left in it: revoke it under WooCommerce → Settings → Advanced → REST API.";
const OAUTH_FAILED = `The connection did not complete. Nothing was connected. You can try again, after the next step if it applies to you. ${WOO_ASIDE}`;

const api: ConnectorsApi = {
  listConnectorAccounts: () => Promise.resolve({ data: [], more: false }),
  revokeConnectorAccount: () => Promise.reject(new Error("not used")),
  startNotionConnect: () => Promise.reject(new Error("not used")),
  startWooCommerceConnect: () => Promise.reject(new Error("not used")),
};

describe("a failed Notion connect (?error=oauth_failed)", () => {
  it("says try again before any WooCommerce advice", () => {
    expect(connectResultOf("?error=oauth_failed")).toEqual({
      kind: "error",
      sentence: OAUTH_FAILED,
    });
  });

  it("the WooCommerce part is only a conditional aside at the end", () => {
    const s = CONNECT_ERROR_SENTENCES.oauth_failed;
    expect(s.indexOf("WooCommerce")).toBe(
      s.indexOf(WOO_ASIDE) + "If you were connecting a ".length,
    );
    expect(s.endsWith(WOO_ASIDE)).toBe(true);
    // The retry is offered, not ordered, and points at the store step: a store owner revokes the
    // leftover key before a second try leaves a second one (C9 nit on #1961).
    expect(s).not.toContain("Try again.");
    expect(s.indexOf("after the next step")).toBeLessThan(s.indexOf(WOO_ASIDE));
  });

  it("the page shows it as an alert on the connections page", async () => {
    window.history.replaceState(null, "", "/connections?error=oauth_failed");
    render(<Connectors api={api} owner={{}} open={() => undefined} />);
    expect((await screen.findByRole("alert")).textContent).toBe(OAUTH_FAILED);
    expect(window.location.search).toBe("");
  });
});

describe("WooCommerce sentences are unchanged", () => {
  const KEY_LEFT =
    "A key named Levyrail may be left in the store: revoke it under WooCommerce → Settings → Advanced → REST API.";
  it.each([
    [
      "key_can_write",
      `The store's key could change data, and Levyrail only keeps read-only keys. Nothing was connected. ${KEY_LEFT}`,
    ],
    [
      "key_check_failed",
      `The store did not accept its new key, so nothing was connected. ${KEY_LEFT}`,
    ],
    [
      "rest_unavailable",
      "The store does not answer on the WooCommerce REST API. Turn on pretty permalinks and check that WooCommerce is active.",
    ],
  ] as const)("%s", (code, sentence) => {
    expect(connectResultOf(`?error=${code}`)?.sentence).toBe(sentence);
  });

  it("oauth_failed keeps the store key advice word for word", () => {
    expect(connectResultOf("?error=oauth_failed")?.sentence.endsWith(` ${WOO_ASIDE}`)).toBe(true);
  });
});

describe("an unknown provider or code", () => {
  it("a provider in the address is not read: the API does not send one", () => {
    for (const p of ["notion", "woocommerce", "shopify", "evil"])
      expect(connectResultOf(`?error=oauth_failed&provider=${p}`)?.sentence).toBe(OAUTH_FAILED);
  });

  it("an unknown code gets the generic sentence, with nothing about WooCommerce", () => {
    const s = connectResultOf("?error=something_new")?.sentence;
    expect(s).toBe(UNKNOWN_CONNECT_ERROR);
    expect(s).toBe("The connection did not complete. Nothing was connected.");
    expect(s).not.toContain("WooCommerce");
  });
});
