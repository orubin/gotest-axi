import { realpathSync } from "node:fs";
import { relative, isAbsolute } from "node:path";

/** One line of `go test -json` (test2json) output. */
export interface GoEvent {
  Time?: string;
  Action: string;
  Package?: string;
  ImportPath?: string;
  Test?: string;
  Elapsed?: number;
  Output?: string;
  FailedBuild?: string;
}

export type TestStatus = "pass" | "fail" | "skip" | "unfinished";
export type PackageStatus = "ok" | "fail" | "build-failed" | "vet-failed" | "no-tests" | "unfinished";

export interface Diagnostic {
  /** `file:line[:col]`, relative to the working directory when possible. */
  at: string;
  message: string;
}

export interface TestResult {
  pkg: string;
  name: string;
  status: TestStatus;
  elapsed: number;
  /** Output lines without the `=== RUN` / `--- FAIL` framing. */
  output: string[];
}

export interface PackageResult {
  pkg: string;
  status: PackageStatus;
  elapsed: number;
  output: string[];
  buildErrors: Diagnostic[];
  /** The test binary died (panic, os.Exit, -timeout): tests after that point never started. */
  aborted?: string;
  /** go test's own vet run failed: a `# [pkg]` build-output header marks it. */
  vet?: boolean;
}

export interface GoRun {
  packages: PackageResult[];
  tests: TestResult[];
  /** Diagnostics found only on stderr (older Go versions print build errors there). */
  stderrErrors: Diagnostic[];
  started?: string;
}

export interface Failure {
  pkg: string;
  test: string;
  at?: string;
  message: string;
  /** Short key that failures with the same cause share. */
  signature: string;
}

const FRAMING = /^(=== (RUN|PAUSE|CONT|NAME)|--- (PASS|FAIL|SKIP):|PASS$|FAIL$|ok\s|FAIL\s|\?\s)/;
// A path is absolute (it may contain spaces: "/Users/Jane Doe/x.go", "C:\\My Code\\x.go") or relative with no spaces.
const DIAG = /^\s*((?:[A-Za-z]:[\\/]|\/)[^:\n]*?\.go|[^\s:]+\.go):(\d+)(?::(\d+))?:\s*(.*)$/;
const STACK_FILE = /^\s+((?:[A-Za-z]:[\\/]|\/)[^:\n]*?\.go|[^\s:]+\.go):(\d+)/;

