import { expect, test, setDefaultTimeout } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { check, commit, git, plan, root, useRepo, write } from "./repo.ts";

// Bun resets this after each file.
setDefaultTimeout(60_000);

useRepo();

test("nothing changed since the base: every task is skipped", () => {
  const tasks = plan();
  expect(tasks.test.action).toBe("skip");
  expect(tasks.words.action).toBe("skip");
});

test("a changed file selects the tests that import it, and the ones that read files", () => {
  write("src/shared.js", 'module.exports = "new";');
  const { test: t, words } = plan();
  expect(t.action).toBe("partial");
  expect(t.tests).toEqual(["src/b.test.js", "src/reader.test.js", "src/shared.test.js"]);
  expect(words.action).toBe("skip");
});

test("plan does not touch the user's index", () => {
  write("src/a.js", "module.exports = 2;");
  write("src/new.js", "");
  const before = git(root, "status", "--porcelain");
  plan();
  expect(git(root, "status", "--porcelain")).toBe(before);
});

test("a file in no import graph selects the tests that name it", () => {
  write("src/theme.css", "b{}");
  expect(plan().test.tests).toEqual(["src/reader.test.js", "src/style.test.js"]);
  write("src/__snapshots__/a.test.js.snap", "// x");
  expect(plan().test.tests).toContain("src/a.test.js");
});

test.each([
  ["lockfile", () => write("yarn.lock", "x")],
  ["package.json", () => write("package.json", '{"name":"y","jest":{"transform":{}}}')],
  ["test setup", () => write("setup/env.js", "globalThis.x = 1;")],
  ["manual mock", () => write("__mocks__/fs.js", "")],
  ["deleted source", () => rmSync(join(root, "src/shared.js"))],
])("%s forces the whole suite", (_, change) => {
  change();
  expect(plan().test.action).toBe("full");
});

test("a lockfile change also reaches a task with narrow inputs", () => {
  write("yarn.lock", "x");
  expect(plan().words.action).toBe("full");
});

test("what the test setup imports forces the whole suite", () => {
  write("setup/env.js", 'require("../src/shared");');
  commit();
  git(root, "branch", "-f", "main");
  write("src/a.js", "module.exports = 2;");
  expect(plan().test.action).toBe("partial");
  write("src/shared.js", 'module.exports = "new";');
  expect(plan().test).toMatchObject({ action: "full", reason: "the change is part of the test setup, or of what it imports" });

  write("runless.yml", "tasks:\n  test:\n    runner: jest\n    setupImports: false\n");
  commit();
  git(root, "branch", "-f", "main");
  write("src/shared.js", "module.exports = 3;");
  expect(plan().test.action).toBe("partial");
  write("setup/env.js", "");
  expect(plan().test.action).toBe("full");
});

test("folders with brackets, as in file routes", () => {
  write("src/[...slug]/(group)/page.js", "module.exports = 1;");
  write("src/[...slug]/(group)/page.test.js", 'test("p", () => expect(require("./page")).toBe(1));');
  commit();
  git(root, "branch", "-f", "main");
  write("src/[...slug]/(group)/page.js", "module.exports = 2;");
  expect(plan().test.tests).toEqual(["src/[...slug]/(group)/page.test.js", "src/reader.test.js"]);
  expect(check().tasks.test).toMatchObject({ status: "failed", ran: 2 });
});
