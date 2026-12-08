#!/usr/bin/env python3
"""Builds the PageGlean brand assets from the hand-drawn mark.

The mark is drawn here as SVG path data, written by hand for this
project: a page outline with a folded top-right corner, and inside
it a grain stalk (a stem with three pairs of grain strokes), for
gleaning: gathering the grain and leaving the chaff. No generated
art is involved at any step; the PNG files are rasterisations of
these exact SVG paths, rendered with the repo's Playwright Chromium.

Run with the workspace Playwright Python:
  PLAYWRIGHT_BROWSERS_PATH=~/workspace/tools/pw-browsers \
    ~/workspace/tools/pwenv/bin/python brand/build_assets.py

Outputs (all in this directory unless noted):
  logo-mark.svg, logo-mark-dark.svg, logo-mark-mono.svg,
  logo-mark-small.svg (bolder strokes, for the favicon sizes),
  logo-lockup.svg, logo-lockup-dark.svg,
  favicon.svg, favicon-16x16.png, favicon-32x32.png,
  apple-touch-icon.png, icon-192.png, icon-512.png,
  social-preview.png (1280x640, from social-preview.html),
  and the playground copies in ../public/: favicon.svg,
  favicon-32x32.png, apple-touch-icon.png, logo.svg.
"""

import base64
import pathlib

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
PUBLIC = HERE.parent / "public"

TEAL = "#0F766E"       # deep teal, the page
TEAL_DARK = "#5EC8BC"  # the same lane, lightened for dark grounds
AMBER = "#B45309"      # dry amber, the grain
AMBER_DARK = "#E3A008"  # the same lane, lightened for dark grounds
PAPER = "#FAFAF7"
INK = "#171310"

# The page: a rectangle with rounded corners, its top-right corner
# cut on the diagonal where the fold sits. The flap is the triangle
# under that diagonal.
PAGE_PATH = (
    "M18 6 H41 L50 15 V54 a4 4 0 0 1 -4 4 H18 a4 4 0 0 1 -4 -4 "
    "V10 a4 4 0 0 1 4 -4 Z"
)
FLAP_PATH = "M41 6 L50 15 H41 Z"

# The grain stalk: one stem, a grain leaf pointing straight up from
# its top, and three pairs of grain leaves angled up and out. Each
# leaf is a filled lens: out from the stem to its tip along the top
# edge, back to the stem along the lower edge. Filled shapes, not
# strokes, so the stalk still reads at favicon sizes. In the small
# master the two lower pairs remain and the page stroke is heavier.
STEM_PATH = "M32 50 V20"
TOP_LEAF_PATH = "M32 22 C 28.5 17, 28.5 11, 32 6.5 C 35.5 11, 35.5 17, 32 22 Z"


def leaf_pair(attach, tip_x, tip_y):
    """One pair of grain leaves attached to the stem at y=attach,
    their tips at (tip_x, tip_y) on the left and mirrored right."""
    left = (
        f"M32 {attach} C 27 {attach - 2}, 25 {attach - 8}, {tip_x} {tip_y} "
        f"C 28 {tip_y + 1}, 31 {attach - 6}, 32 {attach} Z"
    )
    right = (
        f"M32 {attach} C 37 {attach - 2}, 39 {attach - 8}, {64 - tip_x} {tip_y} "
        f"C 36 {tip_y + 1}, 33 {attach - 6}, 32 {attach} Z"
    )
    return [left, right]


GRAIN_PATHS = [
    TOP_LEAF_PATH,
    *leaf_pair(29, 24, 17),
    *leaf_pair(37, 23, 25),
    *leaf_pair(45, 24, 33),
]
GRAIN_PATHS_SMALL = [
    TOP_LEAF_PATH,
    *leaf_pair(31, 24, 19),
    *leaf_pair(42, 23, 30),
]


