# Prints the #connect logo strip from integrations.json. The page holds the printed HTML (no
# script at run time); infra/test/landing-integrations-data.test.ts checks that it still matches.
import html, json, pathlib, re
d = json.loads((pathlib.Path(__file__).parent / "integrations.json").read_text())
slug = lambda s: re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
out = []
for row in d["rows"]:
    items = []
    for it in row["items"]:
        name = html.escape(it["name"])
        logo = it.get("logo")
        mark = (f'<img src="/{logo["file"]}" alt="" width="20" height="20" />' if logo else "")
        items.append(
            f'<li class="strip-item" data-label="{slug(it["label"])}">{mark}'
            f'<span class="strip-name">{name}</span> <span class="strip-tag">{it["label"]}</span></li>'
        )
    lis = "".join(items)
    out.append(
        f'<div class="strip" role="group" aria-labelledby="strip-{row["id"]}">'
        f'<p class="strip-title" id="strip-{row["id"]}">{html.escape(row["title"])}</p>'
        f'<div class="strip-view" tabindex="0">'
        f'<ul class="strip-track" role="list">{lis}</ul>'
        f'<ul class="strip-track strip-copy" aria-hidden="true">{lis}</ul>'
        f"</div></div>"
    )
if any(it.get("logo") for r in d["rows"] for it in r["items"]):
    out.append('<p class="strip-note">Logos belong to their owners. No endorsement implied.</p>')
print("\n".join(out))
