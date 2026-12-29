---
"@nanocollective/nanocoder": patch
---

`search_file_contents` returns matches on lines that are not valid UTF-8, such as Latin-1 text, instead of dropping them, and a file-name `include` such as `*.ts` no longer returns files hidden by a nested `.gitignore`.
