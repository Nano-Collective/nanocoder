---
"@nanocollective/nanocoder": patch
---

Fix schedule list formatting for cron expressions using `#`, `L`, `W`, or `?` in the day-of-month or weekday fields (for example, `0 9 * * 1#2` previously rendered as `1#2 at 9:00`); they now display the raw expression instead.
