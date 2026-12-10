# AGENTS.md

Short rules for this repo. Follow them exactly.

## Commands

- Install: `npm install`
- Test one file: `npm test -- path/to/file.test.ts`
- Test all: `npm test`
- Lint and fix: `npm run lint -- --fix`

## Layout

- `src/` is the code. `src/api/` is HTTP handlers, `src/db/` is queries.
- Tests sit next to the code: `foo.ts` is tested by `foo.test.ts`.

## Rules

1. Read a file before you edit it.
2. Change one file at a time, then run its test.
3. Do not edit `package-lock.json`, `.env`, or anything in `dist/`.
4. Keep functions short. Match the style of the file you are in.
5. If a test fails twice, stop and report the error instead of guessing.

## Done means

- The tests for the files you changed pass.
- `npm run lint` is clean.
