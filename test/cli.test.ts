import { beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Runs the built binary against a small Go module made on the fly. Needs `go` on PATH.
const BIN = fileURLToPath(new URL("../dist/bin/gotest-axi.js", import.meta.url));
const hasGo = spawnSync("go", ["version"]).status === 0;
const tmp = () => mkdtempSync(join(tmpdir(), "gotest-axi-"));

function run(args: string[], cwd: string, env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env: { ...process.env, ...env } });
  return { out: r.stdout, err: r.stderr, code: r.status };
}

function module(): string {
  const dir = tmp();
  writeFileSync(join(dir, "go.mod"), "module example.com/shop\n\ngo 1.22\n");
  mkdirSync(join(dir, "cart"));
  writeFileSync(join(dir, "cart", "cart.go"), "package cart\n\nfunc Total(items ...int) int {\n\tt := 0\n\tfor _, i := range items {\n\t\tt += i\n\t}\n\treturn t\n}\n");
  writeFileSync(
    join(dir, "cart", "cart_test.go"),
    [
      'package cart',
      '',
      'import "testing"',
      '',
      'func TestTotal(t *testing.T) {',
      '\tif got := Total(1, 2); got != 4 {',
      '\t\tt.Errorf("Total(1, 2) = %d, want 4", got)',
      '\t}',
      '}',
      '',
      'func TestEmpty(t *testing.T) {',
      '\tif Total() != 0 {',
      '\t\tt.Fatal("empty cart is not 0")',
      '\t}',
      '}',
      '',
    ].join("\n"),
  );
  mkdirSync(join(dir, "util"));
  writeFileSync(join(dir, "util", "util.go"), "package util\n\nfunc Name() string { return \"x\" }\n");
  return dir;
}

describe.skipIf(!hasGo)("gotest-axi against a real module", () => {
  let dir = "";
  const env = { GOTEST_AXI_CACHE: "" };
  beforeAll(() => {
    dir = module();
    env.GOTEST_AXI_CACHE = join(tmp(), "cache");
  });

  it("home says there is no run yet", () => {
    const r = run([], dir, env);
    expect(r.code).toBe(0);
    expect(r.out).toContain("module: example.com/shop");
    expect(r.out).toContain("last_run: none yet");
  });

  it("run shows only the failure, with a module-relative file:line", () => {
    const r = run(["run", "./...", "--count", "1"], dir, env);
    expect(r.code).toBe(0);
    expect(r.out).toContain("result: FAIL");
    expect(r.out).toContain("2 packages: 0 ok, 1 failed, 1 without tests");
    expect(r.out).toContain("2 tests and subtests: 1 passed, 1 failed, 0 skipped");
    expect(r.out).toContain('TestTotal,./cart,"cart/cart_test.go:7","Total(1, 2) = 3, want 4"');
    expect(r.out).toContain("--run '^TestTotal$'");
    expect(r.err).toBe("");
  }, 120_000);

  it("failures, show and home read the saved run", () => {
    expect(run(["failures"], dir, env).out).toContain("1 failed tests, 0 build errors");
    const s = run(["show", "TestTotal"], dir, env);
    expect(s.out).toContain("status: fail");
    expect(s.out).toContain('at: "cart/cart_test.go:7"');
    expect(run([], dir, env).out).toMatch(/last_run: "go test -json -count=1 \.\/\.\.\./);
  });

  it("the hook prints two lines about the last run", () => {
    const r = run(["hook"], dir, env);
    expect(r.out).toContain("1 failed of 2 tests");
    expect(r.out).toMatch(/^help\[3\]: /m);
  });

  it("vet says 0 findings on clean code", () => {
    const r = run(["vet"], dir, env);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^vet: 0 findings in \.\/\.\.\./);
  }, 120_000);

  it("run reports a build error instead of test results", () => {
    const broken = module();
    writeFileSync(join(broken, "util", "util.go"), "package util\n\nfunc Name() string { return missing }\n");
    const r = run(["run", "./util"], broken, { GOTEST_AXI_CACHE: join(tmp(), "c") });
    expect(r.out).toContain("did not build");
    expect(r.out).toMatch(/util\/util\.go:3:\d+","?undefined: missing/);
  }, 120_000);
});

