import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { parseConfig } from "../src/config.ts";
import { bunOf } from "../src/runners.ts";
import { CLI, check, cli, commit, git, plan, root, useRepo, write } from "./repo.ts";

// Bun resets this after each file.
setDefaultTimeout(60_000);

useRepo();

const main = () => {
  commit();
  git(root, "branch", "-f", "main");
};

test("the git settings of the user do not change the selection", () => {
  for (const [key, value] of [["color.ui", "always"], ["color.grep", "always"], ["core.autocrlf", "true"], ["core.safecrlf", "true"], ["log.showSignature", "true"]])
    git(root, "config", key!, value!);
  write("src/a.js", "module.exports = 2;\n");
  expect(plan().test.tests).toEqual(["src/a.test.js", "src/reader.test.js"]);
});

test("a repository opened through a link", () => {
  const link = join(mkdtempSync(join(tmpdir(), "runless-link-")), "link");
  symlinkSync(root, link, "junction");
  try {
    write("src/a.js", "module.exports = 2;");
    expect(cli(["check"], link).tasks.test).toMatchObject({ status: "passed", ran: 2 });
    expect(cli(["check"], join(link, "src")).tasks.test.status).toBe("skipped"); // the same result, from a folder inside it
    write("setup/env.js", "1;");
    expect(cli(["plan"], link).tasks.test.action).toBe("full");
  } finally {
    rmSync(link, { force: true });
  }
});

test("the same folder can be written in many ways", () => {
  const inputs = (text: string) => parseConfig(`tasks:\n  t:\n    run: x\n    inputs: ['${text}']\n`).tasks[0]!.inputs;
  for (const text of ["docs", "docs/", "./docs", ".\\docs\\"]) expect(inputs(text)).toEqual(["docs", "docs/**"]);
  for (const text of ["docs/**", "./docs/**", "docs\\**"]) expect(inputs(text)).toEqual(["docs/**"]);
  expect(inputs("!docs")).toEqual(["!docs", "!docs/**"]);
  const cwd = (text: string) => parseConfig(`tasks:\n  t:\n    run: x\n    cwd: '${text}'\n`).tasks[0]!.cwd;
  for (const text of ["apps/web", "./apps/web/", "apps\\web"]) expect(cwd(text)).toBe("apps/web");
  expect(cwd("./")).toBe(".");
  expect(() => cwd("../other")).toThrow("must be a folder of the repository");

  write("runless.yml", "tasks:\n  w:\n    run: exit 0\n    inputs: [docs]\n");
  main();
  write("docs/a.md", "new");
  expect(plan().w.action).toBe("full");
});

test("init in a monorepo with equal folder names and a broken package.json", () => {
  rmSync(join(root, "runless.yml"));
  for (const dir of ["apps/web", "libs/web", "libs/ui"]) write(`${dir}/package.json`, '\uFEFF{"scripts":{"lint":"x"}}');
  write("template/package.json", "{{ not json }}");
  expect(spawnSync("node", [CLI, "init"], { cwd: root, encoding: "utf8" }).stderr).toBe("");
  expect(Object.keys(plan())).toEqual(["apps/web:lint", "ui:lint", "libs/web:lint"]);
});

test("a change in a submodule runs every test", () => {
  write("sub/x.js", "1");
  const sub = join(root, "sub");
  git(sub, "init", "-q");
  git(sub, "add", "-A");
  git(sub, "commit", "-qm", "1");
  main();
  write("sub/x.js", "22");
  git(sub, "commit", "-qam", "2");
  expect(plan().test).toMatchObject({ action: "full", reason: "sub is another repository, such as a submodule" });
});

test("a runner that is not installed gives a clear error", () => {
  rmSync(join(root, "node_modules"));
  write("src/a.js", "module.exports = 2;");
  const { status, stderr } = spawnSync("node", [CLI, "check"], { cwd: root, encoding: "utf8" });
  expect([status, stderr]).toEqual([2, expect.stringContaining("jest is not installed for")]);
});

test("a process left behind does not hold the check", () => {
  write("left.js", `require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { cwd: ${JSON.stringify(tmpdir())}, detached: true, stdio: "inherit" }).unref(); console.log("é".repeat(100000)); process.exitCode = 1;`);
  write("runless.yml", "tasks:\n  left:\n    run: node left.js\n");
  const start = Date.now();
  const { left } = check().tasks;
  expect(Date.now() - start).toBeLessThan(15_000);
  expect(left.failures[0].message).toMatch(/^é+$/);
});

test("Bun is found where npm puts it", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "runless-bun-")));
  const file = join(dir, process.platform === "win32" ? "node_modules/bun/bin/bun.exe" : "bun");
  if (process.platform === "win32") write("node_modules/bun/bin/bun.exe", "", dir);
  writeFileSync(join(dir, process.platform === "win32" ? "bun.cmd" : "bun"), "");
  const before = process.env.PATH;
  process.env.PATH = ["", join(dir, "none"), dir].join(delimiter);
  try {
    expect(bunOf(root)).toBe(file);
  } finally {
    process.env.PATH = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Windows and macOS find foo.ts for "./Foo". The change must still reach the test. */
describe.each(["jest", "vitest", "bun"])("%s", (runner) => {
  test("an import with other capital letters", () => {
    if (!existsSync(join(root, "SRC"))) return; // here the import is an error
    rmSync(join(root, "src"), { recursive: true });
    const from = { jest: "", vitest: 'import { expect, test } from "vitest";', bun: 'import { expect, test } from "bun:test";' }[runner]!;
    const load = (path: string, name: string) => (runner === "jest" ? `const { ${name} } = require("${path}");` : `import { ${name} } from "${path}";`);
    const ext = runner === "jest" ? "js" : "ts";
    write(`src/foo.${ext}`, runner === "jest" ? "exports.foo = 1;" : "export const foo = 1;");
    write(`src/foo.test.${ext}`, `${from}\n${load("./Foo", "foo")}\ntest("foo", () => expect(foo).toBe(1));`);
    write("package.json", '{"name":"x","jest":{"transform":{}}}');
    write("runless.yml", `tasks:\n  test:\n    runner: ${runner}\n`);
    main();
    write(`src/foo.${ext}`, runner === "jest" ? "exports.foo = 2;" : "export const foo = 2;");
    expect(plan().test.tests).toEqual([`src/foo.test.${ext}`]);
  });
});
