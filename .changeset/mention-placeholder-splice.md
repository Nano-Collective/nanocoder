---
"@nanocollective/nanocoder": patch
---

Adding a second `@` file or resource mention no longer corrupts an earlier one that shares its prefix (for example `@app.ts` after `[@app.tsx]`), which left the first file out of the prompt. Closes #2472.
