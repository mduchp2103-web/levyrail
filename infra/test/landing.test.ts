// The landing page (infra/landing/public), served by Cloudflare Pages
// (docs/runbook/landing-cloudflare-pages.md). Requirements: issue #278, comments 7497789738 (landing
// for real: no dead link, "Get early access" form with Turnstile, nobody sent to app.levyrail.com
// before the debut, OG image, favicon, no cookie) and 7498707721 (founder's answers: "Launching
// January 2027", consent box, Privacy marked DRAFT), and 7499738598 (English only: no /vi/, no
// language switch). Content rules
// carried over from 7489329811 and 7489724674: the slogan, one contact address, the footer, "free
// during launch, 100 actions per day", the retention sentence verbatim, "self-reported", no paid
// price. CLAUDE.md rule 10: no tax, invoice or compliance claim; no customer funds.
// Two-tenant data: N/A (static text).
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const formPages = ["early-access.html"];
const text = (html: string) =>
  html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style)[\s\S]*?<\/\1>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
// Every URL in src, href, action and each candidate of srcset ("a.png 1x, b.png 2x"), read only
// inside tags: code samples on the docs pages hold text like `action = client...`.
const urls = (html: string) =>
  [...html.matchAll(/<[a-zA-Z][^>]*>/g)].flatMap(([tag]) => [
    ...[...tag.matchAll(/\s(?:src|href|action)\s*=\s*["']?([^\s"'>]*)/gi)].map((m) => m[1] ?? ""),
    ...[...tag.matchAll(/\ssrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi)].flatMap((m) =>
      (m[1] ?? m[2] ?? m[3] ?? "").split(",").map((c) => c.trim().split(/\s+/)[0] ?? ""),
    ),
  ]);

// The first <tag>…</tag> of a page, so a check is not satisfied by text elsewhere on it.
const part = (html: string, tag: string) =>
  new RegExp(`<${tag}[\\s>][\\s\\S]*?</${tag}>`).exec(html)?.[0] ?? "";

// Where a root-relative link lands on Cloudflare Pages: "/" is index.html,
// "/early-access" is early-access.html. Returns the file, or undefined if there is none.
const target = (path: string): string | undefined => {
  const clean = path.replace(/^\//, "");
  const candidates =
    clean === "" || clean.endsWith("/") ? [`${clean}index.html`] : [clean, `${clean}.html`];
  return candidates.find((c) => existsSync(resolve(dir, c)) && statSync(resolve(dir, c)).isFile());
};

// The only links that may leave the site: our own canonical address (canonical, Open Graph; the
// path must exist here too), the one mailbox, and the Turnstile script on the form page.
const OWN_SITE = /^https:\/\/levyrail\.com(\/[a-z0-9/._-]*)$/;
const EXTERNAL_OK =
  /^(https:\/\/levyrail\.com\/[a-z0-9/._-]*|mailto:dev@levyrail\.com|https:\/\/modelcontextprotocol\.io)$/;
const TURNSTILE = "https://challenges.cloudflare.com/turnstile/v0/api.js";

describe("landing pages: structure", () => {
  it("has the home, early access, thanks, try-again and privacy pages, and a 404, all in English", () => {
    for (const p of [
      "index.html",
      "early-access.html",
      "thanks.html",
      "try-again.html",
      "privacy.html",
      "terms.html",
      "status.html",
      "contact.html",
      "integrations.html",
      "security.html",
    ]) {
      expect(pages).toContain(p);
    }
    expect(pages).toContain("404.html");
  });

  it.each(pages)(
    "%s: language, viewport, title, one h1, no inline style or handler, no frame",
    (page) => {
      const html = read(page);
      expect(html).toMatch(/<html lang="en">/);
      expect(html).not.toMatch(/hreflang|\/vi\//);
      expect(html).toMatch(/<meta name="viewport" content="width=device-width, initial-scale=1"/);
      expect(html).toMatch(/<title>[^<]{3,}<\/title>/);
      expect(html.match(/<h1[ >]/g)).toHaveLength(1);
      expect(html).not.toMatch(/<iframe|<object|<embed|\sstyle=|\son[a-z]+=|<style/i);
      expect(html).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml" />');
    },
  );

  it("only the early access page has a script and a form: Turnstile, posting to our own function", () => {
    for (const page of pages) {
      const html = read(page);
      const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
      const forms = [...html.matchAll(/<form\b[^>]*>/g)].map((m) => m[0]);
      if (formPages.includes(page)) {
        expect(scripts, page).toEqual([`<script src="${TURNSTILE}" async defer>`]);
        expect(forms, page).toEqual([
          '<form class="form" method="post" action="/api/early-access">',
        ]);
      } else if (page === "index.html") {
        // structured data, and our own deferred splash (maintainer 8007459443 amends #278 7516092610)
        expect(scripts, page).toEqual([
          '<script src="/splash.js" defer>',
          '<script src="/menu.js" defer>',
          '<script type="application/ld+json">',
        ]);
        expect(forms, page).toEqual([]);
      } else {
        // at most one structured data block (C4, #278 7544694144); any other script stays forbidden
        expect(scripts.length, page).toBeLessThanOrEqual(1);
        for (const s of scripts) expect(s, page).toBe('<script type="application/ld+json">');
        expect(forms, page).toEqual([]);
      }
    }
  });

  it("no dead link: every href, src and action is a page, file or anchor that exists, or an allowed link out", () => {
    for (const page of pages) {
      const html = read(page);
      for (const url of urls(html)) {
        expect(url, `${page}: empty link`).not.toMatch(/^#?$/);
        const own = OWN_SITE.exec(url);
        if (own !== null) {
          expect(target(own[1] ?? ""), `${page}: ${url} has no file`).toBeDefined();
          continue;
        }
        if (EXTERNAL_OK.test(url)) continue;
        if (url === TURNSTILE && formPages.includes(page)) continue;
        if (url === "/api/early-access" && formPages.includes(page)) continue;
        if (url.startsWith("#")) {
          expect(html, `${page}: ${url}`).toContain(`id="${url.slice(1)}"`);
          continue;
        }
        expect(url, `${page}: ${url} leaves the site`).toMatch(
          /^\/(?!\/)[a-z0-9/._-]*(\?v=[0-9a-f]{10})?(#[a-z-]+)?$/,
        );
        const [path = "", anchor] = url.replace(/\?v=[0-9a-f]{10}/, "").split("#");
        const file = target(path);
        expect(file, `${page}: ${url} has no file`).toBeDefined();
        if (anchor !== undefined && file !== undefined)
          expect(read(file), `${page}: ${url}`).toContain(`id="${anchor}"`);
      }
    }
  });

  it("every structured data block parses, carries no markup and no offers; sameAs only on the founder (C4, #278 7544694144, 7581809206)", () => {
    for (const page of pages) {
      const blocks = [
        ...read(page).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi),
      ].map((m) => m[1] ?? "");
      expect(blocks.length, page).toBeLessThanOrEqual(1);
      for (const raw of blocks) {
        expect(raw, page).not.toMatch(/<\/script|<!--|<script/i);
        const json = JSON.stringify(JSON.parse(raw));
        expect(json, page).not.toMatch(/"offers"/);
        // the founder's profiles on /about only (landing-founder-seo.test.ts checks the list)
        if (page !== "about.html") expect(json, page).not.toMatch(/"sameAs"/);
      }
    }
  });

  it("the link checker itself catches a dead page, a dead anchor, an outside resource and an empty #", () => {
    expect(target("/early-access")).toBe("early-access.html");
    expect(target("/")).toBe("index.html");
    expect(target("/vi/")).toBeUndefined();
    expect(target("/no-such-page")).toBeUndefined();
    expect(urls('<link href="//cdn.evil.com/x.css">')[0]).not.toMatch(/^\/(?!\/)/);
    expect(EXTERNAL_OK.test("https://evil.example/a.png")).toBe(false);
    expect(EXTERNAL_OK.test("https://app.levyrail.com")).toBe(false);
    expect(urls('<a href="#">x</a>')[0]).toMatch(/^#?$/);
    expect(urls("<pre><code>action = client.propose(</code></pre>")).toEqual([]);
    expect(urls('<img srcset="/og.png 1x, https://evil.example/b.png 2x">')).toEqual([
      "/og.png",
      "https://evil.example/b.png",
    ]);
  });

  it("sends nobody to the app before the debut, and never links GitHub", () => {
    for (const page of pages) {
      expect(read(page), page).not.toMatch(/app\.levyrail\.com/);
      // the founder's own profile in the /about Person's sameAs is not a link on the page
      // (#278 7581809206; landing-founder-seo.test.ts checks the list)
      const html =
        page === "about.html"
          ? read(page).replace(/"sameAs": \[[^\]]*\]/, '"sameAs": []')
          : read(page);
      expect(html, page).not.toMatch(/github\.com/i);
    }
  });

  it("the stylesheet loads nothing from outside", () => {
    expect(read("styles.css")).not.toMatch(/@import|url\(/i);
  });

  it("has the logo, favicon, a 1200x630 Open Graph image and a touch icon", () => {
    expect(read("logo.svg")).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(read("favicon.svg")).toBe(read("logo.svg"));
    const png = (name: string) => {
      const b = readFileSync(resolve(dir, name));
      expect(b.subarray(1, 4).toString("latin1")).toBe("PNG");
      return [b.readUInt32BE(16), b.readUInt32BE(20)];
    };
    expect(png("og.png")).toEqual([1200, 630]);
    expect(png("apple-touch-icon.png")).toEqual([180, 180]);
    expect(read("index.html")).toContain(
      '<meta property="og:image" content="https://levyrail.com/og.png" />',
    );
  });
});

describe("landing pages: the name under the icon on a phone home screen", () => {
  it.each(pages)("%s: a short name, the <title> left as it is for search", (page) => {
    const html = read(page);
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Levyrail" />');
    expect(html).toContain('<meta name="application-name" content="Levyrail" />');
    expect(html.match(/<meta name="apple-mobile-web-app-title"/g)).toHaveLength(1);
  });
});

describe("landing pages: the early access form", () => {
  it.each(formPages)(
    "%s: email required, the agents question optional, a GDPR box, Turnstile",
    (page) => {
      const html = read(page);
      expect(html).toMatch(/<input\s+id="email"\s+name="email"\s+type="email"\s+required/);
      expect(html).toMatch(/<textarea id="use" name="use" maxlength="1000" rows="2"><\/textarea>/);
      expect(html).toMatch(
        /<input\s+id="consent"\s+name="consent"\s+type="checkbox"\s+value="yes"\s+required/,
      );
      // The site key is filled in by functions/_middleware.ts from the Pages environment.
      expect(html).toContain(
        `<div class="cf-turnstile" data-sitekey="" data-language="en" data-theme="light" data-size="flexible" data-action="early-access"></div>`,
      );
      expect(html).toContain('href="/privacy#early-access"');
    },
  );

  it("every call to action on the home page leads to the early access form", () => {
    expect(read("index.html")).toContain(
      '<a class="btn btn-p" href="/early-access">Get early access</a>',
    );
    for (const m of read("index.html").matchAll(
      /<a class="btn btn-p[^"]*" href="([^"]*)">([^<]*)</g,
    ))
      expect([m[1], m[2]]).toEqual(["/early-access", "Get early access"]);
  });
});

describe("landing pages: Cloudflare Pages configuration", () => {
  it("_headers: a strict CSP that allows only Turnstile and the cookie-free analytics beacon", () => {
    const h = read("_headers");
    const csp = /Content-Security-Policy: (.+)/.exec(h)?.[1] ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
    const hosts = new Set(csp.match(/https:\/\/[a-z.]+/g));
    expect(hosts).toEqual(
      new Set([
        "https://challenges.cloudflare.com",
        "https://static.cloudflareinsights.com",
        "https://cloudflareinsights.com",
      ]),
    );
    expect(h).toMatch(/https:\/\/:project\.pages\.dev\/\*\n {2}X-Robots-Tag: noindex/);
  });

  it("_routes.json runs functions only for the form and its page", () => {
    expect(JSON.parse(read("_routes.json"))).toEqual({
      version: 1,
      include: ["/api/*", "/early-access"],
      exclude: [],
    });
  });

  it("every page and function is covered by these checks: no subfolder of pages, two functions", () => {
    const sub = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
    expect(sub.map((e) => e.name)).toEqual([]);
    const fn = resolve(dir, "../functions");
    expect(readdirSync(fn).sort()).toEqual(["_middleware.ts", "api"]);
    expect(readdirSync(resolve(fn, "api"))).toEqual(["early-access.ts"]);
  });

  it("sets no cookie anywhere", () => {
    const fn = resolve(dir, "../functions");
    const sources = [
      ...pages.map(read),
      ...["_middleware.ts", "api/early-access.ts"].map((f) => readFileSync(resolve(fn, f), "utf8")),
    ];
    for (const s of sources) expect(s).not.toMatch(/set-cookie|document\.cookie/i);
  });
});

describe("landing pages: what the page may and may not say", () => {
  it("the home page carries the founder's slogan, the launch date, the one address and the footer", () => {
    const en = text(read("index.html"));
    expect(en).toContain("Trust your agents. Verify their work.");
    expect(en).toContain("Checked at the source. Approved when it matters.");
    expect(en).toContain("Launching January 2027");
    for (const page of pages) {
      expect(part(read(page), "footer"), page).not.toMatch(/run by|Warsaw|Poland/);
      const addresses = [
        ...text(read(page)).matchAll(/[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g),
      ].map((m) => m[0]);
      expect(new Set(addresses), page).toEqual(new Set(["dev@levyrail.com"]));
      for (const m of read(page).matchAll(/mailto:([^"'\s>]+)/g))
        expect(m[1], page).toBe("dev@levyrail.com");
    }
  });

  it("says what the debut is: free during launch, 100 actions per day, self-reported unless checked", () => {
    const en = text(read("index.html"));
    expect(en).toMatch(/Free during launch/);
    expect(en).toMatch(/100 actions per day per account/);
    expect(en).toMatch(/self-reported/i);
    expect(en).toMatch(/independent read/i);
  });

  it("the demo is in two parts, names EuroVN, and every receipt is labelled an illustration", () => {
    const en = read("index.html");
    // the two-part demo moved to /how-it-works (rule 9 8086496547)
    const how = read("how-it-works.html");
    expect(text(how)).toMatch(/EuroVN/);
    expect(text(how)).toMatch(/WordPress/);
    expect(en.match(/class="receipt"/g)?.length).toBe(
      en.match(/Illustration · sample data/g)?.length,
    );
    expect(how.match(/class="receipt"/g)?.length).toBe(
      how.match(/Illustration · sample data/g)?.length,
    );
    for (const page of pages) expect(read(page), page).not.toMatch(/lr_(live|test)_/);
  });

  it("does not present what is still being built as available: no-code connect, client reports", () => {
    for (const page of pages)
      expect(text(read(page)), page).not.toMatch(/each client a report|report of the agents/i);
    const t = text(read("index.html"));
    expect(t).toContain(
      "Each day's signed receipts are sealed into one fingerprint on Base, a public blockchain. An EU time stamp on that fingerprint is coming soon.",
    );
    expect(t).toMatch(/at launch/i);
    // The present tense above is held by the Base card: tagged At launch and Illustration.
    const proof = /<section id="proof"[\s\S]*?<\/section>/.exec(read("index.html"))?.[0] ?? "";
    const base =
      /<li class="[^"]*\bpf-card\b[^"]*">\s*<span class="flow-k">Base<\/span>[\s\S]*?<\/li>/.exec(
        proof,
      )?.[0];
    expect(base).toBeDefined();
    expect(base).toContain('<span class="tag">At launch</span>');
    expect(base).toContain('<span class="tag">Illustration</span>');
    expect(text(proof)).not.toMatch(/qualified|certified|compliant|token/i);
    expect(t).not.toMatch(/you copy one prompt/i);
    expect(t).not.toMatch(/show each client what was done/i);
    expect(t).not.toMatch(/No code needed/i);
    expect(read("index.html")).not.toMatch(/No code needed/i); // meta description and previews too
    // Every "Works without code"-style claim on the page says when (the table is on /compare).
    expect(text(read("compare.html"))).toMatch(
      /Works without code Usually needs code Yes Varies Yes, at launch/,
    );
  });

  it("names no paid price and no percentage before the founder says so", () => {
    for (const page of pages) {
      const t = text(read(page).replace(/&quot;currency&quot;: &quot;USD&quot;/g, ""));
      expect(t, page).not.toMatch(/\$\s?\d|USD|€\s?\d|\d\s?%|per month|\/month|per client/i);
    }
  });

  it("makes no tax, invoice or compliance claim and holds no funds (hard rule 10)", () => {
    for (const page of pages) {
      expect(text(read(page)), page).not.toMatch(
        /\b(compliant|compliance[- ]ready|tax advice|certified|guarantee[sd]?|audit-proof|SOC ?2|ISO ?27001)\b/i,
      );
    }
    expect(text(read("index.html"))).toMatch(
      /does not hold customer funds and makes no tax, invoice or compliance claim/i,
    );
  });

  it("does not say who wrote the code, and names no competitor", () => {
    for (const page of pages) {
      const t = text(read(page));
      // /about names the tester's provider, as the founder approved (#278 7554223211)
      // connect-*.html name the agent each page explains, as plain text (ops #1 7750312832)
      const named =
        page === "about.html"
          ? t.replace(/OpenAI Codex/g, "")
          : page === "index.html" || page === "integrations.html"
            ? t.replace(/Claude Agent SDK/g, "")
            : /^connect-[a-z0-9-]+\.html$/.test(page)
              ? t.replace(/\b(Claude|Codex|ChatGPT|Copilot)\b/gi, "")
              : t;
      expect(named, page).not.toMatch(
        /\b(Claude|Codex|ChatGPT|Copilot|AI-written|written by AI)\b/i,
      );
      expect(t, page).not.toMatch(/\b(LangSmith|Langfuse|Helicone|HumanLayer|Datadog|Arize)\b/i);
    }
  });

  it("the privacy page is marked DRAFT, cover the form, and state the retention rule verbatim", () => {
    const en = text(read("privacy.html"));
    expect(en).toContain("DRAFT");
    expect(en).toContain("Sessions and the sign-in log are kept for 90 days");
    expect(en).toMatch(/Receipts and the ledger are kept under the ledger rules/);
    expect(en).toMatch(/one-time link/i);
    expect(en).toMatch(/sets no cookies/);
    expect(en).toMatch(/Turnstile/);
    expect(en).toMatch(/Resend/);
    expect(en).not.toMatch(/Google|GitHub|Apple/);
    expect(read("privacy.html")).toContain('id="early-access"');
  });

  it("the terms are a DRAFT under Polish law, the free service is provided as is (#278 7498707721 item 14)", () => {
    const t = text(part(read("terms.html"), "main"));
    expect(t).toContain("DRAFT");
    expect(t).toMatch(/governed by Polish law/);
    expect(t).toMatch(/provided "as is"/);
    expect(t).toMatch(/does not hold customer funds and makes no tax, invoice or compliance claim/);
    expect(t).toMatch(/self-reported/);
    // A consumer is never moved to a paid plan by notice alone; lost-data exclusion is for businesses.
    expect(t).toMatch(/becomes paid unless you choose a paid plan/);
    expect(t).toMatch(/not liable to business users for indirect loss/);
  });

  it("the status page says it comes at launch, and claims no uptime it cannot read (item 9)", () => {
    const t = text(read("status.html"));
    expect(t).toContain("Status page coming at launch.");
    expect(t).not.toMatch(/operational|all systems|uptime \d/i);
  });

  it("the integrations page lists at launch only what C3 confirmed exists (#278 7500974826)", () => {
    const html = read("integrations.html");
    const card = (name: string) =>
      text(
        new RegExp(
          `<li class="card ints-card"[^>]*>(?:(?!</li>)[\\s\\S])*?<h3>${name}</h3>[\\s\\S]*?</li>`,
        ).exec(html)?.[0] ?? "",
      );
    for (const name of [
      "REST API",
      "MCP",
      "Python",
      "TypeScript",
      "LangChain",
      "Make",
      "Zapier",
      "WordPress",
    ])
      expect(card(name), name).toContain(name);
    expect(card("Python")).toContain("The Python SDK will be on PyPI at launch.");
    expect(card("TypeScript")).toContain("The TypeScript SDK will come to npm later.");
    expect(card("LangChain")).toContain("not tested inside a LangChain agent");
    expect(card("Make")).toContain("not tested inside Make");
    expect(card("Zapier")).toContain("not tested inside Zapier");
    expect(text(html)).not.toMatch(/not built/i);
    for (const name of ["Shopify", "Stripe", "Gmail", "Slack"]) {
      expect(card(name), name).toContain("Coming soon");
      expect(card(name), name).not.toMatch(/At launch|Beta|Live/);
    }
    for (const page of ["integrations.html", "index.html"])
      expect(text(read(page)), page).not.toMatch(/Telegram[^.]*At launch|At launch[^.]*Telegram/i);
    // Every card that is not Coming soon, Later or Guide, by name: a new live label needs a test edit.
    const offered = [
      ...html.matchAll(
        /<li class="card ints-card" data-label="([^"]+)">[\s\S]*?<h3>([^<]+)<\/h3>/g,
      ),
    ]
      .filter((m) => !["coming-soon", "later", "guide"].includes(m[1] ?? ""))
      .map((m) => m[2] ?? "")
      .sort();
    expect(offered).toEqual(
      [
        "Base",
        "Claude Agent SDK",
        "LangChain",
        "MCP",
        "n8n",
        "Notion",
        "OpenAI Agents",
        "Python",
        "REST API",
        "TypeScript",
        "WordPress",
      ].sort(),
    );
    const data = JSON.parse(readFileSync(resolve(dir, "../data/integrations.json"), "utf8")) as {
      rows: { items: unknown[] }[];
    };
    const count = data.rows.flatMap((r) => r.items).length;
    expect(count).toBeGreaterThanOrEqual(20);
    expect(html.match(/<li class="card ints-card"/g)).toHaveLength(count);
  });

  it("every page's footer reaches the integrations page, and the sitemap lists every page but the error ones", () => {
    for (const page of pages)
      expect(part(read(page), "footer"), page).toContain('href="/integrations"');
    const sitemap = read("sitemap.xml");
    for (const page of pages.filter(
      (p) => !["404.html", "thanks.html", "try-again.html"].includes(p),
    ))
      expect(sitemap, page).toContain(
        `<loc>https://levyrail.com/${page === "index.html" ? "" : page.replace(/\.html$/, "")}</loc>`,
      );
  });

  it("the security page says only what C2 confirmed (#278 7503387485)", () => {
    const t = text(read("security.html"));
    expect(t).toContain("Our API, worker and database run in Frankfurt, Germany.");
    expect(t).toContain(
      "During the beta, Levyrail does not sign in to your WordPress site or hold its password.",
    );
    expect(t).toContain(
      "At launch: on request by email, we close your account and delete or redact its personal data and content.",
    );
    expect(t).toMatch(/keyed hash/);
    // not confirmed: data staying in the EU, holding no write-capable keys, anything about backups or model providers' copies
    expect(t).not.toMatch(
      /never leave|stays? in the EU|remains? in the EU|within the EU|only in the EU|EU[ -]only|European Union/i,
    );
    expect(t).not.toMatch(
      /write-capable|no write access|read-only access|hold no keys|no keys that can write/i,
    );
    expect(t).not.toMatch(/model providers?[^.]*(delete|remove|erase)/i);
    expect(t).not.toMatch(/we will reply|we will not add/i);
    expect(t).toContain(
      "We do not store your Levyrail API keys. We keep only the first characters, so you can tell keys apart, and a keyed hash to check a key when it is used.",
    );
    expect(t).not.toMatch(/encrypt/i);
    expect(t).not.toMatch(/backup/i);
    for (const page of pages.filter((p) => !["security.html", "faq.html"].includes(p)))
      expect(
        // /about names the hosting region, as the founder approved (#278 7554223211)
        page === "about.html"
          ? text(read(page)).replace("run on Render in Frankfurt.", "")
          : text(read(page)),
        page,
      ).not.toMatch(/Frankfurt|Author-only|keyed hash/);
  });

  it("About and FAQ carry the founder's text (#278 7516092610), with only the confirmed facts", () => {
    const faq = text(read("faq.html"));
    const about = text(read("about.html"));
    const one =
      "Levyrail lets you approve what your AI agents do before they act, and gives you a receipt of what they did after, verified where Levyrail can read the result back.";
    expect(about).toContain(one);
    expect(faq).toContain(one);
    expect(read("faq.html").match(/<h2 /g)).toHaveLength(9);
    // the founder's nine answers, word for word except the six changes listed in PR #932
    const answers: [string, string][] = [
      [
        "What is Levyrail?",
        "Levyrail is a control layer for AI agents. Before an agent takes a real action (publishing a post, issuing a refund, paying for an API), Levyrail checks it against your rules and, when needed, asks a person to approve. After the action, Levyrail reads the result at the source where it can and gives a verdict in a receipt: verified, or only reported by the agent.",
      ],
      [
        "Who is it for?",
        "Teams and agencies that let AI agents act on live systems for themselves or their clients, and need to show what the agents did.",
      ],
      [
        "How is it different from other agent approval tools?",
        "Most tools stop at “approve before”. Levyrail also checks after: it reads the result at the source where it can and gives a verdict in each receipt, verified or only reported by the agent.",
      ],
      [
        "How does it work?",
        "Your agent connects through MCP or the Python SDK. After your agent acts, Levyrail reads the result at the source where it can and gives a verdict in a signed receipt. If you want a say before it acts, each action is proposed to Levyrail, checked against your policy and spending limits, approved by a person when needed, executed with a short-lived token, then verified where Levyrail can read the result back. A kill switch refuses every new action of an organisation at once and revokes the tokens already issued.",
      ],
      [
        "Where is my data?",
        "The API, workers and database run in Frankfurt, Germany. API keys are stored only as keyed hashes. During the beta, Levyrail does not sign in to your WordPress site or hold its password. At launch, you can ask for your account to be closed and its personal data deleted or redacted.",
      ],
      [
        "How much does it cost?",
        "Free while we launch, with a limit on how many actions your agents can run each day. Paid plans come after launch.",
      ],
      [
        "Who built Levyrail?",
        "Levyrail was founded by Duc Do (Đỗ Minh Đức), based in Warsaw, Poland.",
      ],
      [
        "How was it built?",
        "Levyrail is built by a solo founder running a team of AI coding agents under the same rules Levyrail enforces: every change is proposed, tested, and reviewed by a separate reviewer before it merges, and samples are audited after. Design decisions are recorded in writing.",
      ],
      [
        "Is it hard to build something like this?",
        "The hard parts are the ones users never see: making approvals hard to get around for every action that goes through Levyrail, keeping each customer's data isolated at the database level, keeping payments within spending limits, and verifying results instead of trusting them. Levyrail has hundreds of tests that try to break these protections, including tests written by an independent tester.",
      ],
    ];
    for (const [q, x] of answers) {
      expect(faq, q).toContain(q);
      expect(faq, q).toContain(x);
    }
    for (const q of [
      "Who built Levyrail?",
      "How was it built?",
      "Is it hard to build something like this?",
    ]) {
      expect(about).toContain(q);
      expect(faq).toContain(q);
    }
    expect(about).toContain(
      "Levyrail was founded by Duc Do (Đỗ Minh Đức), based in Warsaw, Poland.",
    );
    expect(faq).toContain(
      "Free while we launch, with a limit on how many actions your agents can run each day. Paid plans come after launch.",
    );
    // what C2 ruled out (7503387485) and channels not running yet (integrations: coming soon)
    for (const t of [faq, about]) {
      expect(t).not.toMatch(
        /write-capable|read-only access|Telegram|Slack|never leave|within the EU/i,
      );
      expect(t).not.toMatch(
        /(?<!At launch, )you can ask for your account and its data to be deleted/,
      );
    }
    expect(faq).toContain(
      "During the beta, Levyrail does not sign in to your WordPress site or hold its password.",
    );
  });

  it("the home page describes Levyrail and its founder as structured data, and nothing else runs", () => {
    const block =
      /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(read("index.html"))?.[1] ??
      "";
    const ld = JSON.parse(block) as { "@graph": Record<string, unknown>[] };
    const org = ld["@graph"].find((n) => n["@type"] === "Organization");
    const app = ld["@graph"].find((n) => n["@type"] === "SoftwareApplication");
    expect(org).toMatchObject({
      name: "Levyrail",
      url: "https://levyrail.com",
      logo: "https://levyrail.com/apple-touch-icon.png",
      founder: { "@type": "Person", name: "Duc Do", alternateName: "Đỗ Minh Đức" },
      address: { addressLocality: "Warsaw", addressCountry: "PL" },
    });
    expect(org).not.toHaveProperty("sameAs"); // no LinkedIn until Đức sends it
    expect(app).toMatchObject({ name: "Levyrail", url: "https://levyrail.com" });
    expect(app).not.toHaveProperty("offers");
    for (const page of ["about", "faq"]) {
      expect(read("sitemap.xml")).toContain(`<loc>https://levyrail.com/${page}</loc>`);
      expect(part(read("index.html"), "nav").concat(part(read("index.html"), "footer"))).toContain(
        `href="/${page}"`,
      );
    }
    // llms.txt came back on 10/12 (#278 7580618930); landing-founder-seo.test.ts checks it
    expect(read("index.html").match(/More questions and answers/g)).toHaveLength(1);
  });

  it("the footer of every page reaches security, privacy, terms, status and contact", () => {
    for (const page of pages)
      for (const href of ["/security", "/privacy", "/terms", "/status", "/contact"])
        expect(part(read(page), "footer"), `${page}: ${href}`).toContain(`href="${href}"`);
  });

  it("the docs are five short pages and an overview, each labelled pre-launch (#278 7498707721 item 10)", () => {
    const docs = [
      "docs",
      "docs-quickstart",
      "docs-mcp",
      "docs-python",
      "docs-api",
      "docs-receipts",
    ];
    for (const d of docs) {
      const html = read(`${d}.html`);
      expect(text(html), d).toContain("PRE-LAUNCH");
      const nav = /<nav class="docs-nav"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
      expect(nav, d).not.toBe("");
      for (const other of docs) expect(nav, d).toContain(`href="/${other}"`);
    }
    expect(text(read("docs-python.html"))).toMatch(/Not on PyPI yet/);
  });

  it("every API call named on the docs pages exists in the OpenAPI contract, at its documented address", () => {
    const openapi = JSON.parse(
      readFileSync(resolve(dir, "../../../apps/api/openapi.json"), "utf8"),
    ) as { servers: { url: string }[]; paths: Record<string, Record<string, unknown>> };
    const pages = ["docs-api", "docs-quickstart", "docs-mcp", "docs-receipts", "docs-python"];
    const calls = pages.flatMap((p) => [
      ...text(read(`${p}.html`)).matchAll(/\b(GET|POST|PUT|DELETE) (\/v1\/[a-z0-9/{}_-]+)/g),
    ]);
    expect(calls.length).toBeGreaterThanOrEqual(7);
    for (const [, method = "", path = ""] of calls)
      expect(openapi.paths[path]?.[method.toLowerCase()], `${method} ${path}`).toBeDefined();
    expect(openapi.servers.map((s) => s.url)).toContain("https://api.levyrail.com");
    expect(text(read("docs-api.html"))).toContain("https://api.levyrail.com/v1");
  });

  it("the API sample body has the fields and estimate the OpenAPI schema asks for, and an expiry that never goes stale", () => {
    const openapi = JSON.parse(
      readFileSync(resolve(dir, "../../../apps/api/openapi.json"), "utf8"),
    ) as {
      components: {
        schemas: Record<
          string,
          {
            required: string[];
            properties: Record<
              string,
              { pattern?: string; properties?: Record<string, { pattern?: string }> }
            >;
          }
        >;
      };
    };
    const schema = openapi.components.schemas.ProposeGenericActionRequest;
    const sample = (
      /<pre><code>(curl[\s\S]*?)<\/code><\/pre>/.exec(read("docs-api.html"))?.[1] ?? ""
    )
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
    const raw = /-d '(\{[\s\S]*\})'\s*$/.exec(sample)?.[1] ?? "";
    const dynamic = `"'"$(python3 -c 'import datetime as d; print((d.datetime.now(d.timezone.utc) + d.timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ"))')"'"`;
    expect(raw).toContain(dynamic);
    const body = JSON.parse(raw.replace(dynamic, '"2030-01-01T00:00:00Z"')) as Record<
      string,
      unknown
    >;
    for (const key of schema?.required ?? []) expect(body, key).toHaveProperty(key);
    for (const key of Object.keys(body))
      expect(Object.keys(schema?.properties ?? {}), key).toContain(key);
    expect(body.type).toMatch(new RegExp(schema?.properties.type?.pattern ?? "^$"));
    const estimate = body.estimate as Record<string, unknown>;
    const est = schema?.properties.estimate?.properties ?? {};
    expect(Object.keys(estimate).sort()).toEqual(Object.keys(est).sort());
    expect(estimate.amount_micros).toMatch(new RegExp(est.amount_micros?.pattern ?? "^$"));
    expect(estimate.currency).toMatch(new RegExp(est.currency?.pattern ?? "^$"));
  });

  it("the MCP page names exactly the tools the server offers, and none that approves", () => {
    const tools = (
      JSON.parse(
        readFileSync(resolve(dir, "../../../sdks/python/src/levyrail/tools.json"), "utf8"),
      ) as { name: string }[]
    ).map((t) => t.name);
    const named = [
      ...read("docs-mcp.html").matchAll(/<th scope="row"><code>([a-z_]+)<\/code>/g),
    ].map((m) => m[1]);
    expect(named.sort()).toEqual([...tools].sort());
    expect(named.join(" ")).not.toMatch(/approve|decide/);
  });

  it("the home page has a skip link, a table caption and the light colour scheme", () => {
    for (const page of ["index.html", "compare.html"]) {
      const html = read(page);
      expect(html).toContain('<meta name="color-scheme" content="light" />');
      expect(html).toMatch(/<a class="skip" href="#main">/);
      // compare.html's main also carries class="page"
      expect(html).toMatch(page === "index.html" ? /<main id="main">/ : /<main id="main"[\s>]/);
    }
    // the table is on /compare now (rule 9 8086496547)
    expect(read("compare.html")).toMatch(/<caption>/);
  });
});
