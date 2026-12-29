---
"@nanocollective/nanocoder": patch
---

Two Nanocoder windows, or two `nanocoder run --continue`, on the same session no longer erase each other's messages. Closing an idle window leaves the session as it is, a window with new turns of its own continues in a forked session and says so, and overlapping runs add their turns one after the other.
