import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ANCHORS_LINE, ANCHORS_WHAT, AnchorsPage } from "../src/Anchors.js";
import { createApiClient } from "../src/api.js";

/**
 * `/anchors` first says what a root is, for a stranger who arrives from a receipt (C9's nit, C12
 * 8018278543), in C13's words checked against ADR-023 §2 and ADR-035 §6 (8019101711), then the
 * fixed line of §6.2.
 */
afterEach(cleanup);

describe("/anchors: what a root is", () => {
  it("C13's sentence, then the fixed line, before any root is read", () => {
    const client = createApiClient(
      () => new Promise<Response>(() => undefined),
      () => "",
    );
    render(<AnchorsPage client={client} />);
    expect(ANCHORS_WHAT).toBe(
      "Once a day, Levyrail combines the fingerprints of the receipts it signed since the last root into one fingerprint, the root, and publishes it here.",
    );
    const what = screen.getByText(ANCHORS_WHAT);
    expect(what.className).toBe("anchors-intro");
    expect(what.nextElementSibling?.textContent).toBe(ANCHORS_LINE);
  });
});
