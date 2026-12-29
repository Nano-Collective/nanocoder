---
"@nanocollective/nanocoder": patch
---

`redactSecrets`, the pass over text the CI investigator, the PR reviewer and `/share` post publicly, now masks ten more credential shapes: `Authorization: Bearer` tokens, npm and Hugging Face tokens, AWS secret access keys written next to their name, Azure storage `AccountKey`, the password in a `scheme://user:password@host` URL, Twilio `SK` SIDs and SendGrid `SG.` keys. Environment variables named like `DB_PASS`, `MYSQL_PWD`, `NPM_AUTH` or `AWS_CREDENTIALS` are masked too, while `PWD` itself stays readable. Closes #2328.
