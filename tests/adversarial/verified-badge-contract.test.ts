import { describe, it } from "vitest";

// C8 published the interface on #278. The public receipt route is implemented,
// and these assertions wait for the badge UI in #1262.
describe("public receipt Verified badge (#1262)", () => {
  it.todo("#1262 only shows a badge for a public receipt with passing independent checks");
  it.todo("#1262 removes the badge when the receipt is unavailable or has been erased");
  it.todo("#1262 links each receipt's embed to its own public ID and serving origin");
});
