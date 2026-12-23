# Prints the cards of /integrations from integrations.json, the file the home page strip also reads.
# The page holds the printed HTML between <!-- cards:start --> and <!-- cards:end --> (no script at
# run time); infra/test/landing-integrations-page.test.ts checks that it still matches.
import html, json, pathlib, re

d = json.loads((pathlib.Path(__file__).parent / "integrations.json").read_text())
slug = lambda s: re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
out = []
for row in d["rows"]:
    cards = []
    for it in row["items"]:
        name = html.escape(it["name"])
        logo = it.get("logo")
        mark = f'<img src="/{logo["file"]}" alt="" width="28" height="28" />' if logo else ""
        guide = (
            f'<p class="ints-guide"><a href="{it["guide"]}">{name} guide</a></p>'
            if it.get("guide")
            else ""
        )
        cards.append(
            f'<li class="card ints-card" data-label="{slug(it["label"])}">'
            f'<div class="ints-head">{mark}<h3>{name}</h3>'
            f'<span class="tag ints-tag">{it["label"]}</span></div>'
            f'<p>{html.escape(it["checks"])}</p>{guide}</li>'
        )
    out.append(
        f'<section class="ints-group" id="int-{row["id"]}" aria-labelledby="int-{row["id"]}-h">'
        f'<h2 id="int-{row["id"]}-h">{html.escape(row["title"])}</h2>'
        f'<ul class="ints-grid" role="list">{"".join(cards)}</ul></section>'
    )
if any(it.get("logo") for r in d["rows"] for it in r["items"]):
    out.append('<p class="ints-note">Logos belong to their owners. No endorsement implied.</p>')
print("\n".join(out))
