---
"@nanocollective/nanocoder": patch
---

Fix the VS Code extension mixing two conversations when you open a session from History while a reply is still streaming. The running turn is now cancelled, and the switch waits for it to stop (for up to a few seconds) before loading the other session, so its tokens and its "cancelled" footer no longer land in the resumed transcript and your next message no longer waits behind it. A message sent while the other session is loading is turned away with a warning instead of running in the session you left. Late updates from that session are dropped. Closes #1717.
