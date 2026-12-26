import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { check, commit, git, plan, root, useRepo, write } from "./repo.ts";

// Bun resets this after each file.
setDefaultTimeout(60_000);

useRepo();

const main = () => {
  commit();
  git(root, "branch", "-f", "main");
};

/** The same small project for Vitest and Bun, with their own test function. */
describe.each(["vitest", "bun"])("%s", (runner) => {
  const from = runner === "bun" ? "bun:test" : "vitest";
  const setup = () => {
    rmSync(join(root, "src"), { recursive: true });
    write("package.json", '{"name":"x","type":"module"}');
    write("runless.yml", `tasks:\n  test:\n    runner: ${runner}\n`);
    write("vitest.config.ts", 'export default { test: { setupFiles: ["./setup/s.ts"], globalSetup: ["./setup/g.ts"] } };');
    write("bunfig.toml", '[test]\npreload = ["./setup/s.ts", "./setup/g.ts"]\n');
    write("tsconfig.json", '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}');
    write("setup/s.ts", 'import "../src/early";');
    write("setup/g.ts", 'import "../src/global";\nexport default () => {};');
    write("src/early.ts", "export {};");
    write("src/global.ts", "export {};");
    write("src/shared.ts", "export const shared = 1;");
    write("src/index.ts", 'export * from "./shared";');
    write("src/lazy.ts", "export const lazy = 1;");
    const t = `import { expect, test } from "${from}";\n`;
    write("src/a.test.ts", `${t}import { shared } from "./index";\ntest("a <1> & 'q'", () => expect(shared).toBe(1));`);
    write("src/b.test.ts", `${t}test("b", async () => expect((await import("./lazy")).lazy).toBe(1));`);
    write("src/[id]/c.test.ts", `${t}import { readFileSync } from "node:fs";\ntest("c", () => expect(readFileSync("data/list.json", "utf8")).toContain("1"));`);
    main();
  };

  test("picks the tests that reach the change, and runs only those", () => {
    setup();
    write("src/shared.ts", "export const shared = 1; // same");
    expect(plan().test).toMatchObject({ action: "partial", total: 3, tests: ["src/[id]/c.test.ts", "src/a.test.ts"] });
    expect(check().tasks.test).toMatchObject({ status: "passed", ran: 2, total: 3 });
    write("src/lazy.ts", "export const lazy = 2;");
    const { code, tasks } = check();
    expect(code).toBe(1);
    expect(tasks.test.failures).toHaveLength(1);
    expect(tasks.test.failures[0]).toMatchObject({ test: "b", file: "src/b.test.ts" });
    expect(tasks.test.failures[0].message).toContain("2");
  });

  test.each(["src/early.ts", "src/global.ts", "setup/g.ts"])("%s belongs to the setup: the whole suite runs", (file) => {
    setup();
    write(file, "export const x = 1;\nexport default () => {};");
    expect(plan().test).toMatchObject({ action: "full", reason: "the change is part of the test setup, or of what it imports" });
  });

  test("setupImports: false leaves out what the setup imports, but not the setup itself", () => {
    setup();
    write("runless.yml", `tasks:\n  test:\n    runner: ${runner}\n    setupImports: false\n`);
    main();
    write("src/early.ts", "export const x = 1;");
    expect(plan().test.tests).toEqual(["src/[id]/c.test.ts"]);
    write("setup/s.ts", "export {};");
    expect(plan().test.action).toBe("full");
  });

  test("a test file that breaks while it loads is reported and runs again", () => {
    setup();
    write("src/b.test.ts", `import { test } from "${from}";\nimport "./lazy";\ntest("b", () => {});\nthrow new Error("boom");`);
    const { code, tasks } = check();
    expect(code).toBe(1);
    expect(tasks.test.failures).toHaveLength(1);
    expect(tasks.test.failures[0]).toMatchObject({ file: "src/b.test.ts" });
    expect(tasks.test.failures[0].message).toContain("boom");
    write("src/shared.ts", "export const shared = 1; // same");
    expect(plan().test.tests).toContain("src/b.test.ts");
  });

  test("paths limit the tests", () => {
    setup();
    write("runless.yml", `tasks:\n  test:\n    runner: ${runner}\n    paths: ["src/a"]\n`);
    main();
    write("src/shared.ts", "export const shared = 1; // same");
    expect(plan().test).toMatchObject({ total: 1, tests: ["src/a.test.ts"] });
  });
});

test("go: failures carry the package, and a file outside every package selects the ones that name it", () => {
  write("go.mod", "module ex\n\ngo 1.22\n");
  write("one/one.go", "package one\n\nfunc F() int { return 1 }\n");
  write("one/one_test.go", 'package one\n\nimport "testing"\n\nfunc TestF(t *testing.T) {\n\tif F() != 1 {\n\t\tt.Fatal("not one")\n\t}\n}\n');
  write("two/two.go", 'package two\n\nconst Dir = "db/migrations"\n');
  write("two/two_test.go", 'package two\n\nimport "testing"\n\nfunc TestG(t *testing.T) {}\n');
  write("migrations/1.sql", "select 1");
  write("Dockerfile", "FROM x");
  write("runless.yml", "tasks:\n  go:\n    runner: go\n");
  main();
  write("one/one.go", "package one\n\nfunc F() int { return 2 }\n");
  const { code, tasks } = check();
  expect(code).toBe(1);
  expect(tasks.go).toMatchObject({ ran: 1, total: 2 });
  expect(tasks.go.failures).toHaveLength(1);
  expect(tasks.go.failures[0]).toMatchObject({ test: "TestF", file: "ex/one" });
  expect(tasks.go.failures[0].message).toContain("not one");
  write("one/one.go", "package one\n\nfunc F() int { return 1 }\n");
  write("Dockerfile", "FROM y");
  expect(plan().go.tests).toEqual(["ex/one"]); // only because it failed last
  write("migrations/1.sql", "select 2");
  expect(plan().go.tests).toEqual(["ex/one", "ex/two"]);
});
