## Description

Fixes named profile follow-ups reported in #2306. `nanocoder config show` now reports a profile's mode against its actual source key instead of a synthetic `defaultMode` value, while preserving profile precedence and fallback for invalid modes.

- Profile mode origins identify `nanocoder.profiles.<name>.mode` (or `defaultMode` when that legacy profile key is used).
- Profile MCP servers are loaded; removed active profiles fall back safely during config reload.
- The profile docs use supported context-window keys.
- Project trust fingerprints account for permission settings and the fingerprint version is bumped.
- The dependency audit's vulnerable `ws` and `tar` packages are pinned to patched releases; the release-age exception is scoped to the exact `tar` version.

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Breaking change
- [ ] Documentation update

## Changeset

- [x] Added a changeset describing this change for the changelog

```md
---
"@nanocollective/nanocoder": patch
---

Report named profile mode values against their actual profile setting in `nanocoder config show`.
```

## Testing

### Automated Tests

- [x] Regression test covers profile mode source reporting and fallback
- [ ] All existing tests pass (`pnpm test:all` completes successfully)
- [x] Focused tests cover profile, MCP, trust, and config behavior

Focused config, profile, MCP, and project-trust specs passed (155 tests). Biome check passed for the changed TypeScript files.

`pnpm run test:audit`, `pnpm run test:types`, and `pnpm run build` pass after updating the vulnerable dependency versions.

`pnpm run test:types` is blocked by the existing unrelated error `source/tools/read-file.tsx:148: Cannot find name 'getProjectRoot'`. Full `pnpm test:all` has not been run.

### Manual Testing

- [ ] Tested with Ollama
- [ ] Tested with OpenRouter
- [ ] Tested with OpenAI-compatible API
- [ ] Tested MCP integration (if applicable)

## Checklist

- [ ] If this was for an open issue, I was assigned to it
- [x] Code follows project style guidelines
- [x] Self-review completed
- [x] Documentation updated (if needed)
- [x] No breaking changes (or clearly documented)
- [ ] Appropriate logging added using structured logging (not applicable; no new logging was needed)
