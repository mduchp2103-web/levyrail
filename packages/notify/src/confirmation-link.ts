import { cleanOrgName } from "./weekly-report.js";

/** What the e-mail of a client's link says (ADR-034 §3.2, "The request", step 2). */
export interface ConfirmationLinkInput {
  /** The agency's name as the client knows it: a tenant's text, cleaned here. */
  readonly agencyName: string;
  /** Whether the client has an active confirmation, which the link then withdraws. */
  readonly withdraws: boolean;
  readonly expiresAt: Date;
  /** `https://app.example.com`, no trailing slash. */
  readonly appOrigin: string;
  /** 16 random bytes in base64url: 22 characters. */
  readonly token: string;
}

const ORIGIN = /^(https:\/\/[a-z0-9.-]+|http:\/\/localhost)(:[0-9]{1,5})?$/;
const TOKEN = /^[A-Za-z0-9_-]{22}$/;

/**
 * What a mail reader would turn into a link, an address or a call: seven digits or more with no letter
 * between them, whatever separates them. A name with one is not printed: the first line goes to a third
 * party and must not lead anywhere but to the confirmation. It is matched in its NFKC form and without
 * the characters that nobody sees. When in doubt it is withheld: the sentence without the name is as true.
 */
const LINK_LIKE =
  /:\/\/|@|www\.|[^\s.][.\u3002]\p{L}[\p{L}\p{M}]|(?:\p{N}{1,3}\.){3}\p{N}|(?:\p{N}[^\p{L}\p{N}]*){7}/iu;
const UNSEEN = /\p{Default_Ignorable_Code_Point}|\u2800/gu;
/** What a person can see: a letter, a digit, a mark of punctuation or a symbol. */
const SEEN = /[\p{L}\p{N}\p{P}\p{S}]/u;

/**
 * The agency's name for its client: in the e-mail below, and on the page behind its link. A name that
 * shows nothing to a person is withheld as a link-like one is. Both are decided without the characters
 * that nobody sees, taken out before the cleaning makes a space of some of them.
 */
export const confirmationAgencyName = (name: string): string => {
  const visible = name.replace(UNSEEN, "");
  const read = cleanOrgName(visible).normalize("NFKC");
  // `visible` too: for a name of nothing, `read` is the words "(no name)".
  const shows = SEEN.test(visible) && SEEN.test(read);
  return LINK_LIKE.test(read) || !shows ? "An agency that uses Levyrail" : cleanOrgName(name);
};

/**
 * Plain text. The subject holds nothing of a tenant, and the body names no receipt and no client: the
 * page behind the link shows them. The token is in the fragment, which no server receives.
 */
export function buildConfirmationLinkEmail(i: ConfirmationLinkInput): {
  readonly subject: string;
  readonly text: string;
} {
  // No value in the error: one of them is a secret.
  if (!ORIGIN.test(i.appOrigin)) throw new RangeError("appOrigin is an https origin");
  if (!TOKEN.test(i.token)) throw new RangeError("token is 22 characters of base64url");
  const agency = confirmationAgencyName(i.agencyName);
  const until = `${i.expiresAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const [subject, ask, act] = i.withdraws
    ? [
        "A link to withdraw your confirmation",
        "sent you a link to withdraw your confirmation of a receipt.",
        "Nothing changes until you press the button on that page.",
      ]
    : [
        "Please confirm a receipt",
        "asks you to confirm a receipt of work done for you.",
        "Nothing is confirmed until you press the button on that page.",
      ];
  return {
    subject: `Levyrail: ${subject}`,
    text: [
      `${agency} ${ask}`,
      "",
      "Open the link to see the receipt:",
      `${i.appOrigin}/confirm#${i.token}`,
      "",
      "A receipt is Levyrail's record of an action done for you and what Levyrail checked about it.",
      "",
      act,
      `You can answer once with this link, until ${until}. Anyone who has it can use it, so do not forward it.`,
      "",
      "If you did not expect this email, you can ignore it.",
      "",
    ].join("\n"),
  };
}
