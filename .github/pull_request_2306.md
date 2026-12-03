# Fix named profile follow-ups

## Summary

- Report profile mode values in `nanocoder config show` against their actual `nanocoder.profiles.<name>.mode` source instead of a synthetic `defaultMode` field.
- Preserve correct profile precedence and fallback when a profile mode is invalid.
- Confirm profile MCP servers load, removed active profiles fall back safely, docs use supported context-window keys, and trust fingerprints account for permission settings.

## Validation

- Focused config, profile, MCP, and project-trust tests: **155 passed**.
- Biome check passed for the changed TypeScript files.
- `pnpm run test:types` remains blocked by the unrelated existing error `source/tools/read-file.tsx:148: Cannot find name 'getProjectRoot'`.