def mark_svg(page_color, grain_color, *, small=False, fill="none"):
    page_width = 5 if small else 3.5
    stem_width = 4 if small else 3
    grains = GRAIN_PATHS_SMALL if small else GRAIN_PATHS
    grain = "\n    ".join(
        f'<path d="{d}" fill="{grain_color}"/>' for d in grains
    )
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" '
        'aria-label="PageGlean mark">\n'
        f'  <path d="{PAGE_PATH}" fill="{fill}" stroke="{page_color}" '
        f'stroke-width="{page_width}" stroke-linejoin="round"/>\n'
        f'  <path d="{FLAP_PATH}" fill="{grain_color}"/>\n'
        f'    <path d="{STEM_PATH}" fill="none" stroke="{grain_color}" '
        f'stroke-width="{stem_width}" stroke-linecap="round"/>\n'
        f"    {grain}\n"
        "</svg>\n"
    )


def lockup_svg(page_color, grain_color, text_color):
    mark = mark_svg(page_color, grain_color)
    # The mark's inner SVG, inlined so the lockup is one file.
    inner = mark[mark.index(">") + 1 : mark.rindex("</svg>")].strip()
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 64" role="img" '
        'aria-label="PageGlean">\n'
        f'  <g>{inner}</g>\n'
        f'  <text x="78" y="42" font-family="Arial, Helvetica, sans-serif" '
        f'font-size="30" font-weight="600" letter-spacing="-0.5" '
        f'fill="{text_color}">PageGlean</text>\n'
        "</svg>\n"
    )


def write(name, content):
    (HERE / name).write_text(content, encoding="utf-8")
    print("wrote", name)


def main():
    write("logo-mark.svg", mark_svg(TEAL, AMBER, fill=PAPER))
    write("logo-mark-dark.svg", mark_svg(TEAL_DARK, AMBER_DARK))
    write("logo-mark-mono.svg", mark_svg(INK, INK))
    write("logo-mark-small.svg", mark_svg(TEAL, AMBER, small=True, fill=PAPER))
    write("logo-lockup.svg", lockup_svg(TEAL, AMBER, INK))
    write("logo-lockup-dark.svg", lockup_svg(TEAL_DARK, AMBER_DARK, "#F5F2EA"))
    # The favicon is the small master: same drawing, heavier strokes.
    write("favicon.svg", mark_svg(TEAL, AMBER, small=True, fill=PAPER))

    small_uri = "data:image/svg+xml;base64," + base64.b64encode(
        (HERE / "logo-mark-small.svg").read_bytes()
    ).decode()
    mark_uri = "data:image/svg+xml;base64," + base64.b64encode(
        (HERE / "logo-mark.svg").read_bytes()
    ).decode()

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page()

        def shot(html, size, out, background=None):
            page.set_viewport_size({"width": size, "height": size})
            page.set_content(html)
            page.screenshot(
                path=str(out),
                omit_background=background is None,
            )
            print("wrote", out.name)

        img = (
            '<img src="%s" style="width:100%%;height:100%%;display:block">' % small_uri
        )
        shot(img, 16, HERE / "favicon-16x16.png")
        shot(img, 32, HERE / "favicon-32x32.png")
        # Touch and app icons sit on the paper ground, the mark at
        # four fifths of the tile.
        tiled = (
            '<body style="margin:0;background:%s;display:flex;'
            'align-items:center;justify-content:center;height:100vh">'
            '<img src="%s" style="width:80%%;height:80%%"></body>'
            % (PAPER, mark_uri)
        )
        shot(tiled, 180, HERE / "apple-touch-icon.png", background=PAPER)
        shot(tiled, 192, HERE / "icon-192.png", background=PAPER)
        shot(tiled, 512, HERE / "icon-512.png", background=PAPER)

        # The GitHub social preview: 1280x640, built by
        # social-preview.html with the mark and the description.
        page.set_viewport_size({"width": 1280, "height": 640})
        page.goto((HERE / "social-preview.html").as_uri())
        page.screenshot(path=str(HERE / "social-preview.png"))
        print("wrote social-preview.png")
        browser.close()

    # Playground copies.
    (PUBLIC / "favicon.svg").write_bytes((HERE / "favicon.svg").read_bytes())
    (PUBLIC / "favicon-32x32.png").write_bytes((HERE / "favicon-32x32.png").read_bytes())
    (PUBLIC / "apple-touch-icon.png").write_bytes(
        (HERE / "apple-touch-icon.png").read_bytes()
    )
    (PUBLIC / "logo.svg").write_bytes((HERE / "logo-mark.svg").read_bytes())
    print("copied the playground favicon set and logo into public/")


if __name__ == "__main__":
    main()
