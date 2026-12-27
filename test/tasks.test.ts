import { expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CLI, check, commit, git, plan, root, useRepo, write } from "./repo.ts";

// Bun resets this after each file.
setDefaultTimeout(60_000);

useRepo();

const GENERATED = `tasks:
  generate:
    run: node gen.js
    inputs: [schema/**, gen.js]
    outputs: [gen/out.js]
  test:
    runner: jest
    needs: generate
  use:
    run: node gen/out.js
    needs: generate
    inputs: [src/a.js]
`;
test("generated files: made when a task needs them, and their source reaches the tasks that use them", () => {
  write("runless.yml", GENERATED);
  write("gen.js", 'require("fs").mkdirSync("gen",{recursive:true});require("fs").copyFileSync("schema/s.js","gen/out.js")');
  write("schema/s.js", "1");
  git(root, "checkout", "-q", "main");
  commit();
  git(root, "checkout", "-qB", "work");
  expect(plan().generate).toMatchObject({ action: "skip", reason: "no task needs its files" });

  write("src/a.js", "module.exports = 2;");
  expect(check().tasks.generate.status).toBe("passed");
  expect(existsSync(join(root, "gen/out.js"))).toBe(true);
  write("src/a.js", "module.exports = 3;");
  expect(plan().generate).toMatchObject({ action: "skip", reason: "its files are up to date" });

  write("schema/s.js", "process.exit(1)");
  const tasks = plan();
  expect([tasks.generate.action, tasks.use.action]).toEqual(["full", "full"]);
  expect(tasks.test.tests).toEqual(["src/a.test.js", "src/reader.test.js"]); // no test reaches gen/out.js
  expect(check().tasks.use.status).toBe("failed");
});

test("contains: a changed input counts only when its text matches, before or after", () => {
  write("runless.yml", "tasks:\n  q:\n    run: exit 0\n    inputs: [src/**]\n    contains: gql\\(\n");
  write("src/q.js", "gql(1)");
  commit();
  git(root, "branch", "-f", "main");
  write("src/a.js", "module.exports = 2;");
  expect(plan().q.action).toBe("skip");
  write("src/q.js", "none");
  expect(plan().q.action).toBe("full");
});

test("a task whose need failed is blocked", () => {
  write("runless.yml", "tasks:\n  one:\n    run: exit 1\n  two:\n    run: exit 0\n    needs: one\n");
  const { code, tasks } = check();
  expect(code).toBe(1);
  expect(tasks.two.status).toBe("blocked");
});

test("a change outside the task's folder forces the suite unless inputs leave it out", () => {
  write("app/x.js", "module.exports = 1;");
  write("app/x.test.js", 'test("x", () => expect(require("./x")).toBe(1));');
  write("app/package.json", '{"name":"app","jest":{"transform":{}}}');
  write("lib/y.js", "1");
  const config = (extra: string) => write("runless.yml", `tasks:\n  test:\n    runner: jest\n    cwd: app\n${extra}`);
  config("");
  commit();
  git(root, "branch", "-f", "main");
  write("lib/y.js", "2");
  expect(plan().test.action).toBe("full");
  config('    inputs: ["app/**"]\n');
  commit();
  git(root, "branch", "-f", "main");
  write("lib/y.js", "3");
  expect(plan().test.action).toBe("skip");
});

test("go: a change selects the packages that depend on it", () => {
  for (const [path, text] of Object.entries({
    "go.mod": "module ex\n\ngo 1.22\n",
    "one/one.go": "package one\n\nfunc F() int { return 1 }\n",
    "one/one_test.go": 'package one\n\nimport "testing"\n\nfunc TestF(t *testing.T) { F() }\n',
    "two/two.go": 'package two\n\nimport "ex/one"\n\nfunc G() int { return one.F() }\n',
    "two/two_test.go": 'package two\n\nimport "testing"\n\nfunc TestG(t *testing.T) { G() }\n',
    "three/three.go": "package three\n",
    "three/three_test.go": 'package three\n\nimport "testing"\n\nfunc TestH(t *testing.T) {}\n',
    "runless.yml": "tasks:\n  go:\n    runner: go\n",
  }))
    write(path, text);
  commit();
  git(root, "branch", "-f", "main");
  write("one/one.go", "package one\n\nfunc F() int { return 2 }\n");
  expect(plan().go.tests).toEqual(["ex/one", "ex/two"]);
  expect(check().code).toBe(0);
});

test("init writes a config that loads, and does not overwrite it", () => {
  rmSync(join(root, "runless.yml"));
  write("package.json", '{"name":"x","scripts":{"test":"jest","generate":"node g.js","typecheck":"tsc","dev":"vite"},"jest":{"transform":{}}}');
  git(root, "add", "-A");
  write("web/package.json", '{"scripts":{"lint":"x"}}'); // git does not track it yet
  expect(spawnSync("node", [CLI, "init"], { cwd: root }).status).toBe(0);
  expect(Object.keys(plan())).toEqual(["generate", "test", "typecheck", "web:lint"]);
  expect(readFileSync(join(root, "runless.yml"), "utf8")).toContain("runner: jest");
  expect(spawnSync("node", [CLI, "init"], { cwd: root }).status).toBe(2);
});

test("tests that import a generated file are picked after the generator runs", () => {
  write("runless.yml", GENERATED.replace("gen/out.js]", "gen]"));
  write("gen.js", 'require("fs").mkdirSync("gen",{recursive:true});require("fs").copyFileSync("schema/s.js","gen/out.js")');
  write("schema/s.js", "module.exports = 1;");
  write("src/user.test.js", 'test("u", () => expect(require("../gen/out")).toBe(1));');
  commit();
  git(root, "branch", "-f", "main");
  write("schema/s.js", "module.exports = 2;");
  expect(plan().test).toMatchObject({ action: "partial", reason: "its tests are picked after generate runs" });
  const { tasks } = check();
  expect(tasks.test).toMatchObject({ status: "failed", ran: 2, total: 6 });
  expect(tasks.test.failures[0].file).toBe("src/user.test.js");

  write("schema/s.js", "module.exports = 1;//");
  expect(check().code).toBe(0);
  write("schema/other.js", "a source that does not change the output");
  expect(check().tasks.test.ran).toBe(1); // only the one that reads files
});

test("args takes flags only", () => {
  write("runless.yml", "tasks:\n  t:\n    runner: jest\n    args: [src]\n");
  expect(() => plan()).toThrow('put files and folders in "paths"');
});

test("the output has the first 20 failures without foreign stack lines, and every failed file runs again", () => {
  for (let i = 0; i < 25; i++) write(`src/f${i}.test.js`, 'test("f", () => expect(require("./a")).toBe(1));');
  commit();
  git(root, "branch", "-f", "main");
  write("src/a.js", "module.exports = 2;");
  const { test } = check().tasks;
  expect(test.failures).toHaveLength(20);
  expect(test.moreFailures).toBeGreaterThanOrEqual(5);
  expect(test.failures[0].message).toContain("Received: 2");
  expect(test.failures[0].message).toMatch(/^ +at .*\(src.f\d+\.test\.js:\d+/m);
  expect(test.failures[0].message).not.toMatch(/node_modules|node:|\(<anonymous>\)/);
  write("src/a.js", "module.exports = 1;");
  expect(plan().test.tests.filter((t: string) => /f\d+/.test(t))).toHaveLength(25);
});
