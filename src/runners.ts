import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, sep } from "node:path";
import { promisify } from "node:util";
import type { Task } from "./config.ts";

// Each runner gives its own import graph, and the same code here finds which tests reach a file.

/** Every path is from the folder of the task, with forward slashes. Packages are not in it. */
export interface Graph {
  tests: string[];
  setup: string[]; // what runs before every test
  imports: Record<string, string[]>;
  triggers?: string[]; // globs, for absolute paths, that force every test
}
export interface Question {
  cwd: string;
  task: Task;
  tracked: string[];
}

/** These files, and every file that imports one of them, directly or not. */
export function reach({ imports }: Graph, files: string[]): Set<string> {
  const users = new Map<string, string[]>();
  for (const [file, list] of Object.entries(imports))
    for (const used of list) {
      const known = users.get(used);
      if (known) known.push(file);
      else users.set(used, [file]);
    }
  const found = new Set(files);
  for (const file of found) for (const user of users.get(file) ?? []) found.add(user);
  return found;
}

export const slash = (path: string) => path.split(sep).join("/");
/** Windows refuses a longer command line. */
const MAX_ARGS = 24_000;
export const tooLong = (args: string[]) => args.reduce((n, a) => n + a.length + 3, 0) > MAX_ARGS;

/** The bin script of a package, found from cwd as Node does, to start it without a shell. */
export function binOf(cwd: string, name: string): string {
  let file: string;
  try {
    file = createRequire(join(cwd, "noop.js")).resolve(`${name}/package.json`);
  } catch {
    throw new Error(`${name} is not installed for ${cwd}: install the dependencies of the project first`);
  }
  const bin = JSON.parse(readFileSync(file, "utf8")).bin;
  return join(dirname(file), typeof bin === "string" ? bin : bin[name]);
}

/** Bun from PATH, or else the one of the project. On Windows npm installs a "bun.cmd", which starts only in a shell: take the program behind it. */
export function bunOf(cwd: string): string {
  const names = process.platform === "win32" ? ["bun.exe", "node_modules/bun/bin/bun.exe", "../bun/bin/bun.exe"] : ["bun"];
  const inPath = (process.env.PATH ?? "").split(delimiter).filter(Boolean).flatMap((dir) => names.map((name) => join(dir, name)));
  return inPath.find((file) => statSync(file, { throwIfNoEntry: false })?.isFile()) ?? binOf(cwd, "bun");
}

export async function run(cwd: string, command: string, args: string[], input = "", timeout = 0): Promise<string> {
  const running = promisify(execFile)(command, args, { cwd, env: { ...process.env, PWD: cwd }, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout });
  running.child.stdin!.on("error", () => {}); // it ended without reading: its exit code says why
  running.child.stdin!.end(input);
  return (await running).stdout;
}

// These run inside the project, with its own Jest, Vitest or Bun. They read the question from stdin.
const MARK = "\n@runless ";
const ask = async (command: string, args: string[], { cwd, task, tracked }: Question): Promise<Graph> => {
  const out = await run(cwd, command, args, JSON.stringify({ args: task.args, paths: task.paths, tracked }), 120_000);
  const at = out.lastIndexOf(MARK);
  if (at < 0) throw new Error("the test runner gave no answer");
  return JSON.parse(out.slice(at + MARK.length));
};
const READ_QUESTION = `
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
process.execArgv = []; // or a worker that the runner starts would run this script again
const q = JSON.parse(readFileSync(0, "utf8"));
const root = realpathSync.native(process.cwd()); // runners know files by their real path
const local = (f) => relative(f.startsWith(root) ? root : process.cwd(), f).replaceAll("\\\\", "/");
const outside = (f) => /[\\\\/]node_modules[\\\\/]/.test(f);
const answer = (a) => process.stdout.write(${JSON.stringify(MARK)} + JSON.stringify(a), () => process.exit(0));
`;

const JEST = `${READ_QUESTION}
import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
process.env.NODE_ENV ??= "test"; // as the command of Jest does
const jest = createRequire(createRequire(join(process.cwd(), "noop.js")).resolve("jest/package.json"));
const core = createRequire(jest.resolve("@jest/core"));
const cli = dirname(jest.resolve("jest-cli/package.json"));
const { buildArgv } = jest(["build/run.js", "build/cli/index.js"].map((f) => join(cli, f)).find(existsSync) ?? cli); // Jest 29, before it, after it
const { SearchSource } = jest("@jest/core");
const Runtime = core("jest-runtime").default ?? core("jest-runtime");
const argv = await buildArgv([...q.args, ...q.paths]);
const { globalConfig, configs } = await core("jest-config").readConfigs(argv, [process.cwd()]);
if (globalConfig.filter || argv.selectProjects || argv.ignoreProjects) throw new Error("runless cannot list the tests of a Jest filter");

// Every file that the config names: setup, transforms, stubs, environment.
const setup = new Set();
const walk = (v) => {
  if (typeof v === "string") isAbsolute(v) && !outside(v) && existsSync(v) && statSync(v).isFile() && setup.add(local(resolve(v)));
  else if (v && typeof v === "object") Object.values(v).forEach(walk);
};
walk(configs);
const tests = new Set(), imports = {};
for (const config of configs) {
  const context = await Runtime.createContext(config, { console, maxWorkers: globalConfig.maxWorkers, watch: false, watchman: globalConfig.watchman });
  const source = new SearchSource(context);
  for (const { path } of (await source.getTestPaths(globalConfig, config)).tests) tests.add(local(path));
  const resolver = await source._getOrBuildDependencyResolver();
  for (const file of context.hasteFS.getAbsoluteFileIterator()) {
    if (outside(file)) continue;
    const used = resolver.resolve(file, { skipNodeResolution: config.skipNodeResolution }).filter((f) => !outside(f)).map(local);
    if (used.length) imports[local(file)] = [...new Set([...(imports[local(file)] ?? []), ...used])];
  }
}
answer({ tests: [...tests], setup: [...setup], imports });
`;

