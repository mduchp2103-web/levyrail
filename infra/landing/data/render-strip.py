# Prints the #connect row from integrations.json: the names in "home", in order, without labels
# (labels live on /integrations). The page holds the printed HTML (no script at run time);
# infra/test/landing-integrations-data.test.ts checks that it still matches.
# A name with a logo (its file, the owner's page, the rule read and the date in the data file) shows the
# owner's file as it is. A name without one shows a drawing of ours that does not resemble the owner's
# mark (a name with no drawing gets the plain neutral icon). The logo is 18px high; a wide one is
# at most 28px wide. A name with a "link" (MCP: its project's home page, the owner's rule for its logo)
# is a link in the row and in the "See all" list; the copy that scrolls is hidden from everyone and out of
# the tab order. "See all" opens the same names, still and wrapped, in a <details> (no script).
import html, json, pathlib, re, struct
d = json.loads((pathlib.Path(__file__).parent / "integrations.json").read_text())
items = {it["name"]: it for r in d["rows"] for it in r["items"]}
ICONS = {
    "REST API": "icon-rest-api.svg",
    "TypeScript": "icon-code.svg",
    "OpenAI Agents": "icon-nodes.svg",
    "Claude Agent SDK": "icon-prompt.svg",
}
NEUTRAL = "icon-integration.svg"
PUBLIC = pathlib.Path(__file__).parent.parent / "public"


def size(file):
    """The width and height the image is drawn at: 18px high; at most 28px wide."""
    raw = (PUBLIC / file).read_bytes()
    if file.endswith(".png"):
        w, h = struct.unpack(">II", raw[16:24])
    else:
        text = raw.decode()
        box = re.search(r'viewBox="[-\d.]+[ ,]+[-\d.]+[ ,]+([\d.]+)[ ,]+([\d.]+)"', text)
        w, h = (float(box.group(1)), float(box.group(2))) if box else (1, 1)
    if w / h > 28 / 18:
        return 28, max(1, round(28 * h / w))
    return max(1, round(18 * w / h)), 18


def build(copy):
    lis = []
    for name in d["home"]:
        logo = items[name].get("logo")
        file = logo["file"] if logo else ICONS.get(name, NEUTRAL)
        w, h = size(file)
        mark = f'<img src="/{file}" alt="" width="{w}" height="{h}" />'
        label = html.escape(name)
        link = items[name].get("link")
        if link and not copy:
            label = (
                f'<a class="strip-link" href="{html.escape(link)}" target="_blank" rel="noopener" '
                f'aria-label="{label} (opens {html.escape(link.split("//")[1])} in a new tab)">{label}</a>'
            )
        elif link:
            label = f'<a class="strip-link" href="{html.escape(link)}" tabindex="-1">{label}</a>'
        lis.append(f'<li class="strip-item">{mark}<span class="strip-name">{label}</span></li>')
    return "".join(lis)


row = build(False)
row_copy = build(True)
out = [
    '<div class="strip" role="group" aria-labelledby="strip-home">'
    '<p class="strip-title" id="strip-home">Works with</p>'
    '<div class="strip-view" tabindex="0">'
    f'<ul class="strip-track" role="list">{row}</ul>'
    f'<ul class="strip-track strip-copy" aria-hidden="true">{row_copy}</ul>'
    "</div>"
    '<details class="strip-all-d">'
    '<summary><span class="strip-see">See all</span><span class="strip-less">Show less</span></summary>'
    f'<ul class="strip-all" role="list">{row}</ul>'
    "</details></div>"
]
shown = [n for n in d["home"] if items[n].get("logo")]
if shown:
    names = shown[0] if len(shown) == 1 else ", ".join(shown[:-1]) + " and " + shown[-1]
    out.append(f'<p class="strip-note">{html.escape(names)} are marks of their owners. No endorsement implied.</p>')
print("\n".join(out))
