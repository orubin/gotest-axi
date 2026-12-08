import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { encode } from "@toon-format/toon";
import { AxiError, installSessionStartHooks, sessionStartHookStatus } from "axi-sdk-js";
import { bool, num, parseArgs, str, type CommandSpec } from "./args.js";
import { buildErrors, counts, failures, parseGoTest, parseVet, type Failure, type GoRun } from "./gotest.js";
import { formatDuration, plural, truncate } from "./util.js";

export const BIN = "gotest-axi";
type Out = Record<string, unknown>;

export const SPECS = {
  run: {
    name: "run",
    flags: { run: "string", skip: "string", short: "boolean", race: "boolean", count: "number", timeout: "string", tags: "string", limit: "number" },
    maxPositionals: 50,
    usage: `${BIN} run [packages...] [--run <regex>] [--skip <regex>] [--short] [--race] [--count <n>] [--timeout <d>] [--tags <tags>] [--limit <n>]`,
  },
  failures: {
    name: "failures",
    flags: { input: "string", package: "string", limit: "number" },
    maxPositionals: 0,
    usage: `${BIN} failures [--input <go-test.jsonl>] [--package <text>] [--limit <n>]`,
  },
  show: {
    name: "show",
    flags: { input: "string", full: "boolean" },
    maxPositionals: 1,
    usage: `${BIN} show <TestName | TestName/subtest | pkg.TestName> [--input <go-test.jsonl>] [--full]`,
  },
  slow: { name: "slow", flags: { input: "string", limit: "number" }, maxPositionals: 0, usage: `${BIN} slow [--input <go-test.jsonl>] [--limit <n>]` },
  vet: { name: "vet", flags: { tags: "string", limit: "number" }, maxPositionals: 50, usage: `${BIN} vet [packages...] [--tags <tags>] [--limit <n>]` },
  setup: { name: "setup", flags: { project: "boolean" }, maxPositionals: 1, usage: `${BIN} setup hooks [--project]` },
} satisfies Record<string, CommandSpec>;

// ---------------------------------------------------------------------------
// The command to suggest in help lines: the bare name when PATH resolves to this file.

let cached: string | undefined;
export function cmd(): string {
  if (cached) return cached;
  const self = process.argv[1] ? safeRealpath(process.argv[1]) : undefined;
  cached = BIN;
  if (self) {
    const onPath = (process.env.PATH ?? "").split(delimiter).some((d) => d && safeRealpath(join(d, BIN)) === self);
    if (!onPath) cached = self.includes("'") ? `node "${self}"` : `node '${self}'`;
  }
  return cached;
}

