# Prints the footer every page shares (ops #4, maintainer 24/12 11:29). On a desktop: the brand, then
# Product, Company and Learn in one row. Below 1000px: Product and Company side by side, Learn under
# them over the full width, one short title per line. Then, above a thin rule,
# Privacy, Terms, Security and Status in one row, the disclaimer in small type and the year line.
# Every page holds the printed block (no script at run time); infra/test/landing-footer-block.test.ts
# checks that each page's <footer> is exactly this block. Run with --write to update the pages.
import pathlib, re, sys

PRODUCT = [
    ("/#how", "How it works"),
    ("/#demo", "Demo"),
    ("/#pricing", "Pricing"),
    ("/integrations", "Integrations"),
    ("/docs", "Docs"),
    ("/faq", "FAQ"),
    ("https://app.levyrail.com/overview", "Sign in"),
    ("https://app.levyrail.com/overview", "Sign up"),
]
COMPANY = [("/about", "About"), ("/contact", "Contact")]
LEARN = [
    ("/how-it-works", "How Levyrail works"),
    ("/levyrail-vs-approval-tools", "vs approval tools"),
    ("/approve-ai-agent-actions", "Approve actions"),
    ("/verify-ai-agent-actions", "Verify results"),
    ("/ai-agents-wordpress", "WordPress agents"),
    ("/mcp-agent-approval", "MCP approval"),
]
# The company's own profiles, shown as text links under the address (no owner logos). Empty until
# the addresses are confirmed on ops #4; then e.g. ("https://www.linkedin.com/company/…", "LinkedIn").
SOCIAL: list[tuple[str, str]] = []
LEGAL = [("/privacy", "Privacy"), ("/terms", "Terms"), ("/security", "Security"), ("/status", "Status")]


def links(items, ind):
    pad = " " * ind
    return "\n".join(f'{pad}<li><a href="{h}">{t}</a></li>' for h, t in items)


def col(title, items):
    return f"""        <div>
          <h2>{title}</h2>
          <ul>
{links(items, 12)}
          </ul>
        </div>"""


def social():
    if not SOCIAL:
        return ""
    items = "\n".join(
        f'            <li><a href="{h}" rel="me noopener" target="_blank">{t}</a></li>' for h, t in SOCIAL
    )
    return f"""
          <ul class="f-social" aria-label="Levyrail elsewhere">
{items}
          </ul>"""


BLOCK = f"""    <footer>
      <div class="wrap">
        <div class="about">
          <a class="brand" href="/"
            ><img src="/logo.svg" alt="" width="30" height="30" />Levyrail</a
          >
          <p>Trust your agents. Verify their work.</p>
          <p><a href="mailto:dev@levyrail.com">dev@levyrail.com</a></p>{social()}
        </div>
{col("Product", PRODUCT)}
{col("Company", COMPANY)}
{col("Learn", LEARN)}
        <div class="f-base">
          <ul class="f-legal">
{links(LEGAL, 12)}
          </ul>
          <p class="fine">
            Levyrail does not hold customer funds and makes no tax, invoice or compliance claim.
          </p>
          <p class="fine">© 2027 Levyrail</p>
        </div>
      </div>
    </footer>"""

if __name__ == "__main__":
    if "--write" in sys.argv:
        pub = pathlib.Path(__file__).parent.parent / "public"
        for page in sorted(pub.glob("*.html")):
            s = page.read_text()
            new, n = re.subn(r"    <footer>[\s\S]*?</footer>", lambda _: BLOCK, s, count=1)
            if n:
                page.write_text(new)
    else:
        print(BLOCK)
