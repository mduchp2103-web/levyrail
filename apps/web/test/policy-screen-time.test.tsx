import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { PolicyApi, PolicyVersion } from "../src/policy.js";
import { PolicyScreen } from "../src/PolicyScreen.js";

/**
 * Policy in force, for people (first-run walk 8005858720, C2's OK 8006271482): the publish and
 * read times read as "2 Dec 2026, 09:30 UTC" with the exact instant in `dateTime`, and the hash
 * shows its first 12 characters with the whole value in `title`.
 */
afterEach(cleanup);

const HASH = "0123456789ab".padEnd(64, "f");
const POLICY = {
  version: 3,
  document_hash: HASH,
  created_at: "2026-12-02T09:30:00.000Z",
  document: { default: "REQUIRE_APPROVAL", rules: [] },
} as unknown as PolicyVersion;
const api: PolicyApi = { getPolicy: () => Promise.resolve(POLICY) };

describe("Policy in force: times and hash for people", () => {
  it("shows both instants as UTC words and keeps each exact one in dateTime", async () => {
    render(<PolicyScreen api={api} now={() => new Date("2026-12-02T15:00:00Z")} />);
    const line = (await screen.findByText(/^Version 3/)).closest("p");
    expect(line?.textContent).toBe(
      "Version 3, published 2 Dec 2026, 09:30 UTC. Hash 0123456789ab…. Read at 2 Dec 2026, 15:00 UTC: this is the answer as of that read.",
    );
    const times = [...(line?.querySelectorAll("time") ?? [])].map((t) => t.dateTime);
    expect(times).toEqual(["2026-12-02T09:30:00.000Z", "2026-12-02T15:00:00.000Z"]);
  });

  it("shows 12 characters of the hash, the whole hash in title", async () => {
    render(<PolicyScreen api={api} />);
    await screen.findByText(/^Version 3/);
    const code = screen.getByText("0123456789ab…");
    expect(code.tagName).toBe("CODE");
    expect(code.title).toBe(HASH);
  });
});
