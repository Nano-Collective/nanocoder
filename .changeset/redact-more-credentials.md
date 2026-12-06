---
"@nanocollective/nanocoder": patch
---

`redactSecrets`, the pass over text the CI investigator, the PR reviewer and `/share` post publicly, now masks ten more credential shapes: `Authorization: Bearer` tokens, npm and Hugging Face tokens, AWS secret access keys written next to their name, Azure storage `AccountKey`, the password in a `scheme://user:password@host` URL, Twilio `SK` SIDs and SendGrid `SG.` keys. Environment variables whose names contain `PASS`, `PWD`, `CREDENTIAL` or `AUTH` are masked too, so `DB_PASS` no longer passes through. Closes #2328.
