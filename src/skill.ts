import { DESCRIPTION, TOP_LEVEL_HELP } from "./cli.js";
import { BIN } from "./commands.js";

/** SKILL.md, generated from the CLI's own help so the two never drift. */
export function createSkillMarkdown(): string {
  const help = TOP_LEVEL_HELP.replaceAll(`  ${BIN}`, `  npx -y ${BIN}`);
  return `---
name: ${BIN}
description: Use whenever Go tests or go vet need running or a go test failure needs explaining - runs go test -json and returns only the failed tests with file:line and message, build errors, and vet findings, instead of pages of test output. Also reads a saved go test -json log from CI.
---

# ${BIN}

${DESCRIPTION}.

Prefer it over plain \`go test ./...\`: it reports every failure with its file:line in a few lines, folds a failed parent test into its failed subtests, flags tests that never finished (panic, timeout), and keeps the run so you can look closer without running again.

## Start here

Run the CLI with no arguments inside the Go module: it shows the module and the last run's failures, and suggests the next command. Use the first form that works:

1. \`node "\${CLAUDE_PLUGIN_ROOT}/plugin/${BIN}.mjs"\` inside the Claude Code plugin (bundled, no install)
2. \`${BIN}\` when installed with \`npm i -g ${BIN}\`
3. \`npx -y ${BIN}\` anywhere else

Every output ends with \`help\` lines that name the next command, already filled in.

## Commands

\`\`\`
${help.trim()}
\`\`\`

## Typical loop

1. \`npx -y ${BIN} run ./...\`: what failed, with file:line.
2. \`npx -y ${BIN} show <TestName>\`: that test's full output.
3. Fix, then rerun only the failures with the \`--run\` command the output suggests.
4. \`npx -y ${BIN} vet ./...\` before committing.
`;
}
