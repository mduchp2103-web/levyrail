# Turns the pre-launch landing into the debut-day landing (ops #4 8048068809: "At launch" wording
# turned to live, Sign in and Sign up, room for LinkedIn and X in the footer). It is applied once, on
# a branch made from main just before the debut, so it can be run again on a fresh main instead of
# rebasing a large diff. Every replacement names the exact old text and must match exactly as often
# as it says, or nothing is written: a page that changed since makes the run fail loudly.
# Run: python3 infra/landing/data/debut.py --write   (then render-footer.py --write).
import pathlib, re, sys

PUB = pathlib.Path(__file__).parent.parent / "public"
APP = "https://app.levyrail.com"

# Every page: the header's one button becomes Sign in and Sign up.
HEADER_OLD = '<a class="btn btn-p btn-sm" href="/early-access">Get early access</a>'
HEADER_NEW = (
    f'<a class="btn btn-s btn-sm" href="{APP}">Sign in</a>\n'
    f'          <a class="btn btn-p btn-sm" href="{APP}">Sign up</a>'
)
# Every page: a body button that asked for early access opens the app.
BUTTON_OLD = '<a class="btn btn-p" href="/early-access">Get early access</a>'
BUTTON_NEW = f'<a class="btn btn-p" href="{APP}">Sign up</a>'
# The docs pages: the "PRE-LAUNCH · final at launch in January 2027" line goes.
BANNER = re.compile(r'\n {10}<p class="draft">\n[^\n]*PRE-LAUNCH[^\n]*\n {10}</p>')

# Page by page: (old, new, how many times old must appear).
PAGES = {
    "index.html": [
        (
            "each action ends in a receipt. No-code connection at launch.",
            "each action ends in a receipt. Connect without writing code.",
            1,
        ),
        ('<p class="eyebrow">Launching January 2027</p>', '<p class="eyebrow">Now open</p>', 1),
        (
            "At launch: receipts anchored on Base. Next: an EU time stamp (eIDAS).",
            "Receipts anchored on Base. Next: an EU time stamp (eIDAS).",
            1,
        ),
        ('<p class="eyebrow">Verify only · at launch</p>', '<p class="eyebrow">Verify only</p>', 1),
        (' <span class="connect-kind">At launch</span>', "", 2),
        (
            "At launch, you connect the agent you already use without writing code.",
            "You connect the agent you already use without writing code.",
            1,
        ),
        ("At launch, Levyrail reads back Notion pages", "Levyrail reads back Notion pages", 1),
        (
            '<span class="proof-when"><span class="tag">At launch</span></span>',
            '<span class="proof-when"><span class="tag">Live</span></span>',
            3,
        ),
        (
            "For developers: a versioned REST API, a Python SDK and an MCP server come at launch.",
            "For developers: a versioned REST API, a Python SDK and an MCP server.",
            1,
        ),
        ('<td class="us">Yes, at launch</td>', '<td class="us">Yes</td>', 1),
        (
            "No. At launch you connect the agent tools you already use from your dashboard; that is\n"
            "              being built now.",
            "No. You connect the agent tools you already use from your dashboard.",
            1,
        ),
        (
            "Levyrail launches in January 2027, free during launch with a daily limit on new\n"
            "              actions. Join the early access list and we will write to you when your account is\n"
            "              ready.",
            "Now. Sign up with your email address; it is free during launch, with a daily limit on\n"
            "              new actions.",
            1,
        ),
        (
            '<p class="lead">Launching January 2027. One email when your account is ready.</p>',
            '<p class="lead">Free during launch. Sign up with your email address.</p>',
            1,
        ),
    ],
    "faq.html": [
        ("At launch, you can ask for your account and its data to be deleted.", "You can ask for your account and its data to be deleted.", 2),
    ],
    "security.html": [
        ('<p class="lead">What we can say today, before launch.</p>', '<p class="lead">What we can say today.</p>', 1),
        ("At launch: on request by email, we delete your account and its data.", "On request by email, we delete your account and its data.", 1),
    ],
    "docs.html": [
        (
            "Levyrail opens in January 2027. These pages describe the service as it will be at\n"
            "            launch; names and fields follow version 1 of the API, which only grows and never changes\n"
            "            meaning.",
            "These pages describe the service as it is; names and fields follow version 1 of the API,\n"
            "            which only grows and never changes meaning.",
            1,
        ),
    ],
    "docs-quickstart.html": [
        (
            "A Levyrail account. Accounts open at launch;\n"
            '              <a href="/early-access">get early access</a> and we will write when yours is ready.',
            f'A Levyrail account: <a href="{APP}">sign up</a> with your email address.',
            1,
        ),
    ],
}


def apply(write: bool) -> list[str]:
    report = []
    for page in sorted(PUB.glob("*.html")):
        s = page.read_text()
        before = s
        s = s.replace(HEADER_OLD, HEADER_NEW)
        s = s.replace(BUTTON_OLD, BUTTON_NEW)
        s = BANNER.sub("", s)
        for old, new, times in PAGES.get(page.name, []):
            found = s.count(old)
            if found != times:
                sys.exit(f"{page.name}: expected {times}× {old[:60]!r}, found {found}")
            s = s.replace(old, new)
        if s != before:
            report.append(page.name)
            if write:
                page.write_text(s)
    return report


if __name__ == "__main__":
    changed = apply("--write" in sys.argv)
    print(f"{len(changed)} pages {'changed' if '--write' in sys.argv else 'would change'}")
