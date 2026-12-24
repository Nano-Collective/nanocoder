---
"@nanocollective/nanocoder": minor
---

Added a `today` range to `/stats` (`/stats today` or ←/→ in the card) showing session, prompt, token, cost, and provider/model totals since local midnight across sessions. Seven days remains the default, a quiet day shows the empty state, and the single-day view omits the cumulative trend chart. Closes #2854.
