# Design system → Collateral Studio library

Converts the Branded Asset Creator's pitch deck, proposal and one-pager components into editable library pages and templates.

1. Render each component (React, `pages.json`) at its true size with the design system's own CSS, fonts and images.
2. Walk the rendered page and turn text, boxes, borders, gradients, overlays and images into editor elements (`convert.cjs`). Placeholder chips become plain text. Small mask-drawn icons are captured as images. Purely decorative backdrops become one locked background image.
3. Compare each converted page with the original side by side (`compare.cjs`).
4. Build `library` records (pages and templates) and lock brand elements (`build_lib.py`).
5. Write the records to the app's database (`library` collection, admin-only writes) and upload decor images and design-system images to the app's asset store (`blobmap.json` maps design-system asset ids to the app's copies).

Inputs (not committed): the design system's `project/` files, its fonts, and its images, fetched with the Artifact tool. Paths in the scripts point at the working folder used on 2 December 2026.
