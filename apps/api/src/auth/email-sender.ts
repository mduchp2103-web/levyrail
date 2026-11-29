/**
 * Outgoing e-mail (ADR-005 §2.7). The token row is committed before `send` is called; a send
 * that fails or times out is not retried automatically (hard rule 5): the user asks again.
 */
export interface EmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<void>;
}

/** Keeps messages in memory. Tests read the link from it; staging uses it until a provider exists. */
export class FakeEmailSender implements EmailSender {
  readonly sent: EmailMessage[] = [];
  /** Set to make the next sends fail, as a provider outage would. */
  failing = false;
  send(message: EmailMessage): Promise<void> {
    if (this.failing) return Promise.reject(new Error("fake provider down"));
    this.sent.push(message);
    return Promise.resolve();
  }
}

/** Development only: prints the message. Refused at start-up outside development. */
export function consoleEmailSender(print: (line: string) => void): EmailSender {
  return {
    send(message) {
      print(`e-mail to ${message.to}: ${message.subject}\n${message.text}`);
      return Promise.resolve();
    },
  };
}

/** The one sign-in message. The same text for a new and a known address; nothing about the account. */
export function signInMessage(to: string, appOrigin: string, token: string): EmailMessage {
  // The token is in the fragment: it never reaches a server log, a proxy or a Referer.
  const link = `${appOrigin}/auth/callback#token=${token}`;
  return {
    to,
    subject: "Your Levyrail sign-in link",
    text: `Open this link to sign in to Levyrail. It works once and expires in 15 minutes.\n\n${link}\n\nIf you did not ask for it, ignore this message.`,
  };
}
