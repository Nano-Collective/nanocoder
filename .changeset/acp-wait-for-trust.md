---
"@nanocollective/nanocoder": patch
---

`nanocoder --acp --wait-for-trust` stays running in a folder that is not trusted yet, instead of exiting with code 3. It loads nothing from the folder (including its `.env`) until the folder is trusted, and refuses sessions with the trust-required error until then, so a client that stays connected can grant trust with `_nanocoder/trust/grant` and open a session without restarting Nanocoder. Without the flag nothing changes. Closes #2563.
