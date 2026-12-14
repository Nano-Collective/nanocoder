---
"@nanocollective/nanocoder": patch
---

Fix the VS Code extension rendering raw HTML from assistant replies, thoughts and your own messages. HTML tags in chat text are now shown as text instead of being turned into live elements, markdown images are shown as links rather than loaded, and only web, email and relative links are kept clickable. The chat panel also no longer allows remote images, so a reply cannot load a tracking pixel. Closes #1727.
