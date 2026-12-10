# PageGlean brand assets

The mark is "The Pick": four corner brackets closing on one amber grain dot, for picking the exact part of a page worth keeping. The project owner chose it on 2026-12-08 from a sheet of drawn options, after the first mark (a page with a grain stalk) was set aside. It is drawn as vector paths in `build_assets.py` (the path data at the top of that file is the drawing, copied from the chosen option without change), and every file here is generated from those paths by that script. There is no generated art in this directory.

## Files

- `logo-mark.svg`: the mark on light grounds, ink `#171310` brackets and an amber `#9A6B1E` dot, stroke width 6 in a 100 by 100 viewBox.
- `logo-mark-dark.svg`: the mark on dark grounds, the brackets lightened to `#F5F2EA` so they read on a dark ground; the dot keeps its amber.
- `logo-mark-mono.svg`: the mark in one colour, for single-colour printing and stamps.
- `logo-mark-small.svg`: the small-size master for 32 pixels, the same drawing at stroke width 7 with the dot at radius 10. The favicon SVG is this master.
- `logo-mark-tiny.svg`: the small-size master for 16 pixels, stroke width 9 and the dot at radius 12, so the brackets and the dot both survive at favicon size.
- `logo-lockup.svg` and `logo-lockup-dark.svg`: the mark beside the wordmark, set in a plain sans (Arial, Helvetica, sans-serif) at one weight.
- `favicon.svg`, `favicon-16x16.png`, `favicon-32x32.png`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`: the favicon set, rasterised from the SVG masters.
- `social-preview.png`: the GitHub social preview image, 1280 by 640, rendered from `social-preview.html`. It still has to be set on the repository: GitHub takes it only through the repository's Settings page, under Social preview.
- `build_assets.py`: the generator. It also copies five files into `public/`, where the playground serves them: `favicon.svg`, `favicon-32x32.png`, `apple-touch-icon.png`, `logo.svg` and `logo-dark.svg`. The rest of the set stays in this directory.

## Rules

- Use the light master on light grounds and the dark master on dark grounds; do not recolour the mark, stretch it, or put it on a busy background.
- Minimum size: 16 pixels for the tiny master, 24 pixels for the regular mark. Below that, use the favicon files.
- Give the mark clear space around it of at least one bracket's length on every side.
- The wordmark is the project name in the plain sans above, weight 600, no effects. Do not set it in a serif or a display face.
