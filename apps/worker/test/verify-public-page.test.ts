// What one reading of a public page says about a text a stranger expects there. The page's bytes
// come in as `readPublicPage` hands them on; nothing here reads the network.
import type { PublicPageRead } from "@levyrail/bounded-http";
import { describe, expect, it } from "vitest";
import { publicPageVerdict } from "../src/verify/public-page.js";

const TEXT = "The library is open until 20:00 on Friday";
const FILL = `<p>${"A page has other words too. ".repeat(12)}</p>`;
type Page = Extract<PublicPageRead, { kind: "page" }>;
const page = (html: string, more: Partial<Page> = {}): Page => ({
  kind: "page",
  host: "example.com",
  addressClass: "public",
  status: 200,
  redirects: 0,
  finalUrl: "https://example.com/hours",
  type: "text/html",
  characterSet: "utf-8",
  text: `<!doctype html><title>Hours</title><body>${FILL}${html}</body>`,
  bytes: 1,
  sha256: "0".repeat(64),
  wholeBody: true,
  ...more,
});
const ADDRESS = "https://example.com/hours";
const says = (read: PublicPageRead, expected = TEXT, address = ADDRESS) => {
  const { verdict, code } = publicPageVerdict(read, { address, expected });
  return code === null ? verdict : `${verdict} ${code}`;
};

describe("publicPageVerdict: found", () => {
  it.each([
    ["in one piece", `<p>${TEXT}.</p>`],
    ["over line breaks and spaces", "<p>The library is\n   open&nbsp;until\t20:00 on Friday</p>"],
    [
      "through inline tags",
      "<p>The <b>library</b> is <a href='/'>open</a> until 20:<i>00</i> on Friday</p>",
    ],
    ["over blocks", "<div>The library is open</div><div>until 20:00 on Friday</div>"],
    ["over a line break tag", "<p>The library is open<br>until 20:00 on Friday</p>"],
    ["with soft hyphens", "<p>The li&shy;brary is open until 20:00 on Fri&#8203;day</p>"],
    ["in a drawing", `<svg><text>${TEXT}</text></svg>`],
    ["as entities", "<p>The library is open until 20&colon;00 on Friday</p>"],
  ])("%s", (_n, html) => {
    expect(says(page(html))).toBe("VERIFIED");
  });

  it.each([
    ["direction marks", "<p>The library is open until 20:00\u200e on \u2068Friday\u2069</p>", TEXT],
    [
      "a picture form of a sign",
      "<p>☎\ufe0f The library: 555 0100 200</p>",
      "☎ The library: 555 0100 200",
    ],
    [
      "a joiner inside a word",
      "<p>می\u200cخواهم به کتابخانه بروم امروز</p>",
      "میخواهم به کتابخانه بروم امروز",
    ],
    [
      "the reading beside a sign",
      `<p><ruby>図<rp>(</rp><rt>と</rt><rp>)</rp>書<rt>しょ</rt></ruby>館は金曜日の二十時まで開いています本日</p>`,
      "図書館は金曜日の二十時まで開いています本日",
    ],
  ])("%s make no MISMATCH", (_n, html, expected) => {
    expect(says(page(html), expected)).toMatch(/^VERIFIED|differs_in_form$/);
  });

  it("in the title, in plain text, and in either Unicode form", () => {
    expect(says(page("", { text: `<title>${TEXT}</title>${FILL}` }))).toBe("VERIFIED");
    expect(says(page("", { type: "text/plain", text: `x\n${TEXT}\n` }))).toBe("VERIFIED");
    const accents = "Biblioteka jest otwarta do późna w piątek";
    expect(says(page(`<p>${accents.normalize("NFD")}</p>`), accents)).toBe("VERIFIED");
  });

  it("never for an empty text, which stands on every page", () => {
    for (const nothing of ["", " ", "\u200b"]) expect(says(page(""), nothing)).not.toBe("VERIFIED");
  });

  it("never for half a character, which cannot be stored", () => {
    const text = "The library is open today \ud83d";
    expect(says(page("<p>The library is open today \ud83d\ude00</p>"), text)).not.toBe("VERIFIED");
  });

  it("in a page whose end is not known: what came, came", () => {
    expect(says(page(`<p>${TEXT}</p>`, { wholeBody: false }))).toBe("VERIFIED");
  });
});