describe.skipIf(!hasGo)("file paths", () => {
  it("points at a shared helper's real file, not a guess in the test's package", () => {
    const dir = module();
    mkdirSync(join(dir, "testutil"));
    writeFileSync(
      join(dir, "testutil", "check.go"),
      'package testutil\n\nimport "testing"\n\nfunc Equal(t *testing.T, got, want int) {\n\tif got != want {\n\t\tt.Errorf("got %d, want %d", got, want)\n\t}\n}\n',
    );
    writeFileSync(
      join(dir, "cart", "cart_test.go"),
      'package cart\n\nimport (\n\t"testing"\n\n\t"example.com/shop/testutil"\n)\n\nfunc TestTotal(t *testing.T) { testutil.Equal(t, Total(1, 2), 4) }\n',
    );
    const r = run(["run", "./cart"], dir, { GOTEST_AXI_CACHE: join(tmp(), "c") });
    expect(r.out).toContain('"testutil/check.go:7"');
  }, 120_000);
});

describe.skipIf(!hasGo)("review regressions", () => {
  it("says FAIL when TestMain exits non-zero with no failed test, and shows the package output", () => {
    const dir = module();
    writeFileSync(join(dir, "cart", "main_test.go"), 'package cart\n\nimport (\n\t"fmt"\n\t"os"\n\t"testing"\n)\n\nfunc TestMain(m *testing.M) {\n\tfmt.Println("database not reachable")\n\tos.Exit(1)\n}\n');
    const r = run(["run", "./cart"], dir, { GOTEST_AXI_CACHE: join(tmp(), "c") });
    expect(r.out).toContain("result: FAIL");
    expect(r.out).toContain("database not reachable");
  }, 120_000);

  it("keeps the last saved run when a new run matches no package", () => {
    const dir = module();
    const env = { GOTEST_AXI_CACHE: join(tmp(), "c") };
    run(["run", "./..."], dir, env);
    expect(run(["run", "./nope"], dir, env).code).toBe(1);
    expect(run(["failures"], dir, env).out).toContain("TestTotal");
  }, 120_000);

  it("names a missing package without an absolute path", () => {
    const dir = module();
    const r = run(["run", "./nope"], dir, { GOTEST_AXI_CACHE: join(tmp(), "c") });
    expect(r.out).toContain("no folder named nope");
    expect(r.out).not.toContain(dir);
  }, 120_000);

  it("says when a crash stopped a package early", () => {
    const dir = module();
    writeFileSync(join(dir, "cart", "crash_test.go"), 'package cart\n\nimport "testing"\n\nfunc TestA(t *testing.T) { panic("boom") }\nfunc TestZ(t *testing.T) {}\n');
    const r = run(["run", "./cart"], dir, { GOTEST_AXI_CACHE: join(tmp(), "c") });
    expect(r.out).toContain("stopped early (tests after the crash never ran)");
    expect(r.out).toMatch(/never_ran\[1\]\{package,count,tests\}:\n {2}\.\/cart,1,TestZ/);
  }, 120_000);

  it("does not call tests excluded by --run or --skip 'never ran'", () => {
    const dir = module();
    writeFileSync(join(dir, "cart", "crash_test.go"), 'package cart\n\nimport "testing"\n\nfunc TestA(t *testing.T) { panic("boom") }\nfunc TestB(t *testing.T) {}\nfunc TestZ(t *testing.T) {}\n');
    const env = { GOTEST_AXI_CACHE: join(tmp(), "c") };
    const onlyA = run(["run", "./cart", "--run", "TestA"], dir, env);
    expect(onlyA.out).not.toContain("never_ran");
    const skipZ = run(["run", "./cart", "--skip", "TestZ"], dir, env);
    expect(skipZ.out).toMatch(/never_ran\[1\]\{package,count,tests\}:\n {2}\.\/cart,\d+,TestB/);
    expect(skipZ.out).not.toMatch(/never_ran[^]*TestZ/);
  }, 120_000);

  it("keeps a test in never_ran when --skip names only its subtests", () => {
    const dir = module();
    writeFileSync(
      join(dir, "cart", "crash_test.go"),
      'package cart\n\nimport "testing"\n\nfunc TestA(t *testing.T) { panic("boom") }\nfunc TestB(t *testing.T) { t.Run("sub", func(t *testing.T) {}) }\n',
    );
    const r = run(["run", "./cart", "--skip", "TestB/sub"], dir, { GOTEST_AXI_CACHE: join(tmp(), "c") });
    expect(r.out).toMatch(/never_ran\[1\]\{package,count,tests\}:\n {2}\.\/cart,\d+,[^\n]*TestB/);
  }, 120_000);

  it("phrases go's no-package errors without raw text", () => {
    const dir = module();
    const r = run(["run", "./internal/..."], dir, { GOTEST_AXI_CACHE: join(tmp(), "c") });
    expect(r.out).toMatch(/no Go packages match \.\/internal\/\.\.\.|no folder named internal/);
    expect(r.out).not.toContain("go: warning");
  }, 120_000);

  it("passes other go test flags after --", () => {
    const dir = module();
    const r = run(["run", "--", "-cover", "./cart"], dir, { GOTEST_AXI_CACHE: join(tmp(), "c") });
    expect(r.out).toContain("command: go test -json -cover ./cart");
  }, 120_000);
});

