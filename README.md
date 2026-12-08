<h1 align="center">gotest-axi</h1>

<h3 align="center">Your agent should read Go test failures, not Go test logs</h3>

<p align="center">
  <a href="https://github.com/orubin/gotest-axi/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/orubin/gotest-axi/ci.yml?style=flat-square&label=ci" /></a>
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" />
  <img alt="Go 1.24 to 1.27" src="https://img.shields.io/badge/go-1.24%E2%80%931.27-00ADD8?style=flat-square" />
  <img alt="AXI validate: 12/12" src="https://img.shields.io/badge/axi--axi%20validate-12%2F12-brightgreen?style=flat-square" />
  <img alt="Node 20+" src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" />
</p>

Go tests and vet for coding agents, designed with [AXI](https://axi.md) (Agent eXperience Interface).

`go test ./...` on a real service prints thousands of lines: the log output of every passing test, `=== RUN` and `--- PASS` framing, testify blocks with absolute paths and diffs, and panics with forty lines of runtime frames. Agents page through it with `head` and `grep`, run the tests again to see more, and sometimes stop reading before the second failure.

`gotest-axi` runs `go test -json` and returns only what failed, in a few lines of [TOON](https://toonformat.dev): each failed test with its `file:line` and message, the build errors per package, and the command to rerun only those tests. The run is saved, so the agent can look closer without running anything again.

- **Only the failures.** Each failed leaf test shows `file:line` and its message. A failed parent test is folded into its failed subtests, and a test still running when its package died (a panic, `-timeout`) is reported as did-not-finish.
- **Readable messages.** Multi-line `t.Errorf` messages are joined. testify blocks are reduced to the error, `expected` and `actual`, with no trace path and no diff. A panic points at the first frame in your own code, not in `runtime` or `testing`.
- **Build errors come first.** A package that doesn't compile is listed with its errors, instead of a line saying `[build failed]`.
- **Works with any Go from 1.24 to 1.27**, including 1.27's move of `go vet -json` output to stdout.

## How it works

<p align="center"><img src="https://raw.githubusercontent.com/orubin/gotest-axi/main/docs/architecture.svg" alt="go test -json, go vet -json or a CI log go into gotest-axi, which returns only what failed to the agent" width="860"></p>

## Benchmark

<!-- bench:start -->
<p align="center"><img src="https://raw.githubusercontent.com/orubin/gotest-axi/main/docs/benchmark.svg" alt="With gotest-axi: 19% cheaper, 32% fewer tokens, 28% fewer turns, 20% faster" width="760"></p>

The same headless Claude Code agent (Sonnet 5.5) answered 7 questions about a real Go service, 5 times with the plugin and 5 times without. The service is a production microservice with 19 packages and about 9,900 tests, copied fresh for every run with real-looking bugs added: a missing escape, an off-by-one, a compile error, two `go vet` problems, a nil-pointer panic and two swapped fields. Both conditions got the identical prompt and the same tools (Bash, Read, Grep, Glob). The only difference was `--plugin-dir`, which adds the session hook and skill. The prompt never mentions the tool.

| Question (5 runs each) | Correct: without / with | Cost per question | Tokens read | Turns |
| --- | --- | --- | --- | --- |
| Find everything broken (3 bugs, 9 failures) | 100% / 100% | $0.161 / **$0.103** (-36%) | 188k / **68k** | 4.6 / **2.0** |
| Root cause of an off-by-one | 100% / 100% | $0.137 / **$0.106** (-22%) | 204k / **130k** | 5.8 / **4.2** |
| Root cause of a missing escape | 100% / 100% | $0.100 / **$0.100** (+0%) | 103k / **102k** | 3.0 / **3.0** |
| List go vet findings | 100% / 100% | $0.082 / **$0.090** (+9%) | 65k / **87k** | 2.0 / **3.2** |
| Read a CI go test -json log | 100% / 100% | $0.100 / **$0.050** (-50%) | 107k / **44k** | 4.0 / **2.0** |
| *Held out:* why a package panics | 100% / 100% | $0.118 / **$0.093** (-21%) | 160k / **100k** | 6.0 / **3.0** |
| *Held out:* two swapped fields | 100% / 100% | $0.094 / **$0.096** (+2%) | 100k / **101k** | 3.0 / **3.0** |
| **All 70 runs** | 100% / 100% | $0.113 / **$0.091** (-19%) | 133k / **90k** (-32%) | 4.1 / **2.9** (-28%) |

**Cost per question** is the API cost Claude Code reports for one whole session (`total_cost_usd`, Sonnet 5.5 prices, caching included).

What the numbers say:

- **Both get the right answer. The plugin gets there with fewer steps.** Both conditions were correct in all 70 runs. With the plugin, the agent read 32% fewer tokens and needed 28% fewer turns.
- **The biggest gains come where `go test` output is long.** Reading a CI log was 50% cheaper. Finding every failure across 19 packages was 36% cheaper, with 2 turns instead of 4.6, because the service logs at INFO during tests and plain `go test` buries 9 failures in that log noise.
- **Short outputs are a tie.** `go vet` output is already compact, and so is a single failing assertion, as in the escape and swap questions. There the plugin cost the same or slightly more (+9% on vet, from one extra turn).
- **Two questions were held out.** The tool and its hook were adjusted on the first 5 questions. The panic and swap questions were written afterwards, in a package the tool was never tuned on, so their rows are the fairest sign of how it generalizes: -21% and +2%.
- **The benchmark also found bugs, and they're fixed.** Earlier rounds showed the tool sending the agent to a shared test helper's file in the wrong folder, and a subtest's panic reported as "failed with no output". Both are fixed, with tests.

Measured on commit 635979e with Claude Code 2.1.339 on 08.12.2026, using `bench/run.mjs` with a private tasks file. Each task is a prompt, the files to copy in, and regexes for the right answer.
<!-- bench:end -->

## Quick start

### Claude Code plugin (no install)

```text
/plugin marketplace add orubin/gotest-axi
/plugin install gotest-axi@gotest-axi
```

The plugin brings the CLI (bundled, one file), a skill, and a session-start hook. Inside a Go module, a new session starts with:

```text
gotest-axi: Go module example.com/shop. To run Go tests here, use `gotest-axi run <packages>` instead of `go test`: same tests, but it prints only failures and build errors with file:line and the message, without log noise.
```

After a run, the hook shows the last run's failures instead. Outside a Go module it prints nothing.

### Any agent

```sh
npx -y gotest-axi run ./...       # run it once, no install
npm install -g gotest-axi         # or install it
gotest-axi setup hooks            # optional: session hook for Claude Code, Codex and OpenCode
npx skills add orubin/gotest-axi --skill gotest-axi   # or only the skill
```

Install either the plugin or `setup hooks`, not both. You need `go` on PATH. The examples below use a made-up module.

## Usage

### Run tests, see only what failed

```text
$ gotest-axi run ./...
command: go test -json ./...
took: 588ms
result: FAIL
packages: "2 packages: 0 ok, 1 failed, 1 did not build"
tests: "4 tests and subtests: 1 passed, 3 failed, 0 skipped"
build_errors[1]{package,at,message}:
  ./util,"util/util.go:3:29","undefined: defaultName"
failures[2]{test,package,at,message}:
  TestTotal/one_item,./cart,"cart/cart_test.go:14","Total([5]) = 0, want 5"
  TestTotal/two_items,./cart,"cart/cart_test.go:14","Total([2 3]) = 3, want 5"
help[2]: Run `gotest-axi show <test>` for a test's full output,"Rerun just these: `gotest-axi run ./cart --run '^TestTotal$'`"
```

`run` takes the usual `go test` options as flags: `--run`, `--skip`, `--short`, `--race`, `--count`, `--timeout` and `--tags`. When everything passes, it lists the three slowest tests instead.

### One test

```text
$ gotest-axi show TestTotal/one_item
test:
  name: TestTotal/one_item
  package: example.com/shop/cart
  status: fail
  took: 0ms
  at: "cart/cart_test.go:14"
  output: "cart_test.go:14: Total([5]) = 0, want 5"
```

### The last run, without running again

```text
$ gotest-axi
bin: ~/.npm-global/bin/gotest-axi
description: "Run go test and go vet and get back only what failed, with file:line, in a few lines"
module: example.com/shop (~/shop)
last_run: "go test -json ./... (2026-12-08 16:03 UTC, took 588ms)"
packages: "2 packages: 0 ok, 1 failed, 1 did not build"
tests: "4 tests and subtests: 1 passed, 3 failed, 0 skipped"
build_errors[1]{package,at,message}:
  ./util,"util/util.go:3:29","undefined: defaultName"
failures[2]{test,package,at,message}:
  TestTotal/one_item,./cart,"cart/cart_test.go:14","Total([5]) = 0, want 5"
  TestTotal/two_items,./cart,"cart/cart_test.go:14","Total([2 3]) = 3, want 5"
help[3]: Run `gotest-axi failures` for all 2 failed tests and 1 build error,Run `gotest-axi show <TestName>` for one test's full output,Run `gotest-axi run ./...` again after a fix
```

A CI log works too: save it with `go test -json ./... > go-test.jsonl` and read it anywhere with `gotest-axi failures --input go-test.jsonl`.

### Vet

```text
$ gotest-axi vet ./...
command: go vet -json ./...
count: "1 finding, 0 compile errors"
findings[1]{at,analyzer,message}:
  "util/util.go:5:42",printf,"fmt.Sprintf format %d has arg \"x\" of wrong type string"
```

### Commands

| Command | What it answers |
| --- | --- |
| *(none)* | Which module is this, and what failed in its last run? |
| `run [packages]` | Runs `go test -json`: packages, tests, build errors, failures with `file:line`, and a rerun command. |
| `failures` | Every failure of the last run (or of `--input <log>`), plus messages shared by several tests. |
| `show <test>` | One test's output, status, time and subtests. `TestName`, `TestName/sub` or `pkg.TestName`. |
| `slow` | The slowest tests and packages of the last run. |
| `vet [packages]` | Runs `go vet -json`: findings with `file:line` and analyzer, and compile errors. |
| `setup hooks [--project]` | Adds the home view to Claude Code, Codex and OpenCode session start. |
| `update` | Self-update, built into every AXI. |

Every command has `--help`. An unknown flag fails with exit code 2 and lists the valid flags.

**Exit codes.** `0` means the command ran, so read `result`: `FAIL` means tests failed. `1` means it could not run (no module, no `go`). `2` is a usage error. Agents read the output, and the output always says `result: ok` or `result: FAIL`. Use `go test` itself when a shell script needs a failing exit code.

**Session hooks.** The hook shows the last run at session start. It doesn't capture anything at session end, because the tool keeps no session state beyond the saved run. In a development checkout, help lines name `gotest-axi.js`, the file node runs. An installed package says `gotest-axi`.

## Where data goes

The tool only runs `go` in your module. It saves the raw output of the last `run` under `~/.cache/gotest-axi/` (or `GOTEST_AXI_CACHE`), one file per module, so `failures`, `show` and `slow` can read it. Its only network call is to npm, and only when you run `update`. `go` itself may download modules or a toolchain, as it always does.

## Development

```sh
npm ci
npm run check              # build, skill and bundle freshness, 52 tests (they need `go` on PATH)
npm run build:skill        # regenerate skills/gotest-axi/SKILL.md from the CLI help
npm run build:plugin       # regenerate plugin/gotest-axi.mjs (the plugin's bundled CLI)
claude plugin validate .
npx -y axi-axi validate "node dist/bin/gotest-axi.js" --dir .
```

CI tests on Linux, macOS and Windows with Go 1.24 and the latest stable Go. The benchmark harness is `bench/run.mjs`. It takes a private tasks file, so your code and questions never enter the repo.

## License

MIT
