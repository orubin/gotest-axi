# gotest-axi

An [AXI](https://axi.md) CLI that runs `go test` and `go vet` for agents and returns only what failed. Read `README.md` first.

- Source in `src/`, entry `src/bin/gotest-axi.ts` (version fast path, then `src/cli.ts`). Commands in `src/commands.ts`, `go test -json` and `go vet -json` parsing in `src/gotest.ts`.
- Output is TOON via `axi-sdk-js` `runAxiCli`. Usage errors throw `AxiError(..., "VALIDATION_ERROR")` (exit 2). Errors go to stdout, never stderr.
- Go formats to keep working: `go test -json` build events (Go 1.24+), build errors on stderr (older Go), `go vet -json` on stderr (up to 1.26) and on stdout (1.27). Fixtures in `test/fixtures/` come from a toy module, not from real projects.
- The last `run` is saved per module under `~/.cache/gotest-axi/` (`GOTEST_AXI_CACHE` overrides), so `failures`, `show` and `slow` never rerun tests.
- Generated files, never edited by hand: `skills/gotest-axi/SKILL.md` (`npm run build:skill`) and `plugin/gotest-axi.mjs` (`npm run build:plugin`). `npm run check` fails when either is stale.
- Before a commit: `npm run check` and `claude plugin validate .`.
