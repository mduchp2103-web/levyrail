# Prints the header of every page except the home page (maintainer, ops #5 8093012260 point A5):
# the same header as home, with its menu button on a phone. Home keeps its own header, opened by
# /menu.js. The other pages load no script (infra/test/landing.test.ts), so their menu is a
# <details>: the summary looks like home's menu button, and the panel holds the same five links,
# with the home page's sections written as /#… so they work from any page. Both lists are
# <div role="navigation">, not <nav>: a docs page's first <nav> stays its docs list
# (infra/test/landing.test.ts, "the docs are five short pages"). Above 1000px the five
# links show in the bar and the menu is hidden, as on home. /early-access has no "Get early access"
# button in its own header (infra/test/landing-header-cta.test.ts). Every page holds the printed
# block (no script at run time); infra/test/landing-early-access-v2.test.ts checks it. Run with
# --write to update the pages.
import pathlib, re, sys

NAV = [
    ("/#connect", "Connect"),
    ("/#how", "How it works"),
    ("/integrations", "Integrations"),
    ("/#pricing", "Pricing"),
    ("/docs", "Docs"),
]
CTA = '<a class="btn btn-p btn-sm" href="/early-access">Get early access</a>'


def links(page, ind):
    pad = " " * ind
    out = []
    for href, label in NAV:
        here = ' aria-current="page"' if href == f"/{page}" else ""
        out.append(f'{pad}<a href="{href}"{here}>{label}</a>')
    return "\n".join(out)


def block(page):
    cta = "" if page == "early-access" else f"\n          {CTA}"
    return f"""    <header class="top">
      <div class="wrap">
        <a class="brand" href="/" aria-label="Levyrail home"
          ><img src="/logo.svg" alt="" width="30" height="30" />Levyrail</a
        >
        <div class="nav" role="navigation" aria-label="Sections">
{links(page, 10)}
        </div>
        <div class="top-end">{cta}
          <details class="menu-d">
            <summary class="menu-btn">
              <span class="menu-icon" aria-hidden="true"></span><span class="menu-text">Menu</span>
            </summary>
            <div class="menu-panel" role="navigation" aria-label="Sections">
{links(page, 14)}
            </div>
          </details>
        </div>
      </div>
    </header>"""


if __name__ == "__main__":
    if "--write" in sys.argv:
        pub = pathlib.Path(__file__).parent.parent / "public"
        for page in sorted(pub.glob("*.html")):
            if page.stem == "index":
                continue
            s = page.read_text()
            new, n = re.subn(
                r'    <header class="top">[\s\S]*?</header>', lambda _: block(page.stem), s, count=1
            )
            if n:
                page.write_text(new)
    else:
        print(block(sys.argv[1] if len(sys.argv) > 1 else "about"))
