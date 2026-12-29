# Puts the version of each stylesheet into its link on every page: /styles.css?v=<first 10 hex of
# its SHA-256>, the same for /tokens.css (maintainer's yes, ops #5 8095911316). A deploy that changes
# a stylesheet changes its link, so no cache (the Cloudflare edge, a visitor's browser) serves the
# old file beside the new page. infra/test/landing-asset-version.test.ts checks that every link
# matches its file. Run with --write after any change to styles.css or tokens.css.
import hashlib, pathlib, re, sys

pub = pathlib.Path(__file__).parent.parent / "public"
SHEETS = ("styles.css", "tokens.css")


def version(name):
    return hashlib.sha256((pub / name).read_bytes()).hexdigest()[:10]


def stamp(html):
    for name in SHEETS:
        html = re.sub(
            rf'href="/{re.escape(name)}(\?v=[0-9a-f]+)?"', f'href="/{name}?v={version(name)}"', html
        )
    return html


if __name__ == "__main__":
    changed = []
    for page in sorted(pub.glob("*.html")):
        s = page.read_text()
        new = stamp(s)
        if new != s:
            changed.append(page.name)
            if "--write" in sys.argv:
                page.write_text(new)
    print("\n".join(changed) if changed else "all links match")
    if changed and "--write" not in sys.argv:
        sys.exit(1)