function safeRealpath(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Module and last-run cache.

/** The nearest go.mod at or above `dir`: its folder and module path. */
export function findModule(dir = process.cwd()): { root: string; module: string } | undefined {
  let d = dir;
  for (;;) {
    const mod = join(d, "go.mod");
    if (existsSync(mod)) {
      const m = /^module\s+(\S+)/m.exec(readFileSync(mod, "utf8"));
      return { root: d, module: m?.[1] ?? "(unnamed module)" };
    }
    const up = dirname(d);
    if (up === d) return undefined;
    d = up;
  }
}

function cacheFile(root: string): string {
  const base = process.env.GOTEST_AXI_CACHE || join(process.env.XDG_CACHE_HOME || join(homedir() || tmpdir(), ".cache"), BIN);
  return join(base, `${createHash("sha1").update(root).digest("hex").slice(0, 16)}.json`);
}

interface SavedRun {
  dir: string;
  command: string;
  finished: string;
  seconds: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function saveRun(root: string, run: SavedRun): void {
  try {
    const f = cacheFile(root);
    mkdirSync(dirname(f), { recursive: true });
    // Write then rename, so a hook reading the cache at the same moment never sees half a file.
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(run));
    renameSync(tmp, f);
  } catch {
    // the cache is a convenience: a read-only home must not fail the run
  }
}

function loadSaved(root: string): SavedRun | undefined {
  try {
    return JSON.parse(readFileSync(cacheFile(root), "utf8")) as SavedRun;
  } catch {
    return undefined;
  }
}

/** The run to read: `--input` (a saved `go test -json` log), else this module's last `run`. */
function resolveRun(input: string | undefined): { run: GoRun; label: string; dir: string } {
  if (input) {
    if (!existsSync(input)) throw new AxiError(`no file at ${input}`, "NOT_FOUND", ["Save one with `go test -json ./... > go-test.jsonl`"]);
    const text = readText(input);
    if (!text.split("\n").some((l) => l.startsWith('{"'))) {
      throw new AxiError(`${input} holds no \`go test -json\` events`, "INVALID_INPUT", [
        "Plain `go test` output cannot be parsed reliably: rerun with `-json`",
      ]);
    }
    return { run: parseGoTest(text), label: input, dir: process.cwd() };
  }
  const mod = findModule();
  const saved = mod && loadSaved(mod.root);
  if (!mod || !saved) {
    throw new AxiError(mod ? `no saved run for ${mod.module} yet` : `not inside a Go module (no go.mod at or above ${process.cwd()})`, "NOT_FOUND", [
      `Run \`${cmd()} run ./...\` first, or pass \`--input <go-test.jsonl>\``,
    ]);
  }
  return { run: parseGoTest(saved.stdout, saved.stderr, saved.dir), label: `last run: ${saved.command} (${saved.finished.slice(0, 16).replace("T", " ")} UTC)`, dir: saved.dir };
}

/** Splits a -run / -skip pattern on "/" the way go test does: not inside [...] or (...). */
export function splitTopLevel(pattern: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inClass = false;
  let cur = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === "\\" && i + 1 < pattern.length) {
      cur += c + pattern[i + 1];
      i += 1;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
    } else if (c === "[") inClass = true;
    else if (c === "(") depth += 1;
    else if (c === ")" && depth > 0) depth -= 1;
    else if (c === "/" && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return parts;
}

function safeRegExp(source: string | undefined): RegExp | undefined {
  if (!source) return undefined;
  try {
    return new RegExp(source);
  } catch {
    return undefined;
  }
}

/** go's "no packages" messages, phrased the same way every time and without absolute paths. */
function noPackagesReason(line: string, patterns: string[]): string {
  const rel = line.split(process.cwd()).join(".");
  let m = /l?stat \S*?\/?([^/\s]+)\/?: (directory not found|no such file or directory)/.exec(rel);
  if (m) return `no folder named ${m[1]}`;
  m = /"([^"]+)" matched no packages/.exec(rel);
  if (m) return `no Go packages match ${m[1]}`;
  m = /(?:cannot find package|package) "?([^"\s]+)"? (?:is not in std|.*not found|in any of)/.exec(rel);
  if (m) return `no package named ${m[1]}`;
  if (/no Go files/.test(rel)) return `no Go files in ${patterns.join(" ")}`;
  return rel ? `${patterns.join(" ")}: ${rel.replace(/^go: (warning: )?/, "")}` : `nothing to test in ${patterns.join(" ")}`;
}

/** A log file as text: UTF-8, or UTF-16 with a BOM (what Windows PowerShell 5.1 writes with `>`). */
export function readText(path: string): string {
  const buf = readFileSync(path);
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2)).swap16().toString("utf16le");
  return buf.toString("utf8").replace(/^\uFEFF/, "");
}

// ---------------------------------------------------------------------------
// Rendering helpers.

