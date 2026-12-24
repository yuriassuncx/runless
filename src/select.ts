import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Task } from "./config.ts";
import { type Change, diff, grepFiles, grepTree } from "./git.ts";
import { matcher } from "./glob.ts";

export interface Selection {
  /** undefined: the whole suite. Otherwise test files (Go: packages), from the task's cwd. */
  tests?: string[];
  total: number;
  reason: string;
}

/** A change here can alter any test, and no import graph shows it. */
const FULL_JS = [
  "**/package.json",
  "**/{package-lock.json,npm-shrinkwrap.json,yarn.lock,pnpm-lock.yaml,bun.lock,bun.lockb}",
  "**/{.npmrc,.yarnrc,.yarnrc.yml,.nvmrc,.node-version,.tool-versions,pnpm-workspace.yaml,bunfig.toml}",
  "**/tsconfig*.json",
  "**/{jest,vitest,vite,babel,swc}.config*",
  "**/{.babelrc,.swcrc}*",
  "**/__mocks__/**",
  "patches/**",
  "runless.yml",
];
const FULL_GO = ["**/{go.mod,go.sum,go.work,go.work.sum}", "runless.yml"];
const fullGlobs = (task: Task) => (task.runner === "go" ? FULL_GO : task.runner ? FULL_JS : [...FULL_JS, ...FULL_GO]);

/** What a task reads that changed: its inputs, the lockfiles and configs, and what its generated files come from. */
export function changesOf(root: string, task: Task, from: string, to: string): Change[] | undefined {
  // with no inputs the task reads everything, and there is nothing to add
  let own = diff(root, from, to, task.inputs.length ? [...fullGlobs(task), ...task.inputs] : []);
  const paths = own?.map((c) => c.path) ?? [];
  if (task.contains && paths.length && !tooLong(paths)) {
    const counts = new Set([from, to].flatMap((tree) => grepFiles(root, tree, task.contains!, paths)));
    const config = matcher(fullGlobs(task));
    own = own!.filter((c) => counts.has(c.path) || config(c.path));
  }
  const generated = task.generators.map((g) => changesOf(root, g, from, to));
  if (!own || generated.includes(undefined)) return undefined;
  const seen = new Set(own.map((c) => c.path));
  return [...own, ...generated.flatMap((list) => list!).filter((c) => !seen.has(c.path) && seen.add(c.path))];
}

/** Code that reads files or starts processes: what it depends on is not in its imports. */
const READS_FILES =
  "['\"](node:)?(fs|fs/promises|child_process)['\"]|import\\.meta\\.glob|require\\.context|Bun\\.(file|spawn|Glob)|from ['\"](globby|fast-glob|glob|execa)['\"]";
const CODE = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];

const CODE_FILE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const DOC = /\.(md|txt)$/;
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const slash = (path: string) => path.split(sep).join("/");
/** Windows refuses a longer command line. */
const MAX_ARGS = 24_000;
export const tooLong = (args: string[]) => args.reduce((n, a) => n + a.length + 3, 0) > MAX_ARGS;

/** The bin script of a package, found from cwd as Node does, to start it without a shell. */
export function binOf(cwd: string, name: string): string {
  const file = createRequire(join(cwd, "noop.js")).resolve(`${name}/package.json`);
  const bin = JSON.parse(readFileSync(file, "utf8")).bin;
  return join(dirname(file), typeof bin === "string" ? bin : bin[name]);
}

const run = async (cwd: string, command: string, args: string[]) =>
  (await promisify(execFile)(command, args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })).stdout;

export interface SelectInput {
  root: string;
  task: Task;
  from: string; // tree
  to: string; // tree
  lastFailed: string[]; // test files, from the task's cwd
}

/** Which tests of a runner task a change needs. Any doubt gives the whole suite. */
export async function select(input: SelectInput): Promise<Selection> {
  const { root, task, from, to } = input;
  const forced = diff(root, from, to, [...fullGlobs(task), ...task.full]);
  if (forced?.length) return { total: 0, reason: `${forced[0]!.path} can affect every test` };
  for (const g of task.generators) {
    const source = changesOf(root, g, from, to)?.[0];
    if (source) return { total: 0, reason: `${source.path} changes the files that ${g.name} writes` };
  }
  const changes = diff(root, from, to, task.inputs) ?? [];
  try {
    return await (task.runner === "go" ? selectGo(input, changes) : selectJs(input, changes));
  } catch (error) {
    return { total: 0, reason: `could not select tests: ${firstLine(error)}` };
  }
}

const firstLine = (error: unknown) => String((error as Error).message ?? error).split("\n")[0]!;