describe("without a Go module", () => {
  it("reads a UTF-16 log as written by Windows PowerShell", () => {
    const dir = tmp();
    const text = readFileSync(new URL("./fixtures/go125-mixed.jsonl", import.meta.url), "utf8");
    writeFileSync(join(dir, "ps.jsonl"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]));
    const r = run(["failures", "--input", "ps.jsonl"], dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain("3 failed tests, 1 build error");
  });

  it("the hook stays fast next to a huge log", () => {
    const dir = tmp();
    writeFileSync(join(dir, "big.log"), Buffer.alloc(300 * 1024 * 1024, 120));
    const started = Date.now();
    const r = run(["hook"], dir);
    expect(r.out).toBe("");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("the hook points at a go test -json log in the folder", () => {
    const dir = tmp();
    writeFileSync(join(dir, "ci.jsonl"), readFileSync(new URL("./fixtures/go125-mixed.jsonl", import.meta.url)));
    writeFileSync(join(dir, "notes.txt"), "nothing to see");
    const r = run(["hook"], dir);
    expect(r.out).toContain("go test -json log here: ci.jsonl");
    expect(r.out).not.toContain("notes.txt");
  });

  it("home says so plainly, and the hook stays silent", () => {
    const dir = tmp();
    expect(run([], dir).out).toMatch(/module: "?none: no go\.mod/);
    const h = run(["hook", "--anything"], dir);
    expect(h.code).toBe(0);
    expect(h.out + h.err).toBe("");
  });

  it("failures explains how to get a run", () => {
    const r = run(["failures"], tmp());
    expect(r.code).toBe(1);
    expect(r.out).toContain("not inside a Go module");
  });

  it("reads a saved CI log with --input anywhere", () => {
    const dir = tmp();
    const log = join(dir, "ci.jsonl");
    writeFileSync(log, readFileSync(new URL("./fixtures/go125-mixed.jsonl", import.meta.url)));
    const r = run(["failures", "--input", log], dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain("3 failed tests, 1 build error");
    expect(r.out).toContain("undefined: undefinedThing");
  });

  it("rejects plain go test output", () => {
    const dir = tmp();
    writeFileSync(join(dir, "plain.txt"), "--- FAIL: TestX (0.00s)\nFAIL\n");
    const r = run(["failures", "--input", "plain.txt"], dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain("rerun with `-json`");
  });
});

describe("setup hooks", () => {
  it("installs once, then says nothing changed", () => {
    const home = tmp();
    const env = { HOME: home, USERPROFILE: home };
    const first = run(["setup", "hooks"], tmp(), env);
    expect(first.code).toBe(0);
    expect(first.out).toMatch(/installed or already up to date in [1-3] of 3 agents/);
    const second = run(["setup", "hooks"], tmp(), env);
    expect(second.code).toBe(0);
    expect(second.out.trim()).toBe("");
  });
});

describe("AXI contract", () => {
  it("prints the bare version", () => {
    for (const flag of ["--version", "-v", "-V"]) expect(run([flag], tmp()).out.trim()).toBe("0.1.4");
  });

  it("fails loud on an unknown flag (exit 2), listing valid ones", () => {
    const r = run(["run", "--rnu", "x"], tmp());
    expect(r.code).toBe(2);
    expect(r.out).toContain("unknown flag --rnu for `run`");
    expect(r.out).toContain("--run, --skip, --short");
  });

  it("treats Object members as unknown commands", () => {
    expect(run(["constructor"], tmp()).code).toBe(2);
  });

  it("has per-command help with examples", () => {
    const r = run(["vet", "--help"], tmp());
    expect(r.code).toBe(0);
    expect(r.out).toContain("examples:");
  });
});