function totals(run: GoRun): { packages: string; tests: string } {
  const c = counts(run);
  const pk = [`${c.packages.ok} ok`, `${c.packages.fail} failed`];
  if (c.packages["build-failed"]) pk.push(`${c.packages["build-failed"]} did not build`);
  if (c.packages["vet-failed"]) pk.push(`${c.packages["vet-failed"]} failed go test's vet check`);
  const aborted = run.packages.filter((p) => p.aborted).length;
  if (aborted) pk.push(`${aborted} stopped early (tests after the crash never ran)`);
  if (c.packages["no-tests"]) pk.push(`${c.packages["no-tests"]} without tests`);
  if (c.packages.unfinished) pk.push(`${c.packages.unfinished} unfinished`);
  const ts = [`${c.tests.pass} passed`, `${c.tests.fail} failed`, `${c.tests.skip} skipped`];
  if (c.tests.unfinished) ts.push(`${c.tests.unfinished} did not finish`);
  return { packages: `${plural(run.packages.length, "package")}: ${pk.join(", ")}`, tests: `${run.tests.length} tests and subtests: ${ts.join(", ")}` };
}

function shortPkg(pkg: string, mod?: string): string {
  if (mod && pkg.startsWith(`${mod}/`)) return `./${pkg.slice(mod.length + 1)}`;
  if (mod && pkg === mod) return ".";
  return pkg;
}

/**
 * Packages that failed with no failed test and no build error to show for it: TestMain calling
 * os.Exit(1), a crash before any test, a vet failure. Their last output lines are the only clue.
 */
function brokenPackages(run: GoRun, fails: Failure[]): { pkg: string; status: string; tail: string }[] {
  const withCause = new Set([...fails.map((f) => f.pkg), ...buildErrors(run).map((b) => b.pkg ?? "")]);
  return run.packages
    .filter((p) => (p.status === "fail" || p.status === "unfinished" || p.status === "build-failed" || p.status === "vet-failed") && !withCause.has(p.pkg))
    .map((p) => ({
      pkg: p.pkg,
      status: p.status,
      tail: truncate(p.output.filter((l) => l.trim() && !/^(FAIL|ok)\s/.test(l.trim())).slice(-5).join(" | ") || "no output", 300).text,
    }));
}

/** `go test` prints `file_test.go:12` relative to the package: make it relative to the module root. */
export function atInModule(at: string | undefined, pkg: string, mod: string | undefined, root = findModule()?.root): string {
  if (!at) return "";
  if (at.includes("/") || !mod || !root) return at;
  const m = /^(.+\.go)(:.*)?$/.exec(at);
  if (!m) return at;
  const [, file, pos = ""] = m;
  // Usually the file is in the test's own package...
  const own = pkg === mod ? "" : pkg.startsWith(`${mod}/`) ? pkg.slice(mod.length + 1) : undefined;
  if (own !== undefined && existsSync(join(root, own, file))) return `${own ? `${own}/` : ""}${file}${pos}`;
  // ...but a shared test helper without t.Helper() reports its own file: find it in the module.
  const found = filesNamed(root).get(file);
  if (found?.length === 1) return `${found[0]}${pos}`;
  return at;
}

let fileIndex: { root: string; map: Map<string, string[]> } | undefined;
/** Module-relative paths of every .go file, by base name. Built once, only when a failure needs it. */
function filesNamed(root: string): Map<string, string[]> {
  if (fileIndex?.root === root) return fileIndex.map;
  const map = new Map<string, string[]>();
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > 12) return;
    let entries: import("node:fs").Dirent[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (e.name.startsWith(".") || e.name === "vendor" || e.name === "node_modules" || e.name === "testdata") continue;
        walk(join(dir, e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1);
      } else if (e.name.endsWith(".go")) {
        const list = map.get(e.name) ?? [];
        list.push(rel ? `${rel}/${e.name}` : e.name);
        map.set(e.name, list);
      }
    }
  };
  walk(root, "", 0);
  fileIndex = { root, map };
  return map;
}

function failureRows(list: Failure[], mod: string | undefined, limit: number) {
  return list.slice(0, limit).map((f) => ({
    test: f.test,
    package: shortPkg(f.pkg, mod),
    at: atInModule(f.at, f.pkg, mod),
    message: truncate(f.message, 240).text,
  }));
}

function buildRows(run: GoRun, mod: string | undefined, limit: number) {
  return buildErrors(run)
    .slice(0, limit)
    .map((b) => ({ package: b.pkg ? shortPkg(b.pkg, mod) : "", at: b.at, message: truncate(b.message, 200).text }));
}

