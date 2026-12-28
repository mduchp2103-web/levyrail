import { describe, expect, it } from "vitest";
import { htmlToText } from "../src/fetch/normalize.js";

// What the selector engine and the entity decoder of the HTML parser must keep doing across a
// parser upgrade: boilerplate removed by tag, role and aria attribute; main content chosen by
// tag, role, id and class; entities decoded; the whole body used when the main block is a sliver.
describe("htmlToText", () => {
  it("drops boilerplate by tag, role and aria-hidden and keeps the article text", () => {
    const html = `<html><head><style>p{color:red}</style><script>var a=1</script></head><body>
      <nav>Menu one</nav><header>Site header</header>
      <div role="navigation">Role nav</div><div role="banner">Role banner</div>
      <div role="contentinfo">Role footer</div><div aria-hidden="true">Hidden text</div>
      <article><h1>Rate &amp; limits</h1><p>Caf&eacute; &lt;open&gt; 9&nbsp;to 5.</p><p>Second line.</p></article>
      <aside>Side box</aside><form>Search form</form><footer>Site footer</footer>
      <noscript>No script</noscript><svg><text>Icon</text></svg></body></html>`;
    expect(htmlToText(html)).toBe("Rate & limits\nCafé <open> 9 to 5.\nSecond line.");
  });

  it("picks the main candidate with the most text, by tag, role, id and class", () => {
    const html = `<body><div class="content"><p>short</p></div>
      <div id="main-content"><p>The longest main block of the page, with enough words.</p></div>
      <main><p>mid sized block of text</p></main><p>outside</p></body>`;
    expect(htmlToText(html)).toBe("The longest main block of the page, with enough words.");
  });

  it("uses the whole cleaned body when the main block is only a sliver of the page", () => {
    const html = `<body><main>Home</main><div>${"Long body paragraph. ".repeat(20)}</div></body>`;
    expect(htmlToText(html)).toContain("Home");
    expect(htmlToText(html)).toContain("Long body paragraph.");
  });

  it("reads a fragment with no body and ignores comments", () => {
    expect(htmlToText('<!-- note --><div role="main"><p>Fragment text</p></div>')).toBe(
      "Fragment text",
    );
  });
});
