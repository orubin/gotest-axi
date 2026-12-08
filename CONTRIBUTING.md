# Contributing

Issues and pull requests are welcome.

1. `npm ci`
2. Make the change in `src/`, with a test in `test/` (fixtures are synthetic: build them in `test/helpers.ts`).
3. `npm run build:skill && npm run build:plugin` when the help text or the code changed.
4. `npm run check` and `claude plugin validate .` must pass.

Never add test logs from a real project: they hold its code paths, data and secrets. Build fixtures from a toy module.
