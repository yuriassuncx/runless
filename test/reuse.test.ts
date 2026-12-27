import { expect, test, setDefaultTimeout } from "bun:test";
import { mkdtempSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, cli, commit, git, linkModules, made, plan, root, useRepo, write } from "./repo.ts";

// Bun resets this after each file.
setDefaultTimeout(60_000);

useRepo();

test("a green result is reused, and any change to the inputs ends it", () => {
  write("src/a.js", "module.exports = 2;");
  const first = check();
  expect(first.code).toBe(0);
  expect(first.tasks.test).toMatchObject({ status: "passed", ran: 2, total: 5 });
  expect(check().tasks.test.status).toBe("skipped");
  commit(); // same content
  expect(plan().test.action).toBe("skip");
  write("src/b.js", 'module.exports = "again";');
  expect(plan().test.tests).toEqual(["src/b.test.js", "src/reader.test.js"]); // only since the last green
});

test("a failure is reported, never reused, and runs again until it passes", () => {
  write("src/a.js", "module.exports = 0;");
  write("docs/a.md", "bad");
  const first = check();
  expect(first.code).toBe(1);
  expect(first.tasks.words.status).toBe("failed");
  expect(first.tasks.test.failures).toHaveLength(1);
  expect(first.tasks.test.failures[0]).toMatchObject({ test: "a", file: "src/a.test.js" });
  expect(check().code).toBe(1);
  write("src/b.js", 'module.exports = "other";');
  expect(plan().test.tests).toContain("src/a.test.js");
  write("src/a.js", "module.exports = 1;");
  write("docs/a.md", "fine");
  expect(check().code).toBe(0);
});

test("--all does not trust the base or a partial result, and accepts a full one", () => {
  write("src/a.js", "module.exports = 2;");
  check();
  expect(plan("--all").test.action).toBe("full");
  expect(check("--all").tasks.test.ran).toBe(5);
  expect(plan("--all").test.action).toBe("skip");
});

test("worktrees share results", () => {
  write("src/a.js", "module.exports = 2;");
  commit();
  check("--all");
  const other = mkdtempSync(join(tmpdir(), "runless-test-"));
  made.push(other);
  git(root, "worktree", "add", "-q", "--detach", other, "HEAD");
  linkModules(other);
  expect(cli(["plan", "--all"], other).tasks.test.action).toBe("skip");
});

test("an ignored .env is part of the result", () => {
  write("src/a.js", "module.exports = 2;");
  check("--all");
  write(".env", "A=1");
  expect(plan("--all").test.action).toBe("full");
});

test("files edited during the run are not recorded as passed", () => {
  write("runless.yml", "tasks:\n  t:\n    run: node edit.js\n");
  write("edit.js", 'require("fs").writeFileSync("src/a.js", String(Math.random()))');
  expect(check().tasks.t.status).toBe("passed");
  expect(plan().t.action).toBe("full");
});

test("an edit that keeps the size and the date of a file is seen", () => {
  git(root, "config", "core.trustctime", "false");
  const second = Math.floor(Date.now() / 1000) - 60;
  const touch = (path: string) => utimesSync(join(root, path), second, second);
  touch("src/a.js");
  git(root, "add", "-A"); // the index now has the date of the file
  touch(".git/index");
  write("src/a.js", "module.exports = 'A';");
  touch("src/a.js");
  expect(plan().test.tests).toEqual(["src/a.test.js", "src/reader.test.js"]);
});

test("the tests that the change reaches run first, and the others wait while one fails", () => {
  write("src/reader.test.js", 'test("reads", () => expect(require("fs").readFileSync("data/list.json", "utf8")).toContain("2"));');
  for (let i = 0; i < 9; i++) write(`src/reader${i}.test.js`, 'require("fs"); test("r", () => {});');
  commit();
  git(root, "branch", "-f", "main");
  write("src/a.js", "module.exports = 0;");
  const first = check().tasks.test;
  expect(first).toMatchObject({ status: "failed", ran: 1, waiting: 10 });
  expect(first.failures).toHaveLength(1);
  write("src/a.js", "module.exports = 1; // fixed");
  const second = check().tasks.test; // now the ones that waited run, and one fails
  expect(second).toMatchObject({ status: "failed", ran: 11, total: 14 });
  expect(second.failures).toEqual([expect.objectContaining({ file: "src/reader.test.js" })]);
  expect(plan().test.tests).toHaveLength(11);
});