// ---------------------------------------------------------------------------
// Home and hook.

export function home(): Out {
  const mod = findModule();
  if (!mod) {
    return {
      module: `none: no go.mod at or above ${process.cwd()}`,
      help: [`Run \`${cmd()}\` inside a Go module`, `Read a saved log anywhere: \`${cmd()} failures --input go-test.jsonl\``],
    };
  }
  const out: Out = { module: `${mod.module} (${mod.root})` };
  const saved = loadSaved(mod.root);
  if (!saved) {
    out.last_run = "none yet";
    out.help = [`Run \`${cmd()} run ./...\` to test every package and see only what failed`, `Run \`${cmd()} vet ./...\` for vet findings`];
    return out;
  }
  const run = parseGoTest(saved.stdout, saved.stderr, saved.dir);
  const t = totals(run);
  const fails = failures(run, saved.dir);
  out.last_run = `${saved.command} (${saved.finished.slice(0, 16).replace("T", " ")} UTC, took ${formatDuration(saved.seconds * 1000)})`;
  out.packages = t.packages;
  out.tests = t.tests;
  const be = buildErrors(run);
  if (be.length) out.build_errors = buildRows(run, mod.module, 3);
  if (fails.length) out.failures = failureRows(fails, mod.module, 3);
  const broken = brokenPackages(run, fails);
  if (broken.length) out.package_failures = broken.slice(0, 3).map((b) => ({ package: shortPkg(b.pkg, mod.module), status: b.status, output: b.tail }));
  out.help = fails.length || be.length
    ? [
        `Run \`${cmd()} failures\` for all ${[fails.length && plural(fails.length, "failed test"), be.length && plural(be.length, "build error")].filter(Boolean).join(" and ")}`,
        ...(fails.length ? [`Run \`${cmd()} show <TestName>\` for one test's full output`] : []),
        `Run \`${cmd()} run ./...\` again after a fix`,
      ]
    : [`Run \`${cmd()} run ./...\` to test again`, `Run \`${cmd()} slow\` for the slowest tests`];
  return out;
}

/** Session-start context: one or two lines inside a Go module, nothing elsewhere. Never fails. */
export function hook(): string {
  try {
    const mod = findModule();
    if (!mod) return logsHint();
    const saved = loadSaved(mod.root);
    const run = cmd();
    if (!saved) {
      return encode({
        gotest: `Go module ${mod.module}. To run Go tests here, use \`${run} run <packages>\` instead of \`go test\`: same tests, but only failures and build errors with file:line and message, no log noise`,
        help: [
          `Run \`${run} show <TestName>\` for one test's output`,
          `Run \`${run} vet <packages>\` instead of \`go vet\``,
          `Run \`${run} failures --input <file>\` to read a saved go test -json log`,
          `Other go test flags go after --: \`${run} run -- -bench . ./pkg\``,
        ],
      });
    }
    const r = parseGoTest(saved.stdout, saved.stderr, saved.dir);
    const c = counts(r);
    const be = buildErrors(r).length;
    const broken = brokenPackages(r, failures(r, saved.dir)).length;
    return encode({
      gotest: `last \`${saved.command}\` in ${mod.module}: ${c.tests.fail} failed of ${r.tests.length} tests${be ? `, ${plural(be, "build error")}` : ""}${broken ? `, ${plural(broken, "package")} failed outside any test` : ""} (${saved.finished.slice(0, 16).replace("T", " ")} UTC)`,
      help: [`Run \`${run}\` for the summary`, `Run \`${run} failures\` for all of them`, `Use \`${run} run <packages>\` instead of \`go test\` to test again`],
    });
  } catch {
    return "";
  }
}

/** The first 4 KB of a file as text (UTF-16 aware): enough to recognise it, cheap on a multi-GB log. */
function head(path: string): string {
  try {
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    closeSync(fd);
    const b = buf.subarray(0, n);
    return b[0] === 0xff && b[1] === 0xfe ? b.subarray(2).toString("utf16le") : b.toString("utf8");
  } catch {
    return "";
  }
}

