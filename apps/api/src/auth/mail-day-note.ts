// What the log says about the day's ceiling on sign-in mails (ADR-005 §20): at most three lines for
// each UTC day and process. Counts only: never an address, a network or a token.

/** Share of the ceiling, in percent, from which the log names the day's count. */
const WARN_PERCENT = 70;

/** Takes what one request did; gives the lines to log, each once for a UTC day. */
export function mailDayNotes(
  perDay: number,
  now: () => Date = () => new Date(),
): (r: { readonly created: boolean; readonly mailsToday: number | null }) => string[] {
  let day = "";
  const said = new Set<string>();
  return ({ created, mailsToday }) => {
    if (mailsToday === null) return [];
    const today = now().toISOString().slice(0, 10);
    if (today !== day) {
      day = today;
      said.clear();
    }
    const of = `${String(mailsToday)} of ${String(perDay)} today (UTC)`;
    const lines: [string, boolean, string][] = [
      ["refused", !created, `sign-in mail: the ceiling refused a mail at ${of}`],
      ["warn", mailsToday * 100 >= perDay * WARN_PERCENT, `sign-in mail: ${of}`],
      ["full", mailsToday >= perDay, `sign-in mail: the day's ceiling is used up, ${of}`],
    ];
    return lines.flatMap(([key, holds, line]) => {
      if (!holds || said.has(key)) return [];
      said.add(key);
      return [line];
    });
  };
}
