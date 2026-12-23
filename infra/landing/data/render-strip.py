# Prints the #connect row from integrations.json: the names in "home", in order, without labels
# (labels live on /integrations). The page holds the printed HTML (no script at run time);
# infra/test/landing-integrations-data.test.ts checks that it still matches.
import html, json, pathlib
d = json.loads((pathlib.Path(__file__).parent / "integrations.json").read_text())
items = {it["name"]: it for r in d["rows"] for it in r["items"]}
lis = []
for name in d["home"]:
    logo = items[name].get("logo")
    mark = f'<img src="/{logo["file"]}" alt="" width="20" height="20" />' if logo else ""
    lis.append(f'<li class="strip-item">{mark}<span class="strip-name">{html.escape(name)}</span></li>')
row = "".join(lis)
out = [
    '<div class="strip" role="group" aria-labelledby="strip-home">'
    '<p class="strip-title" id="strip-home">Works with</p>'
    '<div class="strip-view" tabindex="0">'
    f'<ul class="strip-track" role="list">{row}</ul>'
    f'<ul class="strip-track strip-copy" aria-hidden="true">{row}</ul>'
    "</div></div>"
]
if any(items[n].get("logo") for n in d["home"]):
    out.append('<p class="strip-note">Logos belong to their owners. No endorsement implied.</p>')
print("\n".join(out))