/** One line when the folder holds saved `go test -json` logs but no module; nothing otherwise. */
function logsHint(): string {
  let logs: string[] = [];
  try {
    logs = readdirSync(process.cwd()).filter((n) => /\.(jsonl|json|log|txt)$/i.test(n)).filter((n) => {
      return /"Action":"(run|output|pass|fail|start|build-output)"/.test(head(join(process.cwd(), n)));
    });
  } catch {
    return "";
  }
  if (!logs.length) return "";
  return encode({
    gotest: `go test -json log here: ${logs.slice(0, 3).join(", ")}`,
    help: [`Use \`${cmd()} failures --input <file>\` instead of parsing the JSON: failed tests with file:line and message, build errors, shared causes`],
  });
}

// ---------------------------------------------------------------------------

function runGo(args: string[], cwd: string): Promise<{ stdout: string; stderr: string; code: number | null; seconds: number }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn("go", args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) =>
      reject(new AxiError(`cannot run go: ${e.message}`, "GO_NOT_FOUND", ["Install Go from https://go.dev/dl/ and put `go` on PATH"])),
    );
    child.on("close", (code) => resolve({ stdout, stderr, code, seconds: (Date.now() - started) / 1000 }));
  });
}

export async function run(args: string[]): Promise<Out> {
  const p = parseArgs(args, SPECS.run);
  const mod = findModule();
  if (!mod) throw new AxiError(`not inside a Go module (no go.mod at or above ${process.cwd()})`, "NOT_FOUND", ["cd into the module, then run again"]);
  const pkgs = p.positionals.length ? p.positionals : ["./..."];
  const goArgs = ["test", "-json"];
  if (str(p, "run")) goArgs.push("-run", str(p, "run")!);
  if (str(p, "skip")) goArgs.push("-skip", str(p, "skip")!);
  if (bool(p, "short")) goArgs.push("-short");
  if (bool(p, "race")) goArgs.push("-race");
  if (p.flags.count !== undefined) goArgs.push(`-count=${p.flags.count}`);
  if (str(p, "timeout")) goArgs.push("-timeout", str(p, "timeout")!);
  if (str(p, "tags")) goArgs.push("-tags", str(p, "tags")!);
  goArgs.push(...pkgs);
  const r = await runGo(goArgs, process.cwd());
  const command = `go ${goArgs.join(" ")}`;
  const goRun = parseGoTest(r.stdout, r.stderr);
  // Every package failing setup means a bad pattern (a typo, a missing folder), not a test result.
  const setupOnly = goRun.packages.length > 0 && goRun.packages.every((x) => x.output.some((l) => l.includes("[setup failed]")));
  if (goRun.packages.length === 0 || setupOnly) {
    // Keep the last saved run: an empty one would hide its failures.
    const first = setupOnly
      ? goRun.packages.flatMap((x) => x.output).find((l) => l.trim() && !l.includes("[setup failed]")) ?? ""
      : (r.stderr.trim().split("\n")[0] ?? "");
    const reason = noPackagesReason(first, pkgs);
    throw new AxiError(`go test ran no packages${reason ? `: ${reason}` : ""}`, "NO_PACKAGES", [
      "Check the package pattern, for example `./...` or `./internal/...`",
    ]);
  }
  // A crashed binary never starts the tests after it: ask go which tests exist and name the missing ones.
  const notRun: { package: string; count: number; tests: string }[] = [];
  for (const pk of goRun.packages.filter((x) => x.aborted)) {
    // List only what this run selected: -run's top-level part, minus -skip, so filtered-out tests are not "never ran".
    const runTop = (str(p, "run") ? splitTopLevel(str(p, "run")!)[0] : "") || ".";
    const listed = await runGo(["test", "-list", runTop, ...(str(p, "tags") ? ["-tags", str(p, "tags")!] : []), pk.pkg], process.cwd()).catch(() => undefined);
    // Go splits -skip on "/" like -run: a pattern with a top-level "/" skips subtests only, and their
    // parent still runs, so only a pattern without one removes a top-level test from the list.
    const skipRaw = str(p, "skip");
    const skip = skipRaw && splitTopLevel(skipRaw).length === 1 ? safeRegExp(skipRaw) : undefined;
    const names = (listed?.stdout ?? "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^(Test|Example|Fuzz)\w*$/.test(l) && !(skip && skip.test(l)));
    const seen = new Set(goRun.tests.filter((t) => t.pkg === pk.pkg).map((t) => t.name.split("/")[0]));
    const missing = names.filter((n) => !seen.has(n));
    if (missing.length) notRun.push({ package: shortPkg(pk.pkg, mod.module), count: missing.length, tests: missing.slice(0, 5).join(" ") + (missing.length > 5 ? ` and ${missing.length - 5} more` : "") });
  }
  saveRun(mod.root, { dir: process.cwd(), command, finished: new Date().toISOString(), seconds: r.seconds, exitCode: r.code, stdout: r.stdout, stderr: r.stderr });
  const t = totals(goRun);
  const fails = failures(goRun);
  const be = buildErrors(goRun);
  const broken = brokenPackages(goRun, fails);
  const limit = num(p, "limit", 20);
  const failed = r.code !== 0 || fails.length > 0 || be.length > 0 || broken.length > 0;
  const out: Out = { command, took: formatDuration(r.seconds * 1000), result: failed ? "FAIL" : "ok", packages: t.packages, tests: t.tests };
  if (be.length) out.build_errors = buildRows(goRun, mod.module, limit);
  if (broken.length) out.package_failures = broken.slice(0, limit).map((b) => ({ package: shortPkg(b.pkg, mod.module), status: b.status, output: b.tail }));
  if (notRun.length) out.never_ran = notRun;
  if (fails.length) out.failures = failureRows(fails, mod.module, limit);
  if (!failed && goRun.tests.length) {
    out.slowest = [...goRun.tests]
      .filter((x) => !x.name.includes("/"))
      .sort((a, b) => b.elapsed - a.elapsed)
      .slice(0, 3)
      .map((x) => ({ test: x.name, package: shortPkg(x.pkg, mod.module), took: formatDuration(x.elapsed * 1000) }));
  }
  const help: string[] = [];
  if (fails.length) help.push(`Run \`${cmd()} show <test>\` for a test's full output`);
  if (fails.length > limit) help.push(`Run \`${cmd()} failures --limit ${fails.length}\` to see all ${fails.length}`);
  if (fails.length) help.push(`Rerun just these: \`${cmd()} run ${[...new Set(fails.map((f) => shortPkg(f.pkg, mod.module)))].slice(0, 3).join(" ")} --run '${[...new Set(fails.map((f) => `^${f.test.split("/")[0]}$`))].slice(0, 5).join("|")}'\``);
  if (help.length) out.help = help;
  return out;
}

export function failuresCmd(args: string[]): Out | string {
  const p = parseArgs(args, SPECS.failures);
  const { run, label } = resolveRun(str(p, "input"));
  const mod = findModule()?.module;
  const pkgFilter = str(p, "package");
  const list = failures(run).filter((f) => !pkgFilter || f.pkg.includes(pkgFilter));
  const be = buildErrors(run).filter((b) => !pkgFilter || (b.pkg ?? "").includes(pkgFilter));
  if (!list.length && !be.length) return `failures: 0 failed tests and 0 build errors${pkgFilter ? ` in packages matching "${pkgFilter}"` : ""} (${label}; ${totals(run).tests})`;
  const limit = num(p, "limit", 50);
  const out: Out = { source: label, count: `${list.length} failed tests, ${plural(be.length, "build error")}` };
  if (be.length) out.build_errors = buildRows(run, mod, limit);
  // Same message in many tests usually means one cause (a down dependency, a shared fixture).
  const groups = new Map<string, number>();
  for (const f of list) groups.set(f.signature, (groups.get(f.signature) ?? 0) + 1);
  const shared = [...groups.entries()].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]);
  if (shared.length) out.shared_causes = shared.slice(0, 5).map(([sig, n]) => ({ tests: n, message: sig }));
  if (list.length) out.failures = failureRows(list, mod, limit);
  const help = [`Run \`${cmd()} show <test>\` for one test's full output`];
  if (list.length > limit) help.push(`Run with \`--limit ${list.length}\` to see all ${list.length}`);
  out.help = help;
  return out;
}

