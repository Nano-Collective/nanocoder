---
"@nanocollective/nanocoder": patch
---

Replace `@nanocollective/get-md` with a built-in HTML/PDF/DOCX converter so npm installs no longer pull `domutils` 3.x or `parse5` 7.x, closing the advisories reported in #2860.
