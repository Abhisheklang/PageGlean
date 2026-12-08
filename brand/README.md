# PageGlean brand assets

The mark is a page with a folded corner and a grain stalk inside it: gleaning means gathering the grain and leaving the chaff, which is what the tool does to a web page. It is drawn as vector paths in `build_assets.py` (the path data at the top of that file is the drawing), and every file here is generated from those paths by that script. There is no generated art in this directory.

## Files

- `logo-mark.svg`: the mark on light grounds, deep teal `#0F766E` and dry amber `#B45309` on the paper colour.
- `logo-mark-dark.svg`: the mark on dark grounds, the same two lanes lightened (`#5EC8BC` and `#E3A008`).
- `logo-mark-mono.svg`: the mark in one colour, for single-colour printing and stamps.
- `logo-mark-small.svg`: the small-size master, the same drawing with heavier strokes and two grain pairs instead of three, so it stays readable at favicon sizes. The favicon files are rendered from it.
- `logo-lockup.svg` and `logo-lockup-dark.svg`: the mark beside the wordmark, set in a plain sans (Arial, Helvetica, sans-serif) at one weight.
- `favicon.svg`, `favicon-16x16.png`, `favicon-32x32.png`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`: the favicon set, rasterised from the SVG masters.
- `social-preview.png`: the GitHub social preview image, 1280 by 640, rendered from `social-preview.html`. It still has to be set on the repository: GitHub takes it only through the repository's Settings page, under Social preview.
- `build_assets.py`: the generator. It also copies the favicon set and the mark into `public/`, where the playground serves them.

## Rules

- Use the light master on light grounds and the dark master on dark grounds; do not recolour the mark, stretch it, or put it on a busy background.
- Minimum size: 16 pixels for the small master, 24 pixels for the regular mark. Below that, use the favicon files.
- Give the mark clear space around it of at least the fold's width on every side.
- The wordmark is the project name in the plain sans above, weight 600, no effects. Do not set it in a serif or a display face.
