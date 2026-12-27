import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, commit, git, plan, root, useRepo, write } from "./repo.ts";

// Bun resets this after each file.
setDefaultTimeout(90_000);

useRepo();

const graphFile = () => {
  const dir = join(root, ".git/runless");
  const name = existsSync(dir) && readdirSync(dir).find((f) => f.endsWith(".graph.json"));
  return name ? join(dir, name) : undefined;
};
/** The same numbers in each run, so a failure can be repeated. */
const random = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

describe.each(["jest", "vitest", "bun", "go"])("%s", (runner) => {
  const go = runner === "go";
  const N = 12;
  const file = (i: number) => (go ? `m${i}/m.go` : `src/m${i}.${runner === "jest" ? "js" : "ts"}`);
  const testFile = (i: number) => (go ? `m${i}/m_test.go` : `src/m${i}.test.${runner === "jest" ? "js" : "ts"}`);
  // A module imports only modules with a larger number, because Go refuses a cycle.
  const body = (i: number, uses: number[], note: string) =>
    go
      ? `package m${i}\n\nimport (\n${uses.map((u) => `\t_ "x/m${u}"\n`).join("")})\n\n// ${note}\nfunc F() int { return 1 }\n`
      : `${uses.map((u) => (runner === "jest" ? `require("./m${u}");` : `import "./m${u}";`)).join("\n")}\n// ${note}\n${runner === "jest" ? "module.exports" : "export const v"} = 1;\n`;
  const testBody = (i: number) =>
    go
      ? `package m${i}\n\nimport "testing"\n\nfunc TestF(t *testing.T) {\n\tif F() != 1 {\n\t\tt.Fatal()\n\t}\n}\n`
      : `${runner === "jest" ? "" : `import { test } from "${runner === "bun" ? "bun:test" : "vitest"}";\n`}${runner === "jest" ? `require("./m${i}");` : `import "./m${i}";`}\ntest("m${i}", () => {});\n`;

  test("a graph from an earlier run selects the same tests as a new one", () => {
    const next = random(7);
    const pick = (n: number) => Math.floor(next() * n);
    const uses = (i: number) => [...new Set([0, 1].map(() => i + 1 + pick(N - i)).filter((u) => u < N))];
    rmSync(join(root, "src"), { recursive: true });
    write("package.json", '{"name":"x","type":"commonjs","jest":{"transform":{}}}');
    write("runless.yml", `tasks:\n  test:\n    runner: ${runner}\n`);
    if (go) write("go.mod", "module x\n\ngo 1.21\n");
    for (let i = 0; i < N; i++) {
      write(file(i), body(i, uses(i), "first"));
      if (i % 2 === 0) write(testFile(i), testBody(i));
    }
    commit();
    git(root, "branch", "-f", "main");
    write(file(N - 1), body(N - 1, [], "start"));
    expect(check().code).toBe(0);

    for (let step = 0; step < 6; step++) {
      for (let n = 0; n <= pick(2); n++) {
        const i = pick(N);
        write(file(i), body(i, uses(i), `step ${step}`)); // with other imports
      }
      if (step === 3) write(go ? "extra/e.go" : "src/extra.ts", go ? "package extra\n" : "export {};"); // now the old graph is not valid
      const saved = graphFile()!;
      const withSaved = plan().test;
      renameSync(saved, `${saved}.off`);
      const withNew = plan().test;
      renameSync(`${saved}.off`, saved);
      expect([step, withSaved.action, withSaved.tests]).toEqual([step, withNew.action, withNew.tests]);
      if (step % 2) expect(check().code).toBe(0);
    }
  });

  test("the saved graph is used after an edit, and not after a new file or another config", () => {
    rmSync(join(root, "src"), { recursive: true });
    write("package.json", '{"name":"x","type":"commonjs","jest":{"transform":{}}}');
    write("runless.yml", `tasks:\n  test:\n    runner: ${runner}\n`);
    if (go) write("go.mod", "module x\n\ngo 1.21\n");
    for (const i of [1, 2]) write(file(i), body(i, [], "first")), write(testFile(i), testBody(i));
    commit();
    git(root, "branch", "-f", "main");
    write(file(1), body(1, [], "second"));
    expect(check().tasks.test).toMatchObject({ ran: 1, total: 2 });
    // A mark in the file shows which plans read it.
    const saved = JSON.parse(readFileSync(graphFile()!, "utf8"));
    if (go) saved.graph.packages.push({ ...saved.graph.packages[0], ImportPath: "x/mark", Dir: "mark" });
    else saved.graph.tests.push("src/mark.test.ts");
    writeFileSync(graphFile()!, JSON.stringify(saved));

    write(file(2), body(2, [], "third"));
    expect(plan().test.total).toBe(3);
    write("README.md", "a document changes no import");
    expect(plan().test.total).toBe(3);
    write(go ? "extra/e.go" : "src/extra.ts", go ? "package extra\n" : "export {};");
    expect(plan().test.total).toBe(2);
  });
});
