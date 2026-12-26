# Prints the cards of /integrations from integrations.json, the file the home page strip also reads.
# An owner's logo is shown as it is (its rule is in the data file); a "link" makes the logo a link to
# the owner's home page, the one use that owner's rule allows. A "wordmark" (Zapier) is the owner's
# word logo, about 20px high, in the place of the mark and the name; the name stays for screen readers.
# The page holds the printed HTML between <!-- cards:start --> and <!-- cards:end --> (no script at
# run time); infra/test/landing-integrations-page.test.ts checks that it still matches.
import html, json, pathlib, re

d = json.loads((pathlib.Path(__file__).parent / "integrations.json").read_text())
# Our own drawings for names whose owners allow no logo (the same as in "Works with").
ICONS = {
    "REST API": "icon-rest-api.svg",
    "TypeScript": "icon-code.svg",
    "OpenAI Agents": "icon-nodes.svg",
    "Claude Agent SDK": "icon-prompt.svg",
    # Our own drawings, one idea each, none like the owner's mark (no two alike in a section)
    "Shopify": "icon-store.svg",
    "WooCommerce": "icon-cart.svg",
    "Stripe": "icon-card.svg",
    "Slack": "icon-chat.svg",
    "Gmail": "icon-envelope.svg",
    "Webflow": "icon-layout.svg",
    "Mailchimp": "icon-send.svg",
    "Make": "icon-loop.svg",
    "Zapier": "icon-bolt.svg",
    "Base": "icon-link.svg",
    "EU time stamp (eIDAS)": "icon-clock.svg",
    "Solana": "icon-cube.svg",
}
NEUTRAL = "icon-integration.svg"  # every other name without a logo, so every card has a mark
slug = lambda s: re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
out = []
for row in d["rows"]:
    cards = []
    for it in row["items"]:
        name = html.escape(it["name"])
        logo = it.get("logo")
        file = logo["file"] if logo else ICONS.get(it["name"], NEUTRAL)
        mark = f'<img src="/{file}" alt="" width="28" height="28" />'
        if not it.get("wordmark"):
            # Every mark, ours and the owners', sits on the same tile, so our line drawings do not
            # read as gaps beside the owners' solid logos (C12, ops #5 8093137025).
            mark = f'<span class="ints-tile">{mark}</span>'
        link = it.get("link")
        if logo and link:
            # The owner's rule allows its mark only as a link to its project's home page (MCP).
            mark = (
                f'<a class="ints-mark" href="{html.escape(link)}" target="_blank" rel="noopener" '
                f'aria-label="{name} home page (opens {html.escape(link.split("//")[1])} in a new tab)">'
                f"{mark}</a>"
            )
        guide = (
            f'<p class="ints-guide"><a href="{it["guide"]}">{name} guide</a></p>'
            if it.get("guide")
            else ""
        )
        cards.append(
            f'<li class="card ints-card" data-label="{slug(it["label"])}">'
            f'<div class="ints-head{" ints-word" if it.get("wordmark") else ""}">{mark}<h3>{name}</h3>'
            f'<span class="tag ints-tag">{it["label"]}</span></div>'
            f'<p>{html.escape(it["checks"])}</p>{guide}</li>'
        )
    out.append(
        f'<section class="ints-group" id="int-{row["id"]}" aria-labelledby="int-{row["id"]}-h">'
        f'<h2 id="int-{row["id"]}-h">{html.escape(row["title"])}</h2>'
        f'<ul class="ints-grid" role="list">{"".join(cards)}</ul></section>'
    )
shown = [it["name"] for r in d["rows"] for it in r["items"] if it.get("logo")]
if shown:
    names = shown[0] if len(shown) == 1 else ", ".join(shown[:-1]) + " and " + shown[-1]
    out.append(f'<p class="ints-note">{html.escape(names)} are marks of their owners. No endorsement implied.</p>')
print("\n".join(out))