async function selectJs({ root, task, to, lastFailed }: SelectInput, changes: Change[]): Promise<Selection> {
  if (task.runner !== "jest") return { total: 0, reason: `runless cannot select ${task.runner} tests yet` };
  const cwd = join(root, task.cwd);
  const local = (file: string) => slash(relative(cwd, file));
  const code = changes.filter((c) => !DOC.test(c.path));

  const outside = code.find((c) => task.cwd !== "." && !c.path.startsWith(`${task.cwd}/`));
  if (outside) return { total: 0, reason: `${outside.path} is outside ${task.cwd}; declare "inputs" if the tests do not use it` };
  // A deleted test has nothing to run. Any other deleted file may still be imported.
  const gone = code.find((c) => c.deleted && !TEST_FILE.test(c.path));
  if (gone) return { total: 0, reason: `${gone.path} was deleted` };

  const files = code.filter((c) => !c.deleted).map((c) => join(root, c.path));
  const grep = (pattern: string) => grepTree(root, to, pattern, task.cwd, CODE).map((f) => join(root, f));
  // Styles, fixtures and snapshots are in no import graph: take the code that names them instead.
  const names = files.filter((f) => !CODE_FILE.test(f)).map((f) => literal(basename(f, ".snap")));
  if (tooLong([...files, ...names])) return { total: 0, reason: "too many files changed" };
  const snapshots = files.filter((f) => f.endsWith(".snap")).map((f) => join(dirname(f), "..", basename(f, ".snap")));
  const sources = files.filter((f) => CODE_FILE.test(f) || f.endsWith(".json"));
  const inGraph = [...new Set([...sources, ...snapshots, ...(names.length ? grep(names.join("|")) : [])])];
  const readers = grep(READS_FILES);
  if (tooLong(inGraph) || tooLong(readers)) return { total: 0, reason: "too many files to look up" };

  const related = async (list: string[]) => (list.length ? jestList(cwd, ["--findRelatedTests", ...list]) : []);
  const [all, setup, reached, reading] = await Promise.all([jestList(cwd, []), jestSetup(cwd), related(inGraph), related(readers)]);

  const isTest = new Set(all);
  const setupDirs = new Set(setup.map((f) => dirname(f)));
  const touched = files.find((f) => setup.includes(f) || (setupDirs.has(dirname(f)) && !isTest.has(local(f))));
  if (touched) return { total: all.length, reason: `${slash(relative(root, touched))} is part of the test setup` };

  const always = matcher(task.always);
  const declared = task.always.length ? all.filter((t) => always(posix.join(task.cwd, t))) : [];
  const chosen = [...new Set([...reached, ...reading, ...declared, ...lastFailed.filter((t) => isTest.has(t))])].sort();
  if (tooLong(chosen)) return { total: all.length, reason: "too many tests affected" };
  return {
    tests: chosen,
    total: all.length,
    reason: `${reached.length} reached by the change, ${chosen.length - reached.length} that read files or always run`,
  };
}

/** Test files, from cwd. */
const jestList = async (cwd: string, args: string[]) =>
  (JSON.parse(await run(cwd, process.execPath, [binOf(cwd, "jest"), "--listTests", "--json", ...args])) as string[]).map((f) => slash(relative(cwd, f)));

/** Every file the config names (setup, transforms, stubs, environment), outside node_modules. */
async function jestSetup(cwd: string): Promise<string[]> {
  const { configs } = JSON.parse(await run(cwd, process.execPath, [binOf(cwd, "jest"), "--showConfig"]));
  const found = new Set<string>();
  const walk = (value: unknown) => {
    if (typeof value === "string") {
      if (isAbsolute(value) && !value.includes("node_modules") && existsSync(value) && statSync(value).isFile()) found.add(resolve(value));
    } else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(configs);
  return [...found];
}

interface GoPackage {
  ImportPath: string;
  Dir: string;
  Deps?: string[];
  TestImports?: string[];
  XTestImports?: string[];
  TestGoFiles?: string[];
  XTestGoFiles?: string[];
}

async function selectGo({ root, task, to, lastFailed }: SelectInput, changes: Change[]): Promise<Selection> {
  const cwd = join(root, task.cwd);
  // `go list -json` prints objects one after the other
  const packages = JSON.parse(`[${(await run(cwd, "go", ["list", "-json", "./..."])).replace(/^\}\r?\n\{/gm, "},{")}]`) as GoPackage[];
  const tested = packages.filter((p) => p.TestGoFiles?.length || p.XTestGoFiles?.length);
  const dirs = new Map(packages.map((p) => [slash(relative(root, p.Dir)), p.ImportPath]));
  const changed = new Set<string>();
  for (const { path } of changes) {
    // testdata and embedded files belong to the nearest package above them
    let dir = posix.dirname(path);
    while (!dirs.has(dir === "." ? "" : dir) && dir !== ".") dir = posix.dirname(dir);
    const owner = dirs.get(dir === "." ? "" : dir);
    if (owner) changed.add(owner);
    else if (path.endsWith(".go")) return { total: tested.length, reason: `${path} is in no known package` };
  }
  const deps = new Map(packages.map((p) => [p.ImportPath, p.Deps ?? []]));
  const outside = new Set(
    grepTree(root, to, "\"\\.\\./|os/exec", task.cwd, ["_test.go"]).map((f) => dirs.get(posix.dirname(f))),
  );
  const chosen = tested.filter((p) => {
    const direct = [p.ImportPath, ...(p.Deps ?? []), ...(p.TestImports ?? []), ...(p.XTestImports ?? [])];
    return (
      outside.has(p.ImportPath) ||
      lastFailed.includes(p.ImportPath) ||
      direct.some((d) => changed.has(d) || (deps.get(d) ?? []).some((x) => changed.has(x)))
    );
  });
  return {
    tests: chosen.map((p) => p.ImportPath).sort(),
    total: tested.length,
    reason: `packages that use ${changed.size} changed package(s), or read files outside their folder`,
  };
}
