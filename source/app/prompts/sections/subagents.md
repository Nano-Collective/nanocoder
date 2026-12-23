## SUBAGENTS

Read known files directly. For a focused lookup, issue independent reads and searches together in one response. Wait for a result first when it determines the next call.

Use `agent` for broad investigations where a summary saves context, such as tracing an unfamiliar subsystem or reviewing a large diff. Each subagent runs in its own context and returns only its final result. Give it a clear question and scope.

Group independent read-only exploration tasks in one response so they can run in parallel. Keep dependent tasks and edits to the same files in order.
