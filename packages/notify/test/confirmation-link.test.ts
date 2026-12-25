import { expect, it } from "vitest";
import { buildConfirmationLinkEmail } from "../src/index.js";

const base = {
  agencyName: "Studio Nord",
  withdraws: false,
  expiresAt: new Date("2027-01-08T09:30:59.000Z"),
  appOrigin: "https://app.example.com",
  token: "AbCdEfGhIjKlMnOpQrSt_-",
};

it("asks to confirm: the agency, the link with the token in its fragment, the expiry", () => {
  expect(buildConfirmationLinkEmail(base)).toEqual({
    subject: "Levyrail: Please confirm a receipt",
    text: `Studio Nord asks you to confirm a receipt of work done for you.

Open the link to see the receipt:
https://app.example.com/confirm#AbCdEfGhIjKlMnOpQrSt_-

A receipt is Levyrail's record of an action done for you and what Levyrail checked about it.

Nothing is confirmed until you press the button on that page.
You can answer once with this link, until 2027-01-08 09:30 UTC. Anyone who has it can use it, so do not forward it.

If you did not expect this email, you can ignore it.
`,
  });
});

it("a link that withdraws says so, and never asks to confirm", () => {
  const m = buildConfirmationLinkEmail({ ...base, withdraws: true });
  expect(m.subject).toBe("Levyrail: A link to withdraw your confirmation");
  expect(m.text).toContain("to withdraw your confirmation of a receipt.");
  expect(m.text).toContain("Nothing changes until you press");
  expect(m.text).not.toContain("asks you to confirm");
});

it("a name cannot add a line, hide text or reach the subject", () => {
  const m = buildConfirmationLinkEmail({
    ...base,
    agencyName: "Bad\r\nOpen: this\u202e\u2028x",
  });
  expect(m.text.split("\n")[0]).toBe(
    "Bad Open: this x asks you to confirm a receipt of work done for you.",
  );
  expect(m.subject).toBe("Levyrail: Please confirm a receipt");
});

it("a name that a mail reader would turn into a link or an address is not printed", () => {
  const first = (agencyName: string) =>
    buildConfirmationLinkEmail({ ...base, agencyName }).text.split("\n")[0] ?? "";
  for (const n of [
    "https://evil.example",
    "Go to evil.example/x",
    "WWW.evil",
    "a@b",
    "żółw.pl",
    "ftp://1",
    "Call +48 600 700 800",
    "Help (22) 555-01-23",
    "Call 555 0123",
    "12345678",
    "Call 600/700/800",
    "Call 600\u2013700\u2013800",
    "Call 600 \u00b7 700 \u00b7 800",
    "Call +48_600_700_800",
    "1.2.3.4/login",
    "cafe\u0301.com",
    "कंपनी.com",
    "कंपनी.भारत",
    "x_.com",
    "\u{1F600}.ws",
    "evil\u200b.com",
    "evil.\u00adcom",
    "evil\u3002com",
    "ｅｖｉｌ．ｃｏｍ",
  ])
    expect(first(n)).toBe(
      "An agency that uses Levyrail asks you to confirm a receipt of work done for you.",
    );
  for (const n of [
    "Studio S.A.",
    "Smith & Co.",
    "No. 7 Design",
    "Agency 2.0",
    "Est. 1998",
    "24/7 Web",
    "Studio 54 since 1998",
    "360\u00b0 Media, 24/7",
    "Müller & Søn",
    "Café Śródmieście",
  ])
    expect(first(n).startsWith(`${n} asks you`)).toBe(true);
});

it("refuses an origin or a token of another form, without echoing it", () => {
  for (const appOrigin of ["http://app.example.com", "https://app.example.com/", "", "https://a b"])
    expect(() => buildConfirmationLinkEmail({ ...base, appOrigin })).toThrow("https origin");
  for (const token of ["", "short", `${base.token}x`, "AbCdEfGhIjKlMnOpQrSt+/"])
    expect(() => buildConfirmationLinkEmail({ ...base, token })).toThrow(
      /^token is 22 characters of base64url$/,
    );
  const dev = { ...base, appOrigin: "http://localhost:3000" };
  expect(buildConfirmationLinkEmail(dev).text).toContain("http://localhost:3000/confirm#");
});