export function show(args: string[]): Out {
  const p = parseArgs(args, SPECS.show);
  const query = p.positionals[0];
  if (!query) throw new AxiError("a test name is required", "VALIDATION_ERROR", [`Usage: ${SPECS.show.usage}`]);
  const { run, label } = resolveRun(str(p, "input"));
  // `pkg.TestName[/sub]`: package paths have dots too, so split before the test-function prefix.
  const m = /^(.+?)\.((?:Test|Example|Fuzz|Benchmark).*)$/.exec(query);
  const [pkgPart, name] = m ? [m[1], m[2]] : [undefined, query];
  const matches = run.tests.filter((t) => t.name === name && (!pkgPart || t.pkg === pkgPart || t.pkg.endsWith(`/${pkgPart}`)));
  if (matches.length === 0) {
    const close = run.tests.filter((t) => t.name.toLowerCase().includes(name.toLowerCase())).slice(0, 5);
    throw new AxiError(`no test named ${query} in ${label}`, "NOT_FOUND", close.length ? close.map((t) => `${cmd()} show ${t.pkg}.${t.name}`) : [`Run \`${cmd()} failures\` to list failed tests`]);
  }
  if (matches.length > 1) {
    throw new AxiError(`${query} exists in ${matches.length} packages`, "AMBIGUOUS", matches.slice(0, 5).map((t) => `${cmd()} show ${t.pkg}.${t.name}`));
  }
  const t = matches[0];
  const f = failures(run).find((x) => x.pkg === t.pkg && x.test === t.name);
  const text = t.output.join("\n").trim();
  const cut = bool(p, "full") ? { text, truncated: false } : truncate(text, 1500);
  const out: Out = {
    test: { name: t.name, package: t.pkg, status: t.status, took: formatDuration(t.elapsed * 1000), ...(f?.at ? { at: atInModule(f.at, t.pkg, findModule()?.module) } : {}), output: cut.text || "(no output)" },
  };
  const subs = run.tests.filter((x) => x.pkg === t.pkg && x.name.startsWith(`${t.name}/`));
  if (subs.length) out.subtests = subs.slice(0, 30).map((x) => ({ name: x.name.slice(t.name.length + 1), status: x.status }));
  if (cut.truncated) out.help = [`Run \`${cmd()} show ${query} --full\` for all of it`];
  return out;
}

