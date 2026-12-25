// Independent tester (C10): the title fold of the public-URL check (`foldTitle`, apps/worker/src/verify/public.ts,
// ADR-001c §3) makes more titles match, never a different one. The folded title must still be found in a page
// that shows the same title in WordPress's typographic form, and must NOT be found when the page shows a
// title that differs by a character, a space, a sign or a letter (C14's nit on #2373: `Room 2x4` against `Room 2x5`).
// Scope: this is the pair `containsText(foldTitle(shown), foldTitle(title))` alone, without the real check's
// decode, trim and heading extraction. Two cases are accepted on purpose and are not pinned here: the page text is
// searched for the title, so a longer page text such as `Room 2x44` contains `Room 2x4`; and the fold merges `'` with
// `"` and `--` with `-` (ADR-001c §3).
import { describe, expect, it } from "vitest";
import { containsText, foldTitle } from "../src/verify/public.js";

const found = (shown: string, title: string) => containsText(foldTitle(shown), foldTitle(title));

describe("foldTitle matches the same title in WordPress's typographic form", () => {
  it.each([
    ["Room 2×4", "Room 2x4"],
    ["Don’t panic", "Don't panic"],
    ["My post – part 1", "My post - part 1"],
    ["Wait… what", "Wait... what"],
    ["Acme ™ 2027", "Acme (tm) 2027"],
    ["Tom & Jerry’s “launch”", `Tom & Jerry's "launch"`],
    ["Yes — really", "Yes -- really"],
    ["WordPress themes", "Wordpress themes"],
  ])("%j is found for %j", (shown, title) => {
    expect(found(shown, title)).toBe(true);
  });
});

describe("foldTitle never makes a different title match", () => {
  it.each([
    ["Room 2×5", "Room 2x4"], // a digit
    ["Room 2×4", "Room 2x44"], // a longer number
    ["Dont panic", "Don't panic"], // a missing apostrophe
    ["Don’t panic!", "Don't panic?"], // another mark after it
    ["My post – part 2", "My post - part 1"],
    ["My post – part", "My post - part 1"], // a shorter title
    ["My post + part 1", "My post - part 1"], // another sign
    ["AB", "A-B"], // a dash is not nothing
    ["Post 2027", "Post - 2027"],
    ["Wait.. what", "Wait... what"], // two dots are not an ellipsis
    ["Wait… what", "Wait.... what"], // four dots are not one ellipsis
    ["Acme ™", "Acme (r)"],
    ["Acme (tm)", "Acme (tn)"],
    ["Tom & Jerry’s “launch”", `Tom & Jerry's "launch" party`],
    ["Yes — really", "Yes -- really!"],
    ["WordPres themes", "Wordpress themes"],
    ["Room two by four", "Room 2x4"],
    // letters outside ASCII are letters: a fold that dropped them would turn a title into nothing, and nothing is found everywhere
    ["Cafe", "Café"],
    ["Caf", "Café"],
    ["Café", "Cafe"],
    ["Привет мир", "Привет всем"],
    ["Привет", "Hello"],
    ["Hello world", "Привет мир"],
    ["你好世界", "你好中国"],
    ["Hello", "你好"],
    ["Tom Jerry", "Tom & Jerry"],
    ["QA", "Q&A"],
    ["", "Room 2x4"],
    // spaces and dashes (a fold that removed or merged them would join or split words)
    ["Resign", "Re sign"],
    ["A  B", "A B"],
    ["A-B", "A - B"],
    ["Re sign", "Re-sign"],
    // signs and punctuation are part of a title
    ["Area 10 m2", "Area 10 m²"],
    ["Acme", "Acme®"],
    ["Price 5", "Price €5"],
    ["C", "C#"],
    ["Top 10", "Top 10%"],
    ["Ratio 12", "Ratio 1:2"],
    ["Acme tm", "Acme (tm)"],
    ["Wait. what", "Wait... what"],
    ["2x4", "2*4"],
    ["R and D", "R & D"],
    ["wordpress", "Wordpress"], // the case of a word is kept, apart from the one WordPress spelling
    // a long title differing only at its end
    [
      "The long title of a post about the weather in the north of the country, part 1",
      "The long title of a post about the weather in the north of the country, part 2",
    ],
  ])("%j is not found for %j", (shown, title) => {
    expect(found(shown, title)).toBe(false);
  });
});
