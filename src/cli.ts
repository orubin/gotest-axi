import { runAxiCli } from "axi-sdk-js";
import { BIN, failuresCmd, home, hook, run, setup, show, slow, vet } from "./commands.js";
import { VERSION } from "./version.js";

export const DESCRIPTION = "Run go test and go vet and get back only what failed, with file:line, in a few lines";

export const TOP_LEVEL_HELP = `usage: ${BIN} [command] [args] [flags]
commands[7]{command,description}:
  (none),"home view: this module and its last run's failures"
  run,"go test -json on packages (default ./...): totals, build errors, failures with file:line"
  failures,"every failure of the last run (or --input <go-test.jsonl>), with shared causes"
  show,"one test's full output and subtests"
  slow,"the slowest tests and packages of the last run"
  vet,"go vet -json: findings with file:line, by analyzer"
  setup,"setup hooks: show the home view at the start of Claude Code, Codex and OpenCode sessions"
Exit codes: 0 when the command ran (read \`result\`: FAIL means tests failed), 1 when it could not run, 2 for a usage error.
examples:
  ${BIN}
  ${BIN} run ./...
  ${BIN} run ./internal/orders --run TestCreate --race
  ${BIN} show TestCreate/missing_customer
  ${BIN} failures --input ci-go-test.jsonl
  ${BIN} vet ./...
`;

const COMMAND_HELP: Record<string, string> = {
  run: `usage: ${BIN} run [packages...] [flags]
Runs \`go test -json\` (default ./...) and reports packages, tests, build errors and every failed test with file:line and its message.
A failed parent test is folded into its failed subtests. A test still running when its package died (panic, -timeout) counts as did-not-finish.
The run is saved, so failures, show and slow read it without running again.
flags[8]:
  --run <regex>      only tests matching (go test -run)
  --skip <regex>     skip tests matching (go test -skip)
  --short            go test -short
  --race             go test -race
  --count <n>        go test -count (1 disables the test cache)
  --timeout <d>      go test -timeout, for example 5m
  --tags <tags>      build tags
  --limit <n>        failures to show (default 20)
Any other go test flag goes after \`--\`, before the packages: \`${BIN} run -- -bench . -benchmem ./pkg\`.
examples:
  ${BIN} run ./...
  ${BIN} run ./internal/... --short --count 1
  ${BIN} run -- -cover -failfast ./...
`,
  failures: `usage: ${BIN} failures [flags]
Every failure of the last run: build errors, messages shared by several tests (one cause), then each failed test.
flags[3]:
  --input <file>     read a saved \`go test -json\` log (for example from CI) instead of the last run
  --package <text>   only packages whose path contains text
  --limit <n>        rows to show (default 50)
examples:
  ${BIN} failures
  ${BIN} failures --input go-test.jsonl --package orders
`,
  show: `usage: ${BIN} show <test> [flags]
One test's output (1500 chars unless --full), status, time, file:line and its subtests.
<test> is TestName, TestName/subtest, or package.TestName when the name exists in several packages.
flags[2]:
  --input <file>  read a saved \`go test -json\` log instead of the last run
  --full          do not truncate the output
examples:
  ${BIN} show TestCreate
  ${BIN} show example.com/shop/orders.TestCreate/missing_customer --full
`,
  slow: `usage: ${BIN} slow [flags]
The slowest top-level tests and packages of the last run.
flags[2]:
  --input <file>  read a saved \`go test -json\` log instead of the last run
  --limit <n>     tests to show (default 10)
examples:
  ${BIN} slow --limit 20
`,
  vet: `usage: ${BIN} vet [packages...] [flags]
Runs \`go vet -json\` (default ./...): findings with file:line and analyzer, and compile errors.
flags[2]:
  --tags <tags>  build tags
  --limit <n>    findings to show (default 30)
examples:
  ${BIN} vet ./...
`,
  setup: `usage: ${BIN} setup hooks [--project]
Installs a session-start hook in Claude Code, Codex and OpenCode that shows the home view. Safe to run again.
flags[1]:
  --project  install into this repository's agent config instead of your user config
examples:
  ${BIN} setup hooks
`,
};

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv[0] === "hook") {
    const text = hook();
    if (text) process.stdout.write(`${text}\n`);
    return;
  }
  await runAxiCli({
    description: DESCRIPTION,
    version: VERSION,
    argv,
    topLevelHelp: TOP_LEVEL_HELP,
    getCommandHelp: (command) => (Object.hasOwn(COMMAND_HELP, command) ? COMMAND_HELP[command] : undefined),
    home: () => home(),
    // A null-prototype map, so `constructor` or `toString` is an unknown command, not an Object member.
    commands: Object.assign(Object.create(null) as Record<string, (args: string[]) => unknown>, {
      run: (args: string[]) => run(args),
      failures: (args: string[]) => failuresCmd(args),
      show: (args: string[]) => show(args),
      slow: (args: string[]) => slow(args),
      vet: (args: string[]) => vet(args),
      setup: (args: string[]) => setup(args),
    }) as Parameters<typeof runAxiCli>[0]["commands"],
  });
}
