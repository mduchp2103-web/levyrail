# Prints the #connect row from integrations.json: the names in "home", in order, without labels
# (labels live on /integrations). The page holds the printed HTML (no script at run time);
# infra/test/landing-integrations-data.test.ts checks that it still matches.
# A name with a logo (its file, official source and date in the data file) shows the logo. A name
# without one shows an icon of ours, never an imitation of the owner's mark: REST API has no owner
# and gets a drawn { }, the rest the plain neutral icon. "See all" opens the same names, still and
# wrapped, in a <details> (no script).
import html, json, pathlib
d = json.loads((pathlib.Path(__file__).parent / "integrations.json").read_text())
items = {it["name"]: it for r in d["rows"] for it in r["items"]}
ICONS = {"REST API": "icon-rest-api.svg"}
NEUTRAL = "icon-integration.svg"
lis = []
for name in d["home"]:
    logo = items[name].get("logo")
    file = logo["file"] if logo else ICONS.get(name, NEUTRAL)
    mark = f'<img src="/{file}" alt="" width="18" height="18" />'
    lis.append(f'<li class="strip-item">{mark}<span class="strip-name">{html.escape(name)}</span></li>')
row = "".join(lis)
out = [
    '<div class="strip" role="group" aria-labelledby="strip-home">'
    '<p class="strip-title" id="strip-home">Works with</p>'
    '<div class="strip-view" tabindex="0">'
    f'<ul class="strip-track" role="list">{row}</ul>'
    f'<ul class="strip-track strip-copy" aria-hidden="true">{row}</ul>'
    "</div>"
    '<details class="strip-all-d">'
    '<summary><span class="strip-see">See all</span><span class="strip-less">Show less</span></summary>'
    f'<ul class="strip-all" role="list">{row}</ul>'
    "</details></div>"
]
if any(items[n].get("logo") for n in d["home"]):
    out.append('<p class="strip-note">Logos belong to their owners. No endorsement implied.</p>')
print("\n".join(out))