/** Parses `go test -json` output (plus its stderr) into packages and tests. Non-JSON lines are ignored. */
export function parseGoTest(jsonl: string, stderr = "", cwd = process.cwd()): GoRun {
  const pkgs = new Map<string, PackageResult>();
  const tests = new Map<string, TestResult>();
  let started: string | undefined;
  const pkgOf = (name: string) => {
    let p = pkgs.get(name);
    if (!p) {
      p = { pkg: name, status: "unfinished", elapsed: 0, output: [], buildErrors: [] };
      pkgs.set(name, p);
    }
    return p;
  };
  for (const line of jsonl.split("\n")) {
    if (!line.startsWith("{")) continue;
    let e: GoEvent;
    try {
      e = JSON.parse(line) as GoEvent;
    } catch {
      continue;
    }
    if (!started && e.Time) started = e.Time;
    // Go 1.24+: build output arrives as its own events, keyed by ImportPath.
    if (e.Action === "build-output" && e.ImportPath) {
      const p = pkgOf(stripTestSuffix(e.ImportPath));
      if (/^# \[/.test(e.Output ?? "")) p.vet = true;
      const d = diagnostic(e.Output ?? "", cwd);
      if (d) p.buildErrors.push(d);
      else if (e.Output && !e.Output.startsWith("#")) p.output.push(e.Output.replace(/\n$/, ""));
      continue;
    }
    if (e.Action === "build-fail" && e.ImportPath) {
      const p = pkgOf(stripTestSuffix(e.ImportPath));
      p.status = p.vet ? "vet-failed" : "build-failed";
      continue;
    }
    if (!e.Package) continue;
    const p = pkgOf(e.Package);
    if (!e.Test) {
      if (e.Action === "output" && e.Output) p.output.push(e.Output.replace(/\n$/, ""));
      if (e.Action === "pass") p.status = "ok";
      if (e.Action === "skip") p.status = "no-tests";
      if (e.Action === "fail") p.status = p.status === "vet-failed" ? "vet-failed" : e.FailedBuild || p.status === "build-failed" ? "build-failed" : "fail";
      if (e.Elapsed !== undefined) p.elapsed = e.Elapsed;
      continue;
    }
    const key = `${e.Package}\u0000${e.Test}`;
    let t = tests.get(key);
    if (!t) {
      t = { pkg: e.Package, name: e.Test, status: "unfinished", elapsed: 0, output: [] };
      tests.set(key, t);
    }
    if (e.Action === "output" && e.Output !== undefined) {
      const text = e.Output.replace(/\n$/, "");
      if (!FRAMING.test(text.trim())) t.output.push(text);
    } else if (e.Action === "pass" || e.Action === "fail" || e.Action === "skip") {
      // With -count > 1 a test reports once per iteration: one failed iteration fails it.
      if (t.status !== "fail") t.status = e.Action;
      t.elapsed = Math.max(t.elapsed, e.Elapsed ?? 0);
    }
  }
  // A binary that died (panic, timeout, os.Exit) never starts the tests after that point: say so.
  for (const p of pkgs.values()) {
    if (p.status !== "fail") continue;
    const all = [...p.output, ...[...tests.values()].filter((t) => t.pkg === p.pkg).flatMap((t) => t.output)];
    const cause = all.find((l) => /^panic: |^panic: test timed out|test timed out after|^exit status \d+$|os\.Exit/.test(l.trim()));
    if (cause) p.aborted = cause.trim().slice(0, 160);
  }
  // A package the run never finished (killed, timed out) leaves its tests unfinished.
  const stderrErrors: Diagnostic[] = [];
  for (const line of stderr.split("\n")) {
    const d = diagnostic(line.replace(/^vet: /, ""), cwd);
    if (d && ![...pkgs.values()].some((p) => p.buildErrors.some((b) => b.at === d.at))) stderrErrors.push(d);
  }
  return { packages: [...pkgs.values()], tests: [...tests.values()], stderrErrors, started };
}

function stripTestSuffix(importPath: string): string {
  // "pkg [pkg.test]" and "pkg.test" both name the test build of pkg.
  return importPath.replace(/\s+\[.*\]$/, "").replace(/\.test$/, "");
}

function diagnostic(line: string, cwd: string): Diagnostic | undefined {
  const m = DIAG.exec(line.trim());
  if (!m) return undefined;
  const [, file, ln, col, message] = m;
  return { at: `${rel(file, cwd)}:${ln}${col ? `:${col}` : ""}`, message: message.trim() };
}

/** A path for agents: relative to `cwd` when inside it, always with `/` (Go on Windows prints `\`). */
function rel(file: string, cwd: string): string {
  if (!isAbsolute(file)) return file.replace(/\\/g, "/");
  // Compare real paths: on macOS /tmp is a link to /private/tmp, and go reports either.
  const r = relative(real(cwd), real(file));
  return (r.startsWith("..") || isAbsolute(r) ? file : r).replace(/\\/g, "/");
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * The failures worth reading: failed tests with no failed subtest (the leaf that holds the message),
 * plus tests that never finished in a package that failed.
 */
export function failures(run: GoRun, cwd = process.cwd(), goroot = process.env.GOROOT): Failure[] {
  const failed = run.tests.filter((t) => t.status === "fail");
  const failedPkgs = new Set(run.packages.filter((p) => p.status === "fail").map((p) => p.pkg));
  // A failed parent folds into its failed subtests, unless it logged an error of its own.
  const leaves = failed.filter(
    (t) => !failed.some((o) => o.pkg === t.pkg && o.name.startsWith(`${t.name}/`)) || t.output.some((l) => DIAG.test(l)),
  );
  const stuck = run.tests.filter((t) => t.status === "unfinished" && failedPkgs.has(t.pkg));
  return [...leaves, ...stuck].map((t) => {
    const { at, message } = explain(t, run, cwd, goroot);
    return { pkg: t.pkg, test: t.name, at, message, signature: signature(message) };
  });
}

function explain(t: TestResult, run: GoRun, cwd: string, goroot: string | undefined): { at?: string; message: string } {
  // A panic in a subtest is printed under its parent test: look up the chain when this test has no panic of its own.
  const chain = [t, ...ancestors(t, run)];
  const withPanic = chain.find((x) => x.output.some((l) => /^panic: /.test(l)));
  const lines = withPanic && !t.output.some((l) => DIAG.test(l)) ? withPanic.output : t.output;
  const panicAt = lines.findIndex((l) => /^panic: /.test(l));
  if (panicAt >= 0) {
    const frame = lines
      .slice(panicAt)
      .map((l) => STACK_FILE.exec(l))
      .find((m) => m && !isGoRuntime(m[1], goroot));
    return { at: frame ? `${rel(frame[1], cwd)}:${frame[2]}` : undefined, message: lines[panicAt].trim() };
  }
  // t.Log and t.Error lines look alike: the last file:line is usually the failing check.
  const diagLines = lines.map((l, i) => (DIAG.test(l) ? i : -1)).filter((i) => i >= 0);
  const errorish = diagLines.filter((i) => /\b(want|got|expected|actual|error|fail|mismatch|not equal|should|must)\b/i.test(lines[i]) || testifyMessage(lines, i + 1));
  const order = [...(errorish.length ? errorish.slice(-1) : []), ...diagLines.slice().reverse()];
  for (const i of order) {
    const m = DIAG.exec(lines[i]);
    if (!m) continue;
    const testify = testifyMessage(lines, i + 1);
    if (testify) return { at: `${rel(m[1], cwd)}:${m[2]}`, message: [m[4].trim(), testify].filter(Boolean).join(" ") };
    // A t.Errorf message can continue on the next, deeper-indented lines.
    const indent = lines[i].search(/\S/);
    const more: string[] = [];
    for (let j = i + 1; j < lines.length && more.length < 4; j += 1) {
      if (DIAG.test(lines[j]) || lines[j].search(/\S/) <= indent) break;
      more.push(lines[j].trim());
    }
    const others = diagLines.length - 1;
    const note = others > 0 ? ` (+${others} more file:line line${others === 1 ? "" : "s"}: see show)` : "";
    return { at: `${rel(m[1], cwd)}:${m[2]}`, message: [m[4].trim(), ...more].filter(Boolean).join(" ").replace(/\s+/g, " ") + note };
  }
  if (t.status === "unfinished") {
    const pkgOut = run.packages.find((p) => p.pkg === t.pkg)?.output ?? [];
    const reason = pkgOut.find((l) => /^panic: |test timed out/.test(l));
    return { message: reason ? `did not finish: ${reason.trim()}` : "did not finish: the test binary stopped while it was running" };
  }
  const text = lines.map((l) => l.trim()).filter(Boolean);
  return { message: text[0] ?? "failed with no output" };
}

const TESTIFY_LABEL = /^\s*\t(Error Trace|Error|Test|Messages):\s*\t?(.*)$/;
const TESTIFY_MORE = /^\s*\t\s+\t(.*)$/;

/**
 * testify's assert/require block (`Error Trace:`, `Error:`, `Test:`, `Messages:`): keeps the Error text with its
 * expected/actual lines and the Messages, drops the trace path, the Test echo and the Diff.
 */
function testifyMessage(lines: string[], start: number): string | undefined {
  if (!lines.slice(start, start + 2).some((l) => /\tError Trace:\t/.test(l))) return undefined;
  const parts: string[] = [];
  let label = "";
  for (let j = start; j < lines.length; j += 1) {
    const lm = TESTIFY_LABEL.exec(lines[j]);
    if (lm) {
      label = lm[1];
      if ((label === "Error" || label === "Messages") && lm[2].trim()) parts.push(label === "Messages" ? `(${lm[2].trim()})` : lm[2].trim());
      continue;
    }
    const more = TESTIFY_MORE.exec(lines[j]);
    if (!more) break;
    if (label !== "Error") continue;
    const text = more[1].trim();
    if (/^Diff:?$/.test(text)) label = "Diff";
    else if (text) parts.push(text);
  }
  return parts.join(" ").replace(/\s+/g, " ") || undefined;
}

function ancestors(t: TestResult, run: GoRun): TestResult[] {
  const out: TestResult[] = [];
  const parts = t.name.split("/");
  for (let i = parts.length - 1; i > 0; i -= 1) {
    const name = parts.slice(0, i).join("/");
    const p = run.tests.find((x) => x.pkg === t.pkg && x.name === name);
    if (p) out.push(p);
  }
  return out;
}

function isGoRuntime(file: string, goroot: string | undefined): boolean {
  const f = file.replace(/\\/g, "/");
  if (goroot && f.startsWith(goroot.replace(/\\/g, "/"))) return true;
  // _testmain.go is generated by go test: a timeout's frame there says nothing about your code.
  return /\/src\/(runtime|testing|reflect|sync)\//.test(f) || /\/go\/src\/[a-z]+\//.test(f) || f.includes("/pkg/mod/") || f.endsWith("_testmain.go");
}

export function signature(message: string): string {
  return message
    .replace(/0x[0-9a-f]+/gi, "<addr>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\d+(\.\d+)?/g, "N")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

export interface Counts {
  packages: Record<PackageStatus, number>;
  tests: Record<TestStatus, number>;
}

/** Counts top-level tests and subtests alike, as `go test -v` lists them. */
export function counts(run: GoRun): Counts {
  const packages = { ok: 0, fail: 0, "build-failed": 0, "vet-failed": 0, "no-tests": 0, unfinished: 0 } as Record<PackageStatus, number>;
  for (const p of run.packages) packages[p.status] += 1;
  const tests = { pass: 0, fail: 0, skip: 0, unfinished: 0 } as Record<TestStatus, number>;
  for (const t of run.tests) tests[t.status] += 1;
  return { packages, tests };
}

/** All build errors: from build-output events and from stderr. */
export function buildErrors(run: GoRun): (Diagnostic & { pkg?: string })[] {
  return [
    ...run.packages.flatMap((p) => p.buildErrors.map((b) => ({ ...b, pkg: p.pkg }))),
    ...run.stderrErrors,
  ];
}

// ---------------------------------------------------------------------------
// go vet -json

export interface VetFinding {
  pkg: string;
  analyzer: string;
  at: string;
  message: string;
}

/**
 * Parses `go vet -json` stderr: `# pkg` headers, one JSON object per package
 * ({ pkg: { analyzer: [{ posn, message }] } }), and `vet: file:line: msg` type errors.
 */
export function parseVet(stderr: string, cwd = process.cwd()): { findings: VetFinding[]; errors: Diagnostic[] } {
  const findings: VetFinding[] = [];
  const errors: Diagnostic[] = [];
  let buf = "";
  let depth = 0;
  for (const line of stderr.split("\n")) {
    if (depth === 0 && !line.trimStart().startsWith("{")) {
      if (line.startsWith("#")) continue;
      const d = diagnostic(line.replace(/^vet: /, ""), cwd);
      if (d) errors.push(d);
      continue;
    }
    buf += `${line}\n`;
    depth += braceDelta(line);
    if (depth === 0) {
      try {
        const obj = JSON.parse(buf) as Record<string, Record<string, { posn?: string; message?: string }[] | { error?: string }>>;
        for (const [pkg, analyzers] of Object.entries(obj)) {
          for (const [analyzer, list] of Object.entries(analyzers)) {
            if (!Array.isArray(list)) continue;
            for (const f of list) {
              const posn = f.posn ?? "";
              const m = /^(.*\.go):(\d+)(?::(\d+))?$/.exec(posn);
              findings.push({
                pkg,
                analyzer,
                at: m ? `${rel(m[1], cwd)}:${m[2]}${m[3] ? `:${m[3]}` : ""}` : posn,
                message: f.message ?? "",
              });
            }
          }
        }
      } catch {
        // a malformed block: skip it rather than fail the whole report
      }
      buf = "";
    }
  }
  return { findings, errors };
}

/** `{` minus `}` in a line of JSON, ignoring braces inside strings. */
function braceDelta(line: string): number {
  let delta = 0;
  let inString = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (inString) {
      if (c === "\\") i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") delta += 1;
    else if (c === "}") delta -= 1;
  }
  return delta;
}
