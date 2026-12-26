---
"@nanocollective/nanocoder": patch
---

Voice mode no longer drops the underscores from names such as `get_user_name` or `MAX_RETRY_COUNT` before reading a reply aloud, and no longer removes the asterisks from plain arithmetic such as `2 * 3 * 4`. Underscores and asterisks are only removed where they mark bold or italic text.
