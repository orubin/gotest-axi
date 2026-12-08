import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildErrors, counts, failures, parseGoTest, parseVet, signature } from "../src/gotest.js";
import { splitTopLevel } from "../src/commands.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const CWD = "/work/gtx";

describe("parseGoTest on Go 1.25 output (build failure + failing tests + panic)", () => {
  const run = parseGoTest(fixture("go125-mixed.jsonl"), "", CWD);

  it("finds both packages with the right status", () => {
    const byPkg = Object.fromEntries(run.packages.map((p) => [p.pkg, p.status]));
    expect(byPkg).toEqual({ "example.com/gtx/broken": "build-failed", "example.com/gtx/calc": "fail" });
  });

  it("collects the build error from build-output events", () => {
    expect(buildErrors(run)).toEqual([{ pkg: "example.com/gtx/broken", at: "broken/broken.go:3:23", message: "undefined: undefinedThing" }]);
  });

  it("counts tests and subtests", () => {
    expect(counts(run).tests).toEqual({ pass: 1, fail: 4, skip: 0, unfinished: 0 });
  });

  it("reports leaf failures with file:line and message, parent folded into its subtest", () => {
    const f = failures(run, CWD, "/usr/local/go");
    expect(f.map((x) => [x.test, x.at, x.message])).toEqual([
      ["TestAdd", "calc_test.go:7", "Add(2, 2) = 4, want 5"],
      ["TestTable/bad", "calc_test.go:15", "got 3 want 4"],
      ["TestDivPanics", "calc/calc.go:4", "panic: runtime error: integer divide by zero [recovered, repanicked]"],
    ]);
  });

  it("drops the === RUN / --- FAIL framing from test output", () => {
    const t = run.tests.find((x) => x.name === "TestAdd")!;
    expect(t.output).toEqual(["    calc_test.go:7: Add(2, 2) = 4, want 5"]);
  });
});

describe("parseGoTest on Go 1.27 output", () => {
  it("reads build failures, including a vet failure during go test", () => {
    const run = parseGoTest(fixture("go127-buildfail.jsonl"), "", CWD);
    const byPkg = Object.fromEntries(run.packages.map((p) => [p.pkg, p.status]));
    expect(byPkg).toEqual({ "example.com/gtx/broken": "build-failed", "example.com/gtx/calc": "vet-failed" });
    expect(buildErrors(run).map((b) => b.at).sort()).toEqual(["broken/broken.go:3:23", "calc/calc.go:8:47"]);
  });
});

