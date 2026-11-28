"""Builds the bundled font subsets in src/client/fonts/.

Usage:  python3 scripts/fonts/subset.py <dir with baloo2.ttf and huninn.ttf>
Needs:  pip install fonttools brotli

See scripts/fonts/README.md for where the source fonts come from. Re-run this
whenever new Chinese text is added; `bun run build` refuses to build when a
character used in src/ is missing from src/client/fonts/charset.txt.
"""

import pathlib
import sys

from fontTools import subset
from fontTools.ttLib import TTFont

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = ROOT / "src" / "client" / "fonts"
SOURCES = [*(ROOT / "src" / "client").rglob("*"), *(ROOT / "src" / "shared").rglob("*")]

# Always available, whatever the UI text says today.
EXTRA = "，。、；：？！「」『』（）《》〈〉…—～·★☆♪→←↑↓○●"


def is_cjk(ch: str) -> bool:
    c = ord(ch)
    return 0x3000 <= c <= 0x303F or 0x4E00 <= c <= 0x9FFF or 0xFF00 <= c <= 0xFFEF


def collect_cjk() -> str:
    chars = set(EXTRA)
    for path in SOURCES:
        if path.suffix in {".ts", ".html", ".css"}:
            chars.update(ch for ch in path.read_text(encoding="utf-8") if is_cjk(ch))
    return "".join(sorted(chars))


def rename(font: TTFont, family: str) -> None:
    """OFL: a modified font must not keep a Reserved Font Name."""
    postscript = family.replace(" ", "")
    names = {1: family, 3: f"{postscript};subset", 4: family, 6: postscript, 16: family}
    table = font["name"]
    for record in list(table.names):
        if record.nameID in (16, 17, 21, 22, 25):
            table.removeNames(nameID=record.nameID)
    for name_id, value in names.items():
        table.setName(value, name_id, 3, 1, 0x409)
        table.setName(value, name_id, 1, 0, 0)


def build(src: pathlib.Path, dest: str, family: str, text: str) -> None:
    options = subset.Options()
    options.flavor = "woff2"
    options.layout_features = ["*"]
    options.name_IDs = ["*"]
    options.notdef_outline = True
    font = TTFont(src)
    subsetter = subset.Subsetter(options)
    subsetter.populate(text=text)
    subsetter.subset(font)
    rename(font, family)
    font.flavor = "woff2"
    font.save(OUT / dest)
    print(f"{dest}: {(OUT / dest).stat().st_size // 1024} KB")


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    fonts = pathlib.Path(sys.argv[1])
    latin = "".join(chr(c) for c in range(0x20, 0x7F)) + "".join(chr(c) for c in range(0xA0, 0x100))
    latin += "‐‑‒–—―‘’‚‛“”„‟†‡•…‰′″‹›←↑→↓"
    build(fonts / "baloo2.ttf", "party-rush-latin.woff2", "Party Rush Latin", latin)
    cjk = collect_cjk()
    build(fonts / "huninn.ttf", "party-rush-rounded.woff2", "Party Rush Rounded", cjk)
    (OUT / "charset.txt").write_text(cjk, encoding="utf-8")
    print(f"charset.txt: {len(cjk)} characters")


if __name__ == "__main__":
    main()
