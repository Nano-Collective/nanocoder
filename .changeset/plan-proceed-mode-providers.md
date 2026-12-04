---
'@nanocollective/nanocoder': patch
---

Approving a plan in Plan Mode now switches to the model configured for normal mode via `nanocoder.modeProviders`, the same as pressing Shift+Tab. Before, the mode changed but the current model stayed, so the plan was implemented by the plan-mode model — typically the cheap planner rather than the model intended to do the work. Closes #2508.