describe("parseGoTest edge cases", () => {
  const ev = (o: object) => JSON.stringify(o);

  it("marks tests a crashed package never finished", () => {
    const text = [
      ev({ Action: "run", Package: "p", Test: "TestSlow" }),
      ev({ Action: "output", Package: "p", Output: "panic: test timed out after 1s\n" }),
      ev({ Action: "fail", Package: "p", Elapsed: 1 }),
    ].join("\n");
    const run = parseGoTest(text);
    expect(run.tests[0].status).toBe("unfinished");
    expect(failures(run)[0].message).toBe("did not finish: panic: test timed out after 1s");
  });

  it("joins a multi-line t.Errorf message", () => {
    const text = [
      ev({ Action: "run", Package: "p", Test: "TestDiff" }),
      ev({ Action: "output", Package: "p", Test: "TestDiff", Output: "    x_test.go:9: mismatch:\n" }),
      ev({ Action: "output", Package: "p", Test: "TestDiff", Output: "        want: 1\n" }),
      ev({ Action: "output", Package: "p", Test: "TestDiff", Output: "        got:  2\n" }),
      ev({ Action: "fail", Package: "p", Test: "TestDiff", Elapsed: 0 }),
      ev({ Action: "fail", Package: "p", Elapsed: 0 }),
    ].join("\n");
    expect(failures(parseGoTest(text))[0]).toMatchObject({ at: "x_test.go:9", message: "mismatch: want: 1 got: 2" });
  });

  it("reads a testify block: Error with expected/actual, no trace path, no diff", () => {
    const out = (o: string) => ev({ Action: "output", Package: "p", Test: "TestEq", Output: o });
    const text = [
      ev({ Action: "run", Package: "p", Test: "TestEq" }),
      out("    eq_test.go:23: \n"),
      out("        \tError Trace:\t/abs/p/eq_test.go:23\n"),
      out("        \tError:      \tNot equal: \n"),
      out('        \t            \texpected: "a[_]"\n'),
      out('        \t            \tactual  : "a_"\n'),
      out("        \t            \t\n"),
      out("        \t            \tDiff:\n"),
      out("        \t            \t--- Expected\n"),
      out("        \tTest:       \tTestEq\n"),
      out("        \tMessages:   \tfilter for the lobby\n"),
      ev({ Action: "fail", Package: "p", Test: "TestEq", Elapsed: 0 }),
      ev({ Action: "fail", Package: "p", Elapsed: 0 }),
    ].join("\n");
    expect(failures(parseGoTest(text))[0]).toMatchObject({
      at: "eq_test.go:23",
      message: 'Not equal: expected: "a[_]" actual : "a_" (filter for the lobby)',
    });
  });

  it("keeps a test failed when one -count iteration failed", () => {
    const text = [
      ev({ Action: "fail", Package: "p", Test: "TestFlaky", Elapsed: 0 }),
      ev({ Action: "pass", Package: "p", Test: "TestFlaky", Elapsed: 0 }),
    ].join("\n");
    expect(parseGoTest(text).tests[0].status).toBe("fail");
  });

  it("points at the failing check, not an earlier t.Log line", () => {
    const out = (o: string) => ev({ Action: "output", Package: "p", Test: "TestLog", Output: o });
    const text = [
      out("    logs_test.go:6: starting the check\n"),
      out("    logs_test.go:9: math is broken: got 3, want 4\n"),
      ev({ Action: "fail", Package: "p", Test: "TestLog", Elapsed: 0 }),
    ].join("\n");
    expect(failures(parseGoTest(text))[0]).toMatchObject({ at: "logs_test.go:9", message: "math is broken: got 3, want 4 (+1 more file:line line: see show)" });
  });

  it("keeps a failed parent that logged its own error next to its failed subtest", () => {
    const text = [
      ev({ Action: "output", Package: "p", Test: "TestParent/child", Output: "    p_test.go:5: child broke\n" }),
      ev({ Action: "fail", Package: "p", Test: "TestParent/child", Elapsed: 0 }),
      ev({ Action: "output", Package: "p", Test: "TestParent", Output: "    p_test.go:9: parent broke after the subtest\n" }),
      ev({ Action: "fail", Package: "p", Test: "TestParent", Elapsed: 0 }),
    ].join("\n");
    expect(failures(parseGoTest(text)).map((f) => f.test)).toEqual(["TestParent/child", "TestParent"]);
  });

  it("reads absolute paths with spaces, and ignores file:line inside prose", () => {
    const run = parseGoTest("", "# p\n/Users/Jane Doe/proj/util.go:3:5: undefined: x\n    see foo.go:12: not a path\n", "/elsewhere");
    expect(buildErrors(run)).toEqual([{ at: "/Users/Jane Doe/proj/util.go:3:5", message: "undefined: x" }]);
  });

  it("finds a subtest's panic, which Go prints under the parent test", () => {
    const out = (t: string, o: string) => ev({ Action: "output", Package: "p", Test: t, Output: o });
    const text = [
      ev({ Action: "fail", Package: "p", Test: "TestMap/nil_input", Elapsed: 0 }),
      out("TestMap", "panic: runtime error: invalid memory address or nil pointer dereference [recovered, repanicked]\n"),
      out("TestMap", "p.mapRow(0x0)\n"),
      out("TestMap", "\t/work/p/mapper.go:16 +0x14\n"),
      ev({ Action: "fail", Package: "p", Test: "TestMap", Elapsed: 0 }),
    ].join("\n");
    expect(failures(parseGoTest(text), "/work")).toEqual([
      expect.objectContaining({ test: "TestMap/nil_input", at: "p/mapper.go:16", message: expect.stringContaining("nil pointer dereference") }),
    ]);
  });

  it("marks a package whose binary died, since later tests never started", () => {
    const text = [
      ev({ Action: "output", Package: "p", Test: "TestPanic", Output: "panic: boom\n" }),
      ev({ Action: "fail", Package: "p", Test: "TestPanic", Elapsed: 0 }),
      ev({ Action: "fail", Package: "p", Elapsed: 0 }),
    ].join("\n");
    expect(parseGoTest(text).packages[0].aborted).toBe("panic: boom");
  });

  it("skips go test's generated _testmain.go when locating a timeout", () => {
    const out = (o: string) => ev({ Action: "output", Package: "p", Test: "TestSlow", Output: o });
    const text = [
      out("panic: test timed out after 1s\n"),
      out("\t/tmp/go-build1/b001/_testmain.go:53 +0x1c\n"),
      out("\t/work/p/slow_test.go:9 +0x20\n"),
      ev({ Action: "fail", Package: "p", Test: "TestSlow", Elapsed: 1 }),
    ].join("\n");
    expect(failures(parseGoTest(text), "/work")[0].at).toBe("p/slow_test.go:9");
  });

  it("marks a package with no test files", () => {
    const run = parseGoTest(ev({ Action: "skip", Package: "p/empty", Elapsed: 0 }));
    expect(run.packages[0].status).toBe("no-tests");
  });

  it("reads compile errors that older Go prints only on stderr", () => {
    const run = parseGoTest("", "# p\n./a.go:5:2: undefined: x\n", "/w");
    expect(buildErrors(run)).toEqual([{ at: "./a.go:5:2", message: "undefined: x" }]);
  });

  it("ignores non-JSON lines and unknown actions", () => {
    const run = parseGoTest(["not json", ev({ Action: "brand-new-action", Package: "p" }), "{broken"].join("\n"));
    expect(run.tests).toHaveLength(0);
  });
});

