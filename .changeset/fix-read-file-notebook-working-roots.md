---
"@nanocollective/nanocoder": patch
---

Use `getWorkingRoots()` instead of the unimported `getProjectRoot()` in `read_file`'s `.ipynb` notebook path, fixing both the TypeScript build error (`TS2304`) and runtime `ReferenceError` when reading notebooks (including across additional working directories).
