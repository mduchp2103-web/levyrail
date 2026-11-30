import { normalizeEmail } from "./identity.js";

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

export interface OutboxMessage extends EmailMessage {
  /** When the outbox took the message (this process's clock). */
  readonly createdAt: Date;
}

/**
 * The `outbox` sender (ADR-005 §8 item 1): the message is sent nowhere and kept in this
 * process's memory for the end-to-end test to read, at most 100 messages, each for at most 15
 * minutes (the token's lifetime). Nothing is stored in the database and nothing is logged.
 * Development and staging only: `loadAuthConfig` refuses it in production.
 */
export class OutboxEmailSender implements EmailSender {
  static readonly MAX_MESSAGES = 100;
  static readonly MAX_AGE_MS = 15 * 60_000;
  /** Newest first. `at` is the monotonic clock: the 15 minutes do not follow a wall clock set back. */
  private kept: {
    readonly message: EmailMessage;
    readonly createdAtMs: number;
    readonly at: number;
  }[] = [];
  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly monotonicMs: () => number = () => performance.now(),
  ) {}

  private prune(): void {
    const oldest = this.monotonicMs() - OutboxEmailSender.MAX_AGE_MS;
    this.kept = this.kept.filter((k) => k.at > oldest);
  }

  /** Kept under the normalised address (§2.1); something that is not an address is not kept. */
  send(message: EmailMessage): Promise<void> {
    this.prune();
    const to = normalizeEmail(message.to);
    if (to !== null) {
      this.kept.unshift({
        message: { to, subject: message.subject, text: message.text },
        createdAtMs: this.now().getTime(),
        at: this.monotonicMs(),
      });
      this.kept.length = Math.min(this.kept.length, OutboxEmailSender.MAX_MESSAGES);
    }
    return Promise.resolve();
  }

  /** The newest message kept for exactly this address (normalised as in §2.1). Consumes nothing. */
  newestFor(to: string): OutboxMessage | undefined {
    const address = normalizeEmail(to);
    if (address === null) return undefined;
    this.prune();
    const found = this.kept.find((k) => k.message.to === address);
    // A copy: nothing a reader does to it reaches what is kept.
    return found && { ...found.message, createdAt: new Date(found.createdAtMs) };
  }

  /** How many messages are held right now. Drops nothing itself. */
  get size(): number {
    return this.kept.length;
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
