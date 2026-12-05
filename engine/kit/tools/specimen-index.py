"""Check the searchable family lists in the parts catalog against the specimen pages."""
from collections import Counter
from html.parser import HTMLParser
from pathlib import Path
import sys


class FamilyLinks(HTMLParser):
    def __init__(self):
        super().__init__()
        self.in_family = False
        self.in_row = False
        self.links = Counter()

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "section":
            self.in_family = "group" in attrs.get("class", "").split()
        elif tag == "li" and self.in_family:
            self.in_row = True
        elif tag == "a" and self.in_row:
            self.links[attrs.get("href") or "(missing href)"] += 1

    def handle_endtag(self, tag):
        if tag == "li":
            self.in_row = False
        elif tag == "section":
            self.in_family = self.in_row = False


parts = Path(__file__).resolve().parents[1] / "showcase" / "parts"
catalog = FamilyLinks()
catalog.feed((parts / "index.html").read_text(encoding="utf-8"))
catalog.close()
pages = {p.name for p in parts.glob("*.html") if p.is_file() and p.name != "index.html"}
errors = []
if not catalog.links:
    errors.append("no specimen links in the catalog family lists")
for href, count in catalog.links.items():
    if href not in pages:
        errors.append(f"missing specimen: {href}")
    if count > 1:
        errors.append(f"listed {count} times: {href}")
for name in sorted(pages - catalog.links.keys()):
    errors.append(f"unlisted specimen: {name}")
if errors:
    sys.exit("\n".join(errors))
print(f"Parts catalog covers all {len(pages)} specimen pages")
