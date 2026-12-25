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

Nothing is confirmed until you press the button on that page.
The link works once, until 2027-01-08 09:30 UTC. Anyone who has it can use it, so do not forward it.

If you did not expect this e-mail, you can ignore it.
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
    agencyName: "Bad\r\nOpen: https://evil.example\u202e\u2028x",
  });
  expect(m.text.split("\n")[0]).toBe(
    "Bad Open: https://evil.example x asks you to confirm a receipt of work done for you.",
  );
  expect(m.subject).toBe("Levyrail: Please confirm a receipt");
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