export function slow(args: string[]): Out {
  const p = parseArgs(args, SPECS.slow);
  const { run, label } = resolveRun(str(p, "input"));
  const limit = num(p, "limit", 10);
  const top = run.tests.filter((t) => !t.name.includes("/")).sort((a, b) => b.elapsed - a.elapsed);
  const pk = [...run.packages].filter((x) => x.elapsed > 0).sort((a, b) => b.elapsed - a.elapsed).slice(0, 5);
  return {
    source: label,
    tests: top.slice(0, limit).map((t) => ({ test: t.name, package: t.pkg, took: formatDuration(t.elapsed * 1000), status: t.status })),
    packages: pk.map((x) => ({ package: x.pkg, took: formatDuration(x.elapsed * 1000) })),
  };
}

export async function vet(args: string[]): Promise<Out | string> {
  const p = parseArgs(args, SPECS.vet);
  if (!findModule()) throw new AxiError(`not inside a Go module (no go.mod at or above ${process.cwd()})`, "NOT_FOUND", ["cd into the module, then run again"]);
  const pkgs = p.positionals.length ? p.positionals : ["./..."];
  const goArgs = ["vet", "-json", ...(str(p, "tags") ? ["-tags", str(p, "tags")!] : []), ...pkgs];
  const r = await runGo(goArgs, process.cwd());
  // Go 1.27 writes the JSON to stdout, older Go to stderr: read both.
  const { findings, errors } = parseVet(`${r.stderr}\n${r.stdout}`);
  const command = `go ${goArgs.join(" ")}`;
  if (!findings.length && !errors.length) {
    if (r.code !== 0) throw new AxiError(`go vet failed: ${r.stderr.trim().split("\n")[0] ?? ""}`, "VET_FAILED", ["Check the package pattern"]);
    return `vet: 0 findings in ${pkgs.join(" ")} (${command})`;
  }
  const limit = num(p, "limit", 30);
  const byAnalyzer = new Map<string, number>();
  for (const f of findings) byAnalyzer.set(f.analyzer, (byAnalyzer.get(f.analyzer) ?? 0) + 1);
  const out: Out = { command, count: `${plural(findings.length, "finding")}, ${plural(errors.length, "compile error")}` };
  if (errors.length) out.compile_errors = errors.slice(0, limit).map((e) => ({ at: e.at, message: truncate(e.message, 200).text }));
  if (byAnalyzer.size > 1) out.by_analyzer = [...byAnalyzer.entries()].map(([analyzer, n]) => ({ analyzer, findings: n }));
  if (findings.length) out.findings = findings.slice(0, limit).map((f) => ({ at: f.at, analyzer: f.analyzer, message: truncate(f.message, 200).text }));
  if (findings.length + errors.length > limit) out.help = [`Run with \`--limit ${findings.length + errors.length}\` to see all`];
  return out;
}