describe("publicPageVerdict: not found", () => {
  it.each([
    ["not there", ""],
    ["another hour", "<p>The library is open until 21:00 on Friday</p>"],
  ])("%s: MISMATCH", (_n, html) => {
    expect(says(page(html))).toBe("MISMATCH");
  });

  // A browser may show it after all (a script's data), so the site is not said to lack it.
  it.each([
    ["only in a comment", `<!-- ${TEXT} -->`],
    ["only in a script", `<script>var a = "${TEXT}"</script>`],
    ["only in a style", `<style>/* ${TEXT} */</style>`],
    ["only in a template", `<template><p>${TEXT}</p></template>`],
    ["only in noscript", `<noscript><p>${TEXT}</p></noscript>`],
    ["only in an attribute", `<p title="${TEXT}">x</p>`],
    ["only in a frame's fallback", `<iframe>${TEXT}</iframe>`],
    ["only in an object's fallback", `<object>${TEXT}</object>`],
    ["only in old fallbacks", `<noembed>${TEXT}</noembed>`],
    ["only in a hidden element", `<div hidden><p>${TEXT}</p></div>`],
    ["only where a style says so", `<p style="color:red; Display : none">${TEXT}</p>`],
    ["only where a style hides it", `<p style="visibility:hidden">${TEXT}</p>`],
    ["only in a closed dialog", `<dialog>${TEXT}</dialog>`],
    ["only in a canvas", `<canvas>${TEXT}</canvas>`],
    ["only in a video's fallback", `<video>${TEXT}</video>`],
    ["only in a list of suggestions", `<datalist><option>${TEXT}</option></datalist>`],
    ["only in a drawing's description", `<svg><desc>${TEXT}</desc><title>${TEXT}</title></svg>`],
    [
      "only in a formula's note",
      `<math><semantics><mi>x</mi><annotation>${TEXT}</annotation></semantics></math>`,
    ],
    ["only in a script's data", `<script type="application/json">{"p":"${TEXT}"}</script>`],
  ])("%s: no MISMATCH, and no VERIFIED", (_n, html) => {
    expect(says(page(html))).toBe("UNVERIFIABLE not_in_page_text");
  });

  it("reads what a script or an attribute holds past its escapes", () => {
    const text = `Tom & Jerry's "café" opens at nine`;
    const once = JSON.stringify({ p: text }).replace("é", "\\u00e9");
    for (const html of [
      `<script type="application/json">${once}</script>`,
      `<script>push([1,${JSON.stringify(once)}])</script>`,
      `<img alt="Tom &amp; Jerry's &quot;caf&eacute;&quot; opens at nine">`,
    ])
      expect(says(page(html), text), html).toBe("UNVERIFIABLE not_in_page_text");
  });

  it("a text cut out of a longer word or number is not VERIFIED", () => {
    for (const [html, expected] of [
      ["<p>From today the shop is opening late</p>", "From today the shop is open"],
      ["<p>A ticket to the museum costs 1000 EUR</p>", "A ticket to the museum costs 100"],
      ["<p>A ticket to the museum costs 100,000</p>", "A ticket to the museum costs 100"],
      ["<p>A ticket to the museum costs 100.50</p>", "A ticket to the museum costs 100"],
      ["<p>1,250 people came to the museum today</p>", "250 people came to the museum today"],
      ["<p>Unavailable in all of our shops today</p>", "available in all of our shops today"],
    ] as const)
      expect(says(page(html), expected), expected).toBe("UNVERIFIABLE differs_in_form");
    // Numbers in groups, in a range, and with other signs between their digits.
    for (const shown of ["100 000 zł", "100&nbsp;000", "100'000", "100’000", "100-200", "100–200", "100٬000", "100/2", "100:30"])
      expect(says(page(`<p>A ticket to the museum costs ${shown}</p>`), "A ticket to the museum costs 100"), shown).toBe("UNVERIFIABLE differs_in_form"); // prettier-ignore
    for (const before of ["1 ", "1.", "2-", "1'"])
      expect(says(page(`<p>${before}250,00 zł for one visit today</p>`), "250,00 zł for one visit today"), before).toBe("UNVERIFIABLE differs_in_form"); // prettier-ignore
    for (const after of ["- and more", " EUR", "[2] for all", "*", " — for all"])
      expect(says(page(`<p>A ticket to the museum costs 100${after}</p>`), "A ticket to the museum costs 100"), after).toBe("VERIFIED"); // prettier-ignore
    // Two numbers with a space between them may be one.
    expect(says(page("<p>In 2026 250 people came to the museum</p>"), "250 people came to the museum")).toBe("UNVERIFIABLE differs_in_form"); // prettier-ignore
    // A mark belongs to its letter: the first letter alone is another one.
    expect(says(page("<p>We all went to the cafe\u0332 today</p>"), "We all went to the cafe")).toBe("UNVERIFIABLE differs_in_form"); // prettier-ignore
    // A later place where it stands on its own counts, and so does the end of a sentence.
    expect(says(page("<p>The museum ticket costs 1000. The museum ticket costs 100.</p>"), "The museum ticket costs 100")).toBe("VERIFIED"); // prettier-ignore
    // Also when that place begins inside the first one.
    expect(says(page("<p>reopen today and open today and open today</p>"), "open today and open today")).toBe("VERIFIED"); // prettier-ignore
    // Writing without spaces has no such edge.
    const zh = "图书馆星期五开放到晚上八点整请大家准时入场";
    expect(says(page(`<p>通知${zh}谢谢</p>`), zh)).toBe("VERIFIED");
    const th = "ห้องสมุดเปิดถึงสองทุ่มในวันศุกร์";
    expect(says(page(`<p>วันนี้${th}นี้</p>`), th)).toBe("VERIFIED");
  });

  it.each([
    ["Visitors with a ticket for the day can|'t enter"],
    ["Visitors with a ticket for the day can|’t enter"],
    ["We have non-|smoking rooms on every floor today"],
    ["We have non\u2011|smoking rooms on every floor today"],
    ["Every meal served here is sugar|-free"],
    ["Every meal served here is sugar|(-free)"],
    ["Tonight -|5 degrees in the whole of Warsaw"],
    ["Tonight \u2212|5 degrees in the whole of Warsaw"],
    ["Tonight (±|5 degrees in the whole of Warsaw)"],
    ["Only $|5 for each visitor in the whole of Warsaw"],
    ["図書館は金曜日の夜まで開いていますか|\u309a"],
    ["The ticket price is 100| € per person"],
    ["It costs € |100 per person and day in the summer"],
    ["Now − |5 degrees in the whole of Warsaw"],
    ["Now .|5 percent growth in the whole country"],
    ["We won 1 − |2 goals in the match of this week"],
    ["The whole trip through the city costs 100| + 5"],
    ["The garden behind the museum is 100| × 200"],
    ["This cake for the whole family needs 1| / 2"],
    ["The match of our town's team ended 3| : 2"],
    ["The door of the old library is 5|′ 10″"],
    ["The new hall of the library cost 100|…000"],
    ["The new hall of the library cost 100|[0000] euros"],
    ["この建物の新しい価格は今日から100|万円"],
    ["この建物の新しい価格は今日から三|百円"],
    ["ราคาของห้องสมุดลดลงแล้วก|ี่บาท"],
    ["三|百円の切符は今日の夜まで図書館で買えます"],
    ["ก|ี่บาทลดลงแล้ววันนี้ในห้องสมุด"],
    ["Balance -|$5 at the bank on the first day of this month"],
    ["Balance \u2212|€5 at the bank on the first day of this month"],
    ["The change -|.5 percent in this whole year of our work"],
    ["Tickets for the large museum cost $5| – $10"],
    ["Tickets for the large museum cost 5€| – 10€"],
    ["Tickets for the large museum cost 5 €|-10 €"],
    ["From $5 – |$10 for every visitor of the large museum"],
    ["From 5€ – |10€ for every visitor of the large museum"],
    ["Tonight ≤|5 degrees in the whole of Warsaw"],
    ["All of our prices are lower by 10|% today"],
    ["All of our prices are lower by 10| % today"],
    ["All of our prices are lower by 10|‰ today"],
    ["All of our prices are lower by 10|€ today"],
    ["All of our prices are lower by 10|+ today"],
    ["It was colder in all of Warsaw by 10|° today"],
    ["The painting in this room is worth 100|_000 EUR"],
    ["The walk through the museum takes 1| 1/2 hours"],
    ["The walk through the museum takes 1| ½ hours"],
    ["The walk through the museum takes 1| – 2 hours"],
    ["It takes 1 – |2 hours for every visitor to the museum"],
    ["You reach the museum's desk at 22 123 45| 67"],
    ["You reach the museum's desk at 22| 123 45 67"],
    ["The one true address is bank.com|.evil.net"],
    ["The one true address is bank.|com and no other"],
    ["The museum's door is open to all friend|(s)"],
    ["We all went to the cafe|\u200e\u0332 today"],
    [`The library is open until late today|${"!".repeat(30)}${"!)".repeat(20)}`],
  ])("a word or number that goes on is not VERIFIED: %s", (shown) => {
    const [a = "", b = ""] = shown.split("|");
    const expected = (
      /^(?:[\p{L}\p{N}\p{Sc}.]|\u0e35)/u.test(b) && b.length > a.length ? b : a
    ).trim();
    expect(says(page(`<p>${shown.replace("|", "")}</p>`), expected)).toBe("UNVERIFIABLE differs_in_form"); // prettier-ignore
  });

  it.each([
    ["“|The library is open until late today|”, they say"],
    ["(|The library is open until late today|)."],
    ["|The library is open until late today|.[12] It is a large one"],
    ["|The library is open until late today|[3]"],
    ["Yes—|the library is open until late today|—and tomorrow"],
    ["Well…|the library is open until late today|…"],
    ["- |5 degrees in the whole of Warsaw today|!"],
    ["Now: |$5 for every visitor of the large museum|, and children free"],
    ["(|Tickets for the large museum cost 5€|)"],
    ["通知|The library is open until late today|谢谢"],
    ["open|图书馆星期五开放到晚上八点整请大家准时入场|(open)"],
  ])("and signs around it that change nothing leave it as it is: %s", (shown) => {
    const expected = shown.split("|")[1] ?? "";
    expect(says(page(`<p>${shown.replaceAll("|", "")}</p>`), expected)).toBe("VERIFIED");
  });

  it.each([
    ["a closed popover", `<div popover>${TEXT}</div>`],
    ["a list to choose from", `<select><option>Hours<option>${TEXT}</select>`],
    ["what stands in for a bar", `<progress>${TEXT}</progress>`],
    ["what stands in for a gauge", `<meter>${TEXT}</meter>`],
    ["what stands in for an applet", `<applet>${TEXT}</applet>`],
    ["a drawing's parts", `<svg><defs><text>${TEXT}</text></defs></svg>`],
    ["a drawing's symbol", `<svg><symbol><text>${TEXT}</text></symbol></svg>`],
    ["a drawing's cut", `<svg><clipPath><text>${TEXT}</text></clipPath></svg>`],
    ["a drawing's hidden text", `<svg><text display="none">${TEXT}</text></svg>`],
    ["a drawing's unseen text", `<svg><text visibility=" Hidden ">${TEXT}</text></svg>`],
    ["a drawing's mask", `<svg><mask><text>${TEXT}</text></mask></svg>`],
    ["a table row put away", `<p style="visibility:collapse">${TEXT}</p>`],
    ["a formula's empty place", `<math><mphantom><mtext>${TEXT}</mtext></mphantom></math>`],
    ["a style with a comment", `<p style="display:/**/none">${TEXT}</p>`],
    ["a style with an escape", `<p style="displa\\79 :none">${TEXT}</p>`],
    ["a style with an escaped letter", `<p style="display:n\\one">${TEXT}</p>`],
    ["a style past every character", `<p style="x:\\ffffff;display:none">${TEXT}</p>`],
  ])("text in %s is not shown", (_n, html) => {
    expect(says(page(html))).toBe("UNVERIFIABLE not_in_page_text");
  });

  it("an attribute of a drawing hides nothing outside one", () => {
    expect(says(page(`<p visibility="hidden">${TEXT}</p>`))).toBe("VERIFIED");
  });

  const OFFER = "We do offer refunds for any order";
  it.each([
    ["a list to choose from", "<select><option>not</option></select>"],
    ["an element browsers no longer know", "<applet>not</applet>"],
    ["a drawing's part used again", "<svg><defs><text id=t>not</text></defs><use href=#t /></svg>"],
    ["a picture", "<img src=not.png>"],
    ["a field", "<input value=not>"],
    ["a frame", "<iframe srcdoc=not></iframe>"],
    ["what a closed box holds", "<span popover>not</span>"],
    [
      "a shown part of an unseen one",
      "<span style='visibility:hidden'><b style='visibility:visible'>not</b></span>",
    ],
    ["crossed-out words", "<s>not</s>"],
  ])("words around %s are not one text", (_n, html) => {
    expect(says(page(`<p>We do ${html} offer refunds for any order</p>`), OFFER)).toBe("UNVERIFIABLE differs_in_form"); // prettier-ignore
  });

  it("and what stands beside them, or a picture for show, changes nothing", () => {
    expect(says(page(`<p><img src=a.png>${OFFER}<select><option>a</select></p>`), OFFER)).toBe("VERIFIED"); // prettier-ignore
    expect(says(page(`<p>We do <img alt="" src=a.png>offer refunds for any order</p>`), OFFER)).toBe("VERIFIED"); // prettier-ignore
    // nobody asks for the sign that stands for them
    expect(says(page("<p>We do <img src=a.png> offer refunds</p>"), "We do \ufffc offer refunds")).toBe("UNVERIFIABLE differs_in_form"); // prettier-ignore
    expect(says(page("", { text: "<p>word</p><img>".repeat(30) }))).toBe("UNVERIFIABLE page_needs_script"); // prettier-ignore
  });

  it("crossed-out words are not what the page says", () => {
    const price = "The price of a ticket is now $100";
    expect(says(page("<p>The price of a ticket is now <s>$100</s> $80</p>"), price)).toMatch(/^UNVERIFIABLE/); // prettier-ignore
    expect(says(page(`<p><del>${price}</del></p>`), price)).toBe("UNVERIFIABLE not_in_page_text");
    expect(says(page(`<p style="text-decoration: line-through">${price}</p>`), price)).toBe("UNVERIFIABLE not_in_page_text"); // prettier-ignore
  });

  it("a style hides by its own properties only, and the last one counts", () => {
    for (const style of [
      "backface-visibility:hidden",
      "--x:display:none",
      "display:none;display:inline",
      "content-visibility:auto",
    ])
      expect(says(page(`<p style="${style}">${TEXT}</p>`)), style).toBe("VERIFIED");
    for (const style of ["DISPLAY : None !important", "color:red;display:none", "display:none!important;display:block", "content-visibility:hidden"])
      expect(says(page(`<p style="${style}">${TEXT}</p>`)), style).toBe("UNVERIFIABLE not_in_page_text"); // prettier-ignore
  });

  it("an element no standard names breaks no word, as in a browser", () => {
    for (const [html, asked] of [
      ["The ticket price is 100<price-cents>.50</price-cents> euros", "The ticket price is 100"],
      ["The ticket price is 100<output>.50</output> euros", "The ticket price is 100"],
      ["The ticket price is 100<s>.50</s> euros", "The ticket price is 100"],
      ["The ticket price is 100<select><option>000</select> euros", "The ticket price is 100"],
      ["The ticket price is 100<img src=000.png> euros", "The ticket price is 100"],
      ["The ticket price is 100<img src=dot.png>000 euros for each", "000 euros for each"],
      ["The ticket price is 100<svg></svg>000 euros", "The ticket price is 100"],
      ["The ticket price is 100\u2029000 euros", "The ticket price is 100"],
      ["The ticket price is 100&#xfdd1;000 euros", "The ticket price is 100"],
      [
        "The ticket price is 100<button style='display:inline'>.50</button> euros",
        "The ticket price is 100",
      ],
      ["Our library shop is open<s>ing soon</s>", "Our library shop is open"],
      [
        "Visitors with a ticket for the day can<x-a>'t</x-a> enter",
        "Visitors with a ticket for the day can",
      ],
      [
        "Balance today -<x-a>5</x-a> degrees in the whole of Warsaw",
        "5 degrees in the whole of Warsaw",
      ],
      ["The full price today is 1,<x-a>000</x-a>", "The full price today is 1"],
      ["The full price today is 1<x-a>,000</x-a>", "The full price today is 1"],
      ["The one true address is bank.com<x-a>.evil.net</x-a>", "The one true address is bank.com"],
      ["The one true address is bank.com.<x-a>evil.net</x-a>", "The one true address is bank.com"],
      [
        "We all sing the song of non-<x-a>Smoking rooms on every floor</x-a>",
        "Smoking rooms on every floor",
      ],
      ["Our library shop is re<x-more>open again today</x-more>", "open again today"],
      ["Our library shop is open<x-more>ing soon</x-more>", "Our library shop is open"],
    ] as const)
      expect(says(page(`<p>${html}</p>`), asked), html).toBe("UNVERIFIABLE differs_in_form");
  });

  it("pages of components, without a space between their tags, are read by their parts", () => {
    const cards = "<my-card><my-title>We launched on 28 December</my-title><my-text>The town was glad of it.</my-text></my-card>"; // prettier-ignore
    const ends = "<my-card><my-text>The town was glad of it.</my-text><my-title>Next came the day of the fair</my-title><my-text>'Come early' they said</my-text></my-card>"; // prettier-ignore
    for (const asked of [
      "The town was glad of it.",
      "The town was glad of it",
      "Next came the day of the fair",
      "'Come early' they said",
    ])
      expect(says(page(ends), asked), asked).toBe("VERIFIED");
    for (const asked of [
      "We launched on 28 December",
      "The town was glad of it.",
      "28 December The town was glad",
    ])
      expect(says(page(cards), asked), asked).toBe("VERIFIED");
    expect(says(page("<p>Hours<svg></svg>Open until late today</p>"), "Open until late today")).toBe("VERIFIED"); // prettier-ignore
    expect(says(page("<span style='display:block'>Open until late today</span><b>Hours</b>"), "Open until late today")).toBe("VERIFIED"); // prettier-ignore
  });

  it("the reader's own signs mean nothing in a page or in what is asked", () => {
    const text = `The ticket price is 100\ufdd1000 euros. ${"More words. ".repeat(20)}`;
    expect(says(page("", { type: "text/plain", text }), "The ticket price is 100")).toBe("UNVERIFIABLE differs_in_form"); // prettier-ignore
    expect(says(page("<p>The ticket price</p><p>is 100 euros</p>"), "The ticket price\ufdd1is 100 euros")).toBe("UNVERIFIABLE differs_in_form"); // prettier-ignore
    expect(says(page("<p>Entry:<img src=coin.png>5 euros for each visitor</p>"), "5 euros for each visitor")).toBe("VERIFIED"); // prettier-ignore
  });

  it("a date before another number of its line is whole", () => {
    for (const after of [" · 5 min read", " | 12 comments", ": 15 000 people came"])
      expect(says(page(`<p>Published on 28 December 2026${after}</p>`), "Published on 28 December 2026"), after).toBe("VERIFIED"); // prettier-ignore
  });

  it("a name in a style that looks like a rule is none", () => {
    expect(says(page(`<p style="font-family:'a;display:none;b'">${TEXT}</p>`))).toBe("VERIFIED");
  });

  it("numbers in two blocks are two numbers", () => {
    for (const [html, asked] of [
      ["<h2>Published on 28 December 2026</h2><p>5 min read</p>", "Published on 28 December 2026"],
      ["<ul><li>Adults pay only 12</li><li>8 for all children</li></ul>", "Adults pay only 12"],
      ["<ul><li>Adults pay only 12</li><li>8 for all children</li></ul>", "8 for all children"],
      [
        "<p>This house was built in the year 1999<br>24 hours open</p>",
        "This house was built in the year 1999",
      ],
      ["<table><tr><td>Tickets for adults 12<td>80</table>", "Tickets for adults 12"],
    ] as const)
      expect(says(page(html), asked), html).toBe("VERIFIED");
    // over the edge of a block the text itself still matches
    expect(says(page("<div>Adults pay only 12</div><div>8 for children</div>"), "Adults pay only 12 8 for children")).toBe("VERIFIED"); // prettier-ignore
  });

  it("what a reader opens with a click counts as shown", () => {
    expect(says(page(`<details><summary>Hours</summary><p>${TEXT}</p></details>`))).toBe(
      "VERIFIED",
    );
  });

  it("counts the characters of a page that a script may fill: 199 and 200", () => {
    const of = (n: number) => page("", { text: `<p>${"x".repeat(n)}</p>` });
    expect(says(of(199))).toBe("UNVERIFIABLE page_needs_script");
    expect(says(of(200))).toBe("MISMATCH");
  });

  it("plain text is not read as HTML", () => {
    const text = "Write <b>bold</b> to make a word bold";
    expect(says(page("", { type: "text/plain", text }), text)).toBe("VERIFIED");
  });

  it("is no MISMATCH when only the form differs", () => {
    for (const html of [
      `<p>${TEXT.toUpperCase()}</p>`,
      "<p>The library is open until 20 : 00 on Friday</p>",
      "<p>Thelibrary is open until 20:00 on Friday</p>",
    ])
      expect(says(page(html)), html).toBe("UNVERIFIABLE differs_in_form");
    expect(says(page("<p>We don’t close on “Friday” – ever</p>"), `We don't close on "Friday" - ever`)).toBe("UNVERIFIABLE differs_in_form"); // prettier-ignore
  });

  it("nor when the letters are other forms of the same ones", () => {
    const html = "<p>The of\ufb01ce is open until \uff12\uff10:00 on Friday</p>";
    expect(says(page(html), "The office is open until 20:00 on Friday")).toBe("UNVERIFIABLE differs_in_form"); // prettier-ignore
  });

  it("a word is one word through every tag that breaks no line, and two through the others", () => {
    const tags = "a abbr b bdi bdo big cite code data dfn em font i ins kbd label mark q samp small span strong sub sup time tt u var"; // prettier-ignore
    for (const tag of tags.split(" "))
      expect(says(page(`<p>The lib<${tag}>rary</${tag}> is open until 20:00 on Friday</p>`)), tag).toBe("VERIFIED"); // prettier-ignore
    expect(says(page("<p>The lib<wbr>rary is open until 20:00 on Friday</p>"))).toBe("VERIFIED");
    for (const tag of ["div", "li", "section", "h2"])
      expect(says(page(`<div>The lib<${tag}>rary</${tag}> is open until 20:00 on Friday</div>`)), tag).not.toBe("VERIFIED"); // prettier-ignore
  });

  it("nor when a style sheet writes capitals, or the marks are left out", () => {
    for (const [html, expected] of [
      ["<h2>Große Führung durch das Schlossmuseum</h2>", "GROSSE FÜHRUNG DURCH DAS SCHLOSSMUSEUM"],
      ["<h2>Ώρες λειτουργίας της βιβλιοθήκης</h2>", "ΩΡΕΣ ΛΕΙΤΟΥΡΓΙΑΣ ΤΗΣ ΒΙΒΛΙΟΘΗΚΗΣ"],
      ["<h2>İstanbul ışıkları sergisi açıldı</h2>", "İSTANBUL IŞIKLARI SERGİSİ AÇILDI"],
      ["<p>المَكْتَبَة مَفْتُوحَة حَتَّى الثّامِنَة</p>", "المكتبة مفتوحة حتى الثامنة"],
      ["<p>المكتـــبة مفتوحة حتى الثامنة</p>", "المكتبة مفتوحة حتى الثامنة"],
    ] as const)
      expect(says(page(html), expected), expected).toBe("UNVERIFIABLE differs_in_form");
  });

  it("nor when a link stands inside a hidden text, or a reading is copied with its sign", () => {
    const html = `<div hidden id="S:0"><p>The library is <a href="/x" class="y">open</a> until 20:00 on Friday</p></div>`;
    expect(says(page(html))).toBe("UNVERIFIABLE not_in_page_text");
    const ruby =
      "<p>金曜日の<ruby>図書館<rp>(</rp><rt>としょかん</rt><rp>)</rp></ruby>は二十時まで開いています</p>";
    expect(says(page(ruby), "金曜日の図書館としょかんは二十時まで開いています")).toBe("UNVERIFIABLE not_in_page_text"); // prettier-ignore
    expect(says(page(ruby), "金曜日の図書館は二十時まで開いています")).toBe("VERIFIED");
  });

  it("is no MISMATCH when the end of the page is not known", () => {
    expect(says(page("", { wholeBody: false }))).toBe("UNVERIFIABLE body_end_unknown");
  });

  it("is no MISMATCH when the page has almost no text: a script may build it", () => {
    const shell = '<title>App</title><div id="root"></div><script src="/a.js"></script>';
    expect(says(page("", { text: shell }))).toBe("UNVERIFIABLE page_needs_script");
    expect(says(page("", { text: `${shell}<p>${TEXT}</p>` }))).toBe("VERIFIED");
    // Plain text runs no script: a short file is all there is.
    expect(says(page("", { type: "text/plain", text: "closed" }))).toBe("MISMATCH");
  });
});

