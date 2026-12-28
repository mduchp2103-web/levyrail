/**
 * What each check of a public receipt read, in words (C3's wording 8010028802, spec §3): the line
 * describes the check, not its outcome. Shared by the public receipt and `/rv` (R7-12f); a name
 * not here has no words of ours (C9 8137037674) and is shown as given.
 */
export const CHECK_WORDS: Readonly<Record<string, string>> = {
  public_url: "Read the page at its public address and matched it to this post",
  rest_readback: "Read the post back through the site's API: its status and its content",
  http_check:
    "Called the address set before approval and compared the answer with what was declared",
};

export function checkWords(check: string): string | undefined {
  return Object.hasOwn(CHECK_WORDS, check) ? CHECK_WORDS[check] : undefined;
}
