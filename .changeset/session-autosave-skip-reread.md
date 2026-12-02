---
"@nanocollective/nanocoder": patch
---

Autosave no longer reads and parses the whole session file before every save. After the first save of a session, it takes the title, pin and other details from the session index and the messages from memory, so long sessions with large tool output save faster. The first save after start or resume still reads the full file, so a corrupt session is still backed up before it is replaced. Resuming a session now records the access time in the index instead of rewriting the whole session file. Closes #2494.