describe("publicPageVerdict: a page that repeats its address proves nothing", () => {
  const encoded = (text: string, times: number) => {
    let out = encodeURIComponent(text);
    for (let i = 1; i < times; i++) out = out.replaceAll("%", "%25");
    return out;
  };
  const repeated = page(`<p>${TEXT}</p>`);
  it.each([
    "https://example.com/search/The%20library%20is%20open%20until%2020%3A00%20on%20Friday",
    "https://example.com/search/the%2520library%2520is%2520open%2520until%252020%253A00%2520on%2520friday",
    "https://example.com/search/The+library+is+open+until+20:00+on+Friday/x",
    "https://example.com/The/library/is/open/until/20:00/on/Friday",
    "https://example.com/The_library_is_open_until_20:00_on_Friday",
    // One escape that is no UTF-8 does not hide the rest.
    "https://example.com/search/The%20library%20is%20open%20until%2020%3A00%20on%20Friday%FF",
    `https://example.com/${encoded(TEXT, 4)}`,
    `https://example.com/${encoded(TEXT, 9)}`,
    `https://example.com/${encoded(TEXT, 60)}`, // more than this reader follows
    "https://example.com/The%u0020library%u0020is%u0020open%u0020until%u002020:00%u0020on%u0020Friday",
    "https://example.com/The%20lib%00rary%20is%20op%00en%20until%2020%3A0%000%20on%20Fri%00day",
    `https://example.com/${Array.from(TEXT, (c) => encodeURIComponent(c)).join("%00")}`,
    "https://example.com/The%20library%20~is%20open%20u~ntil%2020:00~on%20Friday",
    // In pieces, with the site's own signs between them.
    "https://example.com/The%20library%20is/open%20until/20:00%20on%20Friday",
  ])("%s", (address) => {
    expect(says(repeated, TEXT, address)).toBe("UNVERIFIABLE text_in_address");
  });
  it("nor when the site puts words of its own around it", () => {
    for (const [html, expected] of [
      ["<p>No results for The library is closed for good</p>", "for The library is closed for good"],
      ["<p>No results for: The library is closed for good. Try again.</p>", "results for: The library is closed for good. Try"],
      ["<p>A.Σ hello, the library is closed for good</p>", "Σ hello, the library is closed for good"],
      ["<p>The library is closed for good``</p>", "The library is closed for good`"],
    ] as const)
      expect(says(page(html), expected, "https://example.com/search/A.%CE%A3%20hello,%20The%20library%20is%20closed%20for%20good%60%60"), expected).toBe("UNVERIFIABLE text_in_address"); // prettier-ignore
  });
  it("a page about what its address names is not that", () => {
    const text = "The Statue of Liberty is a colossal sculpture on an island in New York Harbor";
    expect(says(page(`<p>${text}</p>`), text, "https://example.com/wiki/Statue_of_Liberty")).toBe("VERIFIED"); // prettier-ignore
  });
  it("nor when a redirect led to such an address", () => {
    const finalUrl = "https://example.com/The%20library%20is%20open%20until%2020:00%20on%20Friday";
    expect(says({ ...repeated, finalUrl })).toBe("UNVERIFIABLE text_in_address");
  });
  it("also in the older character set of many sites", () => {
    const text = "Café is closed all day today";
    expect(says(page(`<p>${text}</p>`), text, "https://example.com/search/Caf%E9%20is%20closed%20all%20day%20today")).toBe("UNVERIFIABLE text_in_address"); // prettier-ignore
  });
  it.each([
    ["windows-1250", "Główna próbna sala zamknięta", "G%B3%F3wna%20pr%F3bna%20sala%20zamkni%EAta"],
    ["windows-1251", "Музей закрыт", "%CC%F3%E7%E5%E9%20%E7%E0%EA%F0%FB%F2"],
  ])("also in the page's own character set, %s", (characterSet, text, path) => {
    expect(says(page(`<p>${text}</p>`, { characterSet }), text, `https://example.com/${path}`)).toBe("UNVERIFIABLE text_in_address"); // prettier-ignore
  });
  it("a path that cannot be decoded and holds something else is no obstacle", () => {
    expect(says(repeated, TEXT, "https://example.com/%E0%A4%A")).toBe("VERIFIED");
  });
  it("an article's own short name in its address is not that", () => {
    expect(says(repeated, TEXT, "https://example.com/the-library-is-open-until-2000-on-friday")).toBe("VERIFIED"); // prettier-ignore
  });
});

