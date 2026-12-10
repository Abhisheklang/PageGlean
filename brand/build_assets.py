#!/usr/bin/env python3
"""Builds the PageGlean brand assets from the chosen mark, "The Pick".

The mark was chosen by the project owner on 2026-12-08 from a sheet
of drawn options: four corner brackets in ink, closing on one amber
dot at the centre. The geometry is fixed and lives here as SVG path
data, copied from the chosen drawing without change: brackets at
stroke width 6 in a 100 by 100 viewBox, the dot at radius 9. The two
heavier small-size masters from the same drawing (width 7 and dot
radius 10 for 32 pixels, width 9 and dot radius 12 for 16 pixels)
become the favicon weights. No generated art is involved at any
step; the PNG files are rasterisations of these exact SVG paths,
rendered with the repo's Playwright Chromium.

Run with the workspace Playwright Python:
  PLAYWRIGHT_BROWSERS_PATH=~/workspace/tools/pw-browsers \
    ~/workspace/tools/pwenv/bin/python brand/build_assets.py

Outputs (all in this directory unless noted):
  logo-mark.svg, logo-mark-dark.svg, logo-mark-mono.svg,
  logo-mark-small.svg (the 32-pixel weight), logo-mark-tiny.svg
  (the 16-pixel weight), logo-lockup.svg, logo-lockup-dark.svg,
  favicon.svg, favicon-16x16.png, favicon-32x32.png,
  apple-touch-icon.png, icon-192.png, icon-512.png,
  social-preview.png (1280x640, from social-preview.html),
  and the playground copies in ../public/: favicon.svg,
  favicon-32x32.png, apple-touch-icon.png, logo.svg and
  logo-dark.svg. The 16-pixel favicon and the 192 and 512 icons
  stay in this directory only; the playground does not use them.
"""

import base64
import pathlib

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
PUBLIC = HERE.parent / "public"

INK = "#171310"        # the brackets
AMBER = "#9A6B1E"      # the grain dot
PAPER = "#FAFAF7"
PAPER_ON_DARK = "#F5F2EA"  # the brackets lightened for dark grounds

# The Pick: four corner brackets, one per corner, each an L drawn
# from its outer end to the corner and out again. The paths are the
# chosen drawing's own, unchanged.
BRACKET_PATHS = [
    "M14 34 V14 H34",
    "M66 14 H86 V34",
    "M86 66 V86 H66",
    "M34 86 H14 V66",
]


def mark_svg(bracket_color, dot_color, *, weight=6, dot_r=9):
    paths = "\n    ".join(f'<path d="{d}"/>' for d in BRACKET_PATHS)
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" role="img" '
        'aria-label="PageGlean mark">\n'
        f'  <g fill="none" stroke="{bracket_color}" stroke-width="{weight}" '
        'stroke-linecap="round">\n'
        f"    {paths}\n"
        "  </g>\n"
        f'  <circle cx="50" cy="50" r="{dot_r}" fill="{dot_color}"/>\n'
        "</svg>\n"
    )


def lockup_svg(bracket_color, dot_color, text_color):
    mark = mark_svg(bracket_color, dot_color)
    # The mark's inner SVG, inlined so the lockup is one file.
    inner = mark[mark.index(">") + 1 : mark.rindex("</svg>")].strip()
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 340 100" role="img" '
        'aria-label="PageGlean">\n'
        f"  <g>{inner}</g>\n"
        f'  <text x="120" y="63" font-family="Arial, Helvetica, sans-serif" '
        f'font-size="38" font-weight="600" letter-spacing="-0.5" '
        f'fill="{text_color}">PageGlean</text>\n'
        "</svg>\n"
    )


def write(name, content):
    (HERE / name).write_text(content, encoding="utf-8")
    print("wrote", name)


def main():
    write("logo-mark.svg", mark_svg(INK, AMBER))
    write("logo-mark-dark.svg", mark_svg(PAPER_ON_DARK, AMBER))
    write("logo-mark-mono.svg", mark_svg(INK, INK))
    write("logo-mark-small.svg", mark_svg(INK, AMBER, weight=7, dot_r=10))
    write("logo-mark-tiny.svg", mark_svg(INK, AMBER, weight=9, dot_r=12))
    write("logo-lockup.svg", lockup_svg(INK, AMBER, INK))
    write("logo-lockup-dark.svg", lockup_svg(PAPER_ON_DARK, AMBER, PAPER_ON_DARK))
    # The favicon is the small master: same drawing, heavier strokes.
    write("favicon.svg", mark_svg(INK, AMBER, weight=7, dot_r=10))

    def uri(name):
        return "data:image/svg+xml;base64," + base64.b64encode(
            (HERE / name).read_bytes()
        ).decode()

    small_uri = uri("logo-mark-small.svg")
    tiny_uri = uri("logo-mark-tiny.svg")
    mark_uri = uri("logo-mark.svg")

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

        # The body margin is zeroed: at these sizes the default 8px
        # margin would shrink the mark to nothing (at 16 pixels wide
        # it left no room at all) and push it into a corner.
        img = (
            '<body style="margin:0">'
            '<img src="%s" style="width:100vw;height:100vh;display:block"></body>'
        )
        shot(img % tiny_uri, 16, HERE / "favicon-16x16.png")
        shot(img % small_uri, 32, HERE / "favicon-32x32.png")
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
    (PUBLIC / "logo-dark.svg").write_bytes((HERE / "logo-mark-dark.svg").read_bytes())
    print("copied the playground favicon set and logo into public/")


if __name__ == "__main__":
    main()