const VITEST = `${READ_QUESTION}
import { join } from "node:path";
import { createVitest, parseCLI } from "vitest/node";
const { options } = parseCLI(["vitest", "run", ...q.args]);
const v = await createVitest("test", { ...options, watch: false, run: true });
if (v.projects.some((p) => p.config.includeSource?.length)) throw new Error("tests inside source files are not supported yet");
// As Vitest itself does for "related", for which it has no public way to give the graph.
const transform = (p, id) =>
  p.vitenode
    ? (p.vite.moduleGraph.getModuleById(id)?.ssrTransformResult ?? p.vitenode.transformRequest(id)) // before Vitest 4
    : (p.vite.environments.ssr.moduleGraph.getModuleById(id)?.transformResult ?? p.vite.environments.ssr.transformRequest(id));
const imports = {};
const add = async (p, seen, id) => {
  if (seen.has(id)) return;
  seen.add(id);
  const result = await transform(p, id);
  const used = [];
  for (const dep of [...(result?.deps ?? []), ...(result?.dynamicDeps ?? [])]) {
    const [file, query] = (dep.startsWith("/@fs/") ? dep.slice(process.platform === "win32" ? 5 : 4) : join(p.config.root, dep).replaceAll("\\\\", "/")).split("?");
    if (outside(file) || !existsSync(file)) continue;
    used.push([file, query]);
  }
  if (used.length) imports[local(id)] = [...new Set([...(imports[local(id)] ?? []), ...used.map(([file]) => local(file))])];
  await Promise.all(used.map(([file, query]) => query === undefined && add(p, seen, file)));
};
const specs = await v.getRelevantTestSpecifications(q.paths);
const setup = new Set();
await Promise.all(v.projects.map(async (p) => {
  const before = [v.config, p.config].flatMap((c) => [c.setupFiles, c.globalSetup].flat()).filter((f) => f && !outside(f) && existsSync(f)).map((f) => resolve(f).replaceAll("\\\\", "/"));
  before.forEach((f) => setup.add(local(f)));
  const seen = new Set();
  await Promise.all([...specs.filter((s) => s.project === p).map((s) => s.moduleId), ...before].map((f) => add(p, seen, f)));
}));
answer({ tests: [...new Set(specs.map((s) => local(s.moduleId)))], setup: [...setup], imports, triggers: v.config.forceRerunTriggers });
`;

const BUN = `${READ_QUESTION}
import { dirname } from "node:path";
const config = existsSync("bunfig.toml") ? Bun.TOML.parse(readFileSync("bunfig.toml", "utf8")) : {};
const list = (v) => (v === undefined ? [] : [v].flat());
const ignored = list(config.test?.pathIgnorePatterns).map((p) => new Bun.Glob(p));
const under = config.test?.root ? local(resolve(config.test.root)) + "/" : "";
const all = q.tracked.filter((f) =>
  /[._](test|spec)\\.[cm]?[jt]sx?$/.test(f) && !/(^|\\/)(\\.|node_modules\\/)/.test(f) && existsSync(f) &&
  (under === "/" || f.startsWith(under)) && !ignored.some((g) => g.match(f)) && (!q.paths.length || q.paths.some((p) => f.includes(p.replace(/^\\.\\//, "")))));
const preload = [...list(config.preload), ...list(config.test?.preload)].map((f) => local(Bun.resolveSync(f, process.cwd())));

const scanners = {};
const imports = {};
const todo = [...new Set([...all, ...preload])];
const seen = new Set(todo);
for (const file of todo) {
  const loader = /\\.[cm]?([jt]sx?)$/.exec(file)?.[1];
  if (!loader || !existsSync(file)) continue;
  const scanner = (scanners[loader] ??= new Bun.Transpiler({ loader }));
  for (const { path } of scanner.scanImports(readFileSync(file, "utf8"))) {
    let found;
    try {
      found = Bun.resolveSync(path, dirname(resolve(file)));
    } catch (error) {
      if (/^[./]/.test(path)) throw error; // a package can be optional, a file cannot
      continue;
    }
    if (!/^([A-Za-z]:)?[\\\\/]/.test(found) || outside(found)) continue;
    const target = local(found);
    (imports[file] ??= []).push(target);
    if (!seen.has(target)) seen.add(target), todo.push(target);
  }
}
answer({ tests: all, setup: preload, imports });
`;

export const GRAPHS = {
  jest: (q: Question) => ask(process.execPath, ["--input-type=module", "-e", JEST], q),
  vitest: (q: Question) => ask(process.execPath, ["--input-type=module", "-e", VITEST], q),
  bun: (q: Question) => ask(bunOf(q.cwd), ["-e", BUN], q),
};
