// Where an approval prompt may go (ADR-013 §2.3, C4 on #902): only a private one-to-one chat.
// Telegram gives a user's private chat a positive id and a group or a channel a negative one;
// Slack names a direct-message conversation `D…`, a channel `C…` and a private group `G…`.
// Alerts may go to groups; prompts may not. Anything that is not clearly private is refused.

export function isPrivateChat(provider: string, destination: string): boolean {
  if (provider === "telegram") return /^[1-9][0-9]{0,19}$/.test(destination);
  if (provider === "slack") return /^D[A-Z0-9]{8,20}$/.test(destination);
  return false;
}