describe("parseVet", () => {
  for (const [name, label] of [["go125-vet.txt", "Go 1.25 (JSON on stderr)"], ["go127-vet.txt", "Go 1.27 (JSON on stdout)"]]) {
    it(`reads findings and compile errors from ${label}`, () => {
      const { findings, errors } = parseVet(fixture(name), CWD);
      expect(findings).toEqual([
        { pkg: "example.com/gtx/calc", analyzer: "printf", at: "calc/calc.go:8:47", message: "fmt.Sprintf format %s has arg n of wrong type int" },
      ]);
      expect(errors).toEqual([{ at: "broken/broken.go:3:23", message: "undefined: undefinedThing" }]);
    });
  }

  it("survives braces inside a finding's message", () => {
    const text = [
      "{",
      '  "a": { "printf": [ { "posn": "/w/a.go:1:2", "message": "unbalanced { in message" } ] }',
      "}",
      "{",
      '  "b": { "printf": [ { "posn": "/w/b.go:3:4", "message": "other \\" } here" } ] }',
      "}",
    ].join("\n");
    expect(parseVet(text, "/w").findings.map((f) => f.at)).toEqual(["a.go:1:2", "b.go:3:4"]);
  });

  it("returns nothing for clean output", () => {
    expect(parseVet("# p\n{}\n")).toEqual({ findings: [], errors: [] });
  });
});

describe("signature", () => {
  it("lets the same message with different numbers and addresses match", () => {
    expect(signature("dial tcp 10.0.0.1:5432: connect: connection refused at 0xc000123")).toBe(
      signature("dial tcp 10.0.0.9:5433: connect: connection refused at 0xc000999"),
    );
  });
});

describe("splitTopLevel", () => {
  it("splits -run / -skip patterns on top-level slashes only, like go test", () => {
    expect(splitTopLevel("TestX")).toEqual(["TestX"]);
    expect(splitTopLevel("TestX/sub")).toEqual(["TestX", "sub"]);
    expect(splitTopLevel("TestA|TestB/sub")).toEqual(["TestA|TestB", "sub"]);
    expect(splitTopLevel("Test(A/B)")).toEqual(["Test(A/B)"]);
    expect(splitTopLevel("Test[/]x")).toEqual(["Test[/]x"]);
    expect(splitTopLevel("Test\\/x")).toEqual(["Test\\/x"]);
  });
});
