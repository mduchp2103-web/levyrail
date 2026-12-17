// The privacy page's section on reserving a place on a paid plan (ADR-022 §4, §7), in the approved
// wording. It ships with /reserve, never with a placeholder. The numbers are upper bounds that hold
// for the code on main: rate-limit rows live at most about 49 hours (a day window, deleted hourly once
// the window ended more than 24 hours ago, migration 0099), and backups are kept seven days (Render). Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(resolve(import.meta.dirname, "../landing/public/privacy.html"), "utf8");
const section = /<h2 id="reserve">[\s\S]*?<\/ul>/.exec(html)?.[0] ?? "";
const text = section
  .replace(/<[^>]+>/g, " ")
  .replace(/&#x27;/g, "'")
  .replace(/\s+/g, " ");

describe("privacy: reserving a place on a paid plan", () => {
  it("has the section", () => {
    expect(text).toContain("Reserving a place on a paid plan");
  });

  it("says what is kept and what is not", () => {
    expect(text).toContain(
      "We keep your email address, the plan you chose, your number of clients, which wording of the consent sentence you were shown, and when.",
    );
    expect(text).toContain(
      "We do not keep your IP address, your browser's details or any other request data with it.",
    );
  });

  it("says why, the basis, and that nothing is charged", () => {
    expect(text).toContain("on the basis of your consent");
    expect(text).toContain("Nothing is charged, and reserving a place is not an order.");
  });

  it("says how long, and names a real number of backup days", () => {
    expect(text).toContain("We keep it for 12 months from the day you reserved.");
    expect(text).not.toMatch(/BACKUP_DAYS/);
    expect(text).toMatch(
      /A deleted entry stays in our database backups until they expire, within \d+ days\./,
    );
  });

  it("keeps the one-way codes for at most three days", () => {
    expect(text).toContain("never the addresses themselves, for at most three days.");
    expect(text).not.toMatch(/at most one day/);
  });

  it("makes no compliance claim", () => {
    expect(text).not.toMatch(/GDPR[- ]compliant|compliant|certified/i);
  });
});
