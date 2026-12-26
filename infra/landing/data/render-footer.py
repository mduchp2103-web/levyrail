# Prints the footer every page shares (founder, ops #5 8086146457; layout by C12, 8086192514).
# Six short columns, each with one heading: Product, Features, Developers, Learn, Company, Legal.
# Then one thin line and a bottom row: the small logo and the year on the left, Status on the
# right, and the disclaimer in small type. Every link goes to a page in infra/landing/public.
# No footer link may sit in a page's "Read more" list, so Features links the home page's own
# sections; Learn keeps the six entry pages of the guides, in order. No social links until
# those profiles exist. Every page holds the printed block (no script at run time);
# infra/test/landing-footer-block.test.ts checks that each page's <footer> is exactly this
# block. Run with --write to update the pages.
import pathlib, re, sys

PRODUCT = [
    ("/#pricing", "Pricing"),
    ("/integrations", "Integrations"),
    ("/compare", "Compare"),
    ("/faq", "FAQ"),
    ("/early-access", "Get early access"),
]
FEATURES = [
    ("/#connect", "Connect agents"),
    ("/#how", "Rules and approvals"),
    ("/#demo", "Checks at the source"),
    ("/#receipt", "Receipts"),
    ("/#proof", "Proof outside us"),
]
DEVELOPERS = [
    ("/docs", "Docs"),
    ("/docs-quickstart", "Quickstart"),
    ("/docs-api", "API"),
    ("/docs-mcp", "MCP server"),
    ("/docs-python", "Python SDK"),
]
LEARN = [
    ("/how-it-works", "How Levyrail works"),
    ("/levyrail-vs-approval-tools", "vs approval tools"),
    ("/approve-ai-agent-actions", "Approve actions"),
    ("/verify-ai-agent-actions", "Verify results"),
    ("/ai-agents-wordpress", "WordPress agents"),
    ("/mcp-agent-approval", "MCP approval"),
]
COMPANY = [
    ("/about", "About"),
    ("/contact", "Contact"),
    ("mailto:dev@levyrail.com", "dev@levyrail.com"),
]
LEGAL = [("/privacy", "Privacy"), ("/terms", "Terms"), ("/security", "Security")]


def links(items, ind):
    pad = " " * ind
    return "\n".join(f'{pad}<li><a href="{h}">{t}</a></li>' for h, t in items)


def col(title, items):
    return f"""          <div>
            <h2>{title}</h2>
            <ul>
{links(items, 14)}
            </ul>
          </div>"""


BLOCK = f"""    <footer>
      <div class="wrap">
        <div class="f-cols">
{col("Product", PRODUCT)}
{col("Features", FEATURES)}
{col("Developers", DEVELOPERS)}
{col("Learn", LEARN)}
{col("Company", COMPANY)}
{col("Legal", LEGAL)}
        </div>
        <div class="f-base">
          <p class="f-mark">
            <a class="brand" href="/"
              ><img src="/logo.svg" alt="" width="20" height="20" />Levyrail</a
            ><span>© 2026 Levyrail</span>
          </p>
          <p class="f-tag">Trust your agents. Verify their work.</p>
          <p class="f-status"><a href="/status">Status</a></p>
          <p class="fine">
            Levyrail does not hold customer funds and makes no tax, invoice or compliance claim.
          </p>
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
