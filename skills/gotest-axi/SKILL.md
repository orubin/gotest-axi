---
name: gotest-axi
description: Use whenever Go tests or go vet need running or a go test failure needs explaining - runs go test -json and returns only the failed tests with file:line and message, build errors, and vet findings, instead of pages of test output. Also reads a saved go test -json log from CI.
---

# gotest-axi

Run go test and go vet and get back only what failed, with file:line, in a few lines.

Prefer it over plain `go test ./...`: it reports every failure with its file:line in a few lines, folds a failed parent test into its failed subtests, flags tests that never finished (panic, timeout), and keeps the run so you can look closer without running again.

## Start here

Run the CLI with no arguments inside the Go module: it shows the module and the last run's failures, and suggests the next command. Use the first form that works:

1. `node "${CLAUDE_PLUGIN_ROOT}/plugin/gotest-axi.mjs"` inside the Claude Code plugin (bundled, no install)
2. `gotest-axi` when installed with `npm i -g gotest-axi`
3. `npx -y gotest-axi` anywhere else

Every output ends with `help` lines that name the next command, already filled in.

## Commands

```
usage: gotest-axi [command] [args] [flags]
commands[7]{command,description}:
  (none),"home view: this module and its last run's failures"
  run,"go test -json on packages (default ./...): totals, build errors, failures with file:line"
  failures,"every failure of the last run (or --input <go-test.jsonl>), with shared causes"
  show,"one test's full output and subtests"
  slow,"the slowest tests and packages of the last run"
  vet,"go vet -json: findings with file:line, by analyzer"
  setup,"setup hooks: show the home view at the start of Claude Code, Codex and OpenCode sessions"
Exit codes: 0 when the command ran (read `result`: FAIL means tests failed), 1 when it could not run, 2 for a usage error.
examples:
  npx -y gotest-axi
  npx -y gotest-axi run ./...
  npx -y gotest-axi run ./internal/orders --run TestCreate --race
  npx -y gotest-axi show TestCreate/missing_customer
  npx -y gotest-axi failures --input ci-go-test.jsonl
  npx -y gotest-axi vet ./...
```

## Typical loop

1. `npx -y gotest-axi run ./...`: what failed, with file:line.
2. `npx -y gotest-axi show <TestName>`: that test's full output.
3. Fix, then rerun only the failures with the `--run` command the output suggests.
4. `npx -y gotest-axi vet ./...` before committing.