describe("publicPageVerdict: no page", () => {
  it("not there is NOT_FOUND; not read is UNVERIFIABLE with the reader's code", () => {
    const rest = { host: "example.com", redirects: 0, addressClass: "public" } as const;
    expect(says({ kind: "not_found", status: 404, ...rest })).toBe("NOT_FOUND");
    for (const code of ["timeout", "compressed", "blocked_address", "http_status"] as const)
      expect(says({ kind: "unread", code, status: null, ...rest })).toBe(`UNVERIFIABLE ${code}`);
  });

  it("a page too deep or too large to parse is UNVERIFIABLE, and quickly so", () => {
    expect(says(page("<div>".repeat(5_000)))).toBe("UNVERIFIABLE page_unreadable");
    expect(says(page("<br>".repeat(150_000)))).toBe("UNVERIFIABLE page_unreadable");
  });

  // Putting many marks of one letter in order takes the square of their number.
  it.each([
    ["marks in the wrong order", "\u0300\u0316"],
    ["half-width marks", "\uff9e\u0301"],
    ["soft hyphens between runs", `${"\u0300\u0316".repeat(30)}\u00ad`],
    ["zero-width spaces between runs", `${"\u0300\u0316".repeat(30)}\u200b`],
  ])("a page made of %s is UNVERIFIABLE at once", (_n, unit) => {
    const marks = unit.repeat(Math.ceil(200_000 / unit.length));
    const start = Date.now();
    for (const html of [`<p>a${marks}</p>`, `<!-- a${marks} -->`, `<p title="a${marks}">x</p>`])
      expect(says(page(html))).toBe("UNVERIFIABLE page_unreadable");
    expect(says(page("", { type: "text/plain", text: `a${marks}` }))).toMatch(/^UNVERIFIABLE/);
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  it("so is one whose characters between the runs are written as entities", () => {
    const start = Date.now();
    const html = `<p>a${`${"\u0300\u0316".repeat(30)}&#8203;`.repeat(3_000)}</p>`;
    expect(says(page(html))).toBe("UNVERIFIABLE page_unreadable");
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  it("one whose letters grow under normalisation is read, or refused, within a small memory", () => {
    const start = Date.now();
    expect(says(page(`<!--${"\ufdfa".repeat(699_000)}-->`))).toBe("UNVERIFIABLE page_unreadable");
    expect(Date.now() - start).toBeLessThan(2_000);
    // One of them in ordinary writing is nothing.
    expect(says(page(`<p>${TEXT} \ufdfa</p>`))).toBe("VERIFIED");
    expect(says(page(`<p>${"도서관".repeat(200_000)}</p>`))).toBe("MISMATCH");
  });

  it("an asked text or an address made that way is no VERIFIED, and as quick", () => {
    const marks = `a${"\u0300\u0316".repeat(100_000)}`;
    const start = Date.now();
    expect(says(page(`<p>${TEXT}</p>`), marks)).toMatch(/^UNVERIFIABLE/);
    const finalUrl = `https://example.com/${encodeURIComponent(marks.slice(0, 60_000))}`;
    expect(says(page("", { finalUrl }))).toMatch(/^UNVERIFIABLE/);
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  it("real writing with many marks is read", () => {
    for (const text of [
      "Thư viện mở cửa đến tám giờ tối thứ Sáu",
      "הַסִּפְרִיָּה פְּתוּחָה עַד שְׁמוֹנֶה בָּעֶרֶב",
      "ห้องสมุดเปิดถึงสองทุ่มในวันศุกร์นี้",
    ])
      for (const form of ["NFC", "NFD"] as const)
        expect(says(page(`<p>${text.normalize(form)}</p>`), text)).toBe("VERIFIED");
  });

  it("a page made to slow the search down is read in time", () => {
    const start = process.cpuUsage();
    expect(says(page(`<p>${"a".repeat(2_000_000)}</p>`), `${"a".repeat(999)}b`)).toBe("MISMATCH");
    const { user, system } = process.cpuUsage(start);
    expect((user + system) / 1_000).toBeLessThan(5_000);
  });
});