export async function setup(args: string[]): Promise<Out | string> {
  const p = parseArgs(args, SPECS.setup);
  if (p.positionals[0] !== "hooks") {
    throw new AxiError(`unknown setup target "${p.positionals[0] ?? ""}"`, "VALIDATION_ERROR", [`Run \`${cmd()} setup hooks\``]);
  }
  const self = (process.argv[1] ?? "").replace(/\\/g, "/");
  if (self.endsWith(`/plugin/${BIN}.mjs`)) {
    return { setup: "nothing to do: the Claude Code plugin already shows this tool's context at session start" };
  }
  const scope = bool(p, "project") ? "project" : "user";
  const errors: string[] = [];
  const before = sessionStartHookStatus({ scope, marker: BIN });
  const snapshot = (st: typeof before) => [st.claude.path, st.codex.path, st.opencode.path].map((f) => (f && existsSync(f) ? readFileSync(f, "utf8") : "")).join("\u0000");
  const was = snapshot(before);
  await installSessionStartHooks({ scope, marker: BIN, binaryNames: [BIN], distEntrypoints: [`dist/bin/${BIN}.js`], onError: (m) => errors.push(m) });
  const status = sessionStartHookStatus({ scope, marker: BIN });
  if (!errors.length && snapshot(status) === was && [status.claude, status.codex, status.opencode].some((x) => x.installed)) {
    return ""; // a repeat with nothing to change is a silent no-op (AXI principle 7)
  }
  const installed = [status.claude, status.codex, status.opencode].filter((s) => s.installed).length;
  if (installed === 0) {
    throw new AxiError(`no session hook was installed (${scope} scope)`, "SETUP_FAILED", [...errors.slice(0, 3), `Install the CLI globally first: \`npm i -g ${BIN}\``]);
  }
  const out: Out = {
    setup: `session hooks installed or already up to date in ${installed} of 3 agents (${scope} scope)`,
    claude: status.claude.installed ? status.claude.path : "not installed",
    codex: status.codex.installed ? status.codex.path : "not installed",
    opencode: status.opencode.installed ? status.opencode.path : "not installed",
    notes: ["If you also use the Claude Code plugin, skip this: the plugin already adds a session hook"],
  };
  if (scope === "project") (out.notes as string[]).push("Codex reads project hooks only with `[features].hooks = true` in your user ~/.codex/config.toml, so that one line is set there");
  return out;
}
