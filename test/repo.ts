import { afterAll, beforeEach, setDefaultTimeout } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

setDefaultTimeout(60_000);
export const CLI = resolve(import.meta.dir, "../src/cli.ts");
export const made: string[] = [];
export let root: string;

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export const write = (path: string, text: string, cwd = root) => {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
};
export const linkModules = (cwd: string) => symlinkSync(resolve(import.meta.dir, "../node_modules"), join(cwd, "node_modules"), "junction");
export const commit = () => {
  git(root, "add", "-A");
  git(root, "commit", "-qm", "c");
};
export function cli(args: string[], cwd = root) {
  const r = spawnSync("node", [CLI, ...args, "--json"], { cwd, encoding: "utf8" });
  if (r.status === 2) throw new Error(r.stderr);
  const data = JSON.parse(r.stdout);
  return { code: r.status, tasks: Object.fromEntries(data.tasks.map((t: any) => [t.task, t])) as Record<string, any> };
}
export const plan = (...args: string[]) => cli(["plan", ...args]).tasks;
export const check = (...args: string[]) => cli(["check", ...args]);

export const pair = (name: string, body = `module.exports = "${name}";`) => {
  write(`src/${name}.js`, body);
  write(`src/${name}.test.js`, `test("${name}", () => expect(require("./${name}")).toBeTruthy());`);
};

/** A new repository for each test: "main" is the base and "work" is checked out. */
export const useRepo = () => {
  beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "runless-test-"));
  made.push(root);
  git(root, "init", "-q", "-b", "main");
  linkModules(root);
  write(".gitignore", "node_modules\ngen\n.env\n");
  write("package.json", '{"name":"x","jest":{"transform":{},"setupFiles":["./setup/env.js"]}}');
  write("setup/env.js", "");
  write("runless.yml", "tasks:\n  test:\n    runner: jest\n  words:\n    run: node words.js\n    inputs: [docs/**, words.js]\n");
  write("words.js", 'process.exit(require("fs").readFileSync("docs/a.md", "utf8").includes("bad") ? 1 : 0)');
  write("docs/a.md", "good\n");
  pair("a");
  pair("b", 'module.exports = "b" + require("./shared");');
  pair("shared");
  write("data/list.json", "[1]");
  write("src/reader.test.js", 'test("reads", () => expect(require("fs").readFileSync("data/list.json", "utf8")).toContain("1"));');
  write("src/style.test.js", 'test("style", () => expect("./theme.css").toBeTruthy());');
  write("src/theme.css", "a{}");
  commit();
  git(root, "checkout", "-qb", "work");
});
  afterAll(() => {
  for (const dir of made) {
    rmSync(join(dir, "node_modules"), { force: true, recursive: false });
    rmSync(dir, { recursive: true, force: true });
  }
});

};
