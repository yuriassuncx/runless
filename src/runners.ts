import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Task } from "./config.ts";

// Each runner answers the same question with its own import graph: which test files reach these files?

export interface Lookup {
  all: string[];
  reached: string[]; // by the changed files
  reading: string[]; // by the code that reads files or starts processes
  setup: boolean; // a changed file is part of what runs before every test
}
/** Every path is from cwd, with forward slashes. */
export interface Question {
  cwd: string;
  task: Task;
  tracked: string[];
  changed: string[];
  readers: string[];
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

export async function run(cwd: string, command: string, args: string[], input = ""): Promise<string> {
  const running = promisify(execFile)(command, args, { cwd, env: { ...process.env, PWD: cwd }, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  running.child.stdin!.on("error", () => {}); // it ended without reading: its exit code says why
  running.child.stdin!.end(input);
  return (await running).stdout;
}

async function jest({ cwd, task, changed, readers }: Question): Promise<Lookup> {
  if (tooLong(changed) || tooLong(readers)) throw new Error("too many files to look up");
  const bin = binOf(cwd, "jest");
  const list = async (...args: string[]) =>
    (JSON.parse(await run(cwd, process.execPath, [bin, ...task.args, "--listTests", "--json", ...args])) as string[]).map((f) => slash(relative(cwd, f)));
  // Always with forward slashes: Jest also reads each one as a regular expression, and "\[slug]" is not a valid one.
  const related = (files: string[], ...args: string[]) => (files.length ? list(...args, "--findRelatedTests", ...files) : Promise.resolve([]));

  // Jest does not relate a test to what its setup imports. So ask again with the setup files in the place of the tests.
  const setup = async () => {
    const { configs } = JSON.parse(await run(cwd, process.execPath, [bin, ...task.args, "--showConfig"]));
    const files = configFiles(configs).map((f) => slash(relative(cwd, f)));
    if (!files.length || !changed.length) return false;
    if (files.some((f) => changed.includes(f))) return true;
    if (!task.setupImports) return false;
    const absolute = files.map((f) => slash(resolve(cwd, f)));
    const match = configs.some((c: any) => c.testRegex?.length)
      ? absolute.flatMap((f) => ["--testRegex", f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("/", "[\\\\/]")])
      : ["--testMatch", ...absolute.map((f) => f.replace(/[()[\]{}!*?+@]/g, "\\$&"))];
    return (await related(changed, "--testPathIgnorePatterns", "/node_modules/", ...match)).length > 0;
  };
  const [all, reached, reading, inSetup] = await Promise.all([list(...task.paths), related(changed), related(readers), setup()]);
  return { all, reached, reading, setup: inSetup };
}

/** Every file a Jest config names (setup, transforms, stubs, environment), outside node_modules. */
function configFiles(configs: unknown): string[] {
  const found = new Set<string>();
  const walk = (value: unknown) => {
    if (typeof value === "string") {
      if (isAbsolute(value) && !value.includes("node_modules") && existsSync(value) && statSync(value).isFile()) found.add(resolve(value));
    } else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(configs);
  return [...found];
}

// These run inside the project, with its own Vitest or Bun. They read the question from stdin.
const MARK = "\n@runless ";
const ask = async (command: string, args: string[], { cwd, task, ...question }: Question): Promise<Lookup> => {
  const out = await run(cwd, command, args, JSON.stringify({ ...question, args: task.args, paths: task.paths, setupImports: task.setupImports }));
  const at = out.lastIndexOf(MARK);
  if (at < 0) throw new Error("the test runner gave no answer");
  return JSON.parse(out.slice(at + MARK.length));
};
const READ_QUESTION = `
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
const q = JSON.parse(readFileSync(0, "utf8"));
const local = (f) => relative(process.cwd(), f).replaceAll("\\\\", "/");
const answer = (a) => process.stdout.write(${JSON.stringify(MARK)} + JSON.stringify(a), () => process.exit(0));
`;

const VITEST = `${READ_QUESTION}
import { createVitest, parseCLI } from "vitest/node";
const { options } = parseCLI(["vitest", "run", ...q.args]);
const open = (related, more = {}) => createVitest("test", { ...options, ...more, watch: false, run: true, related: related.map((f) => resolve(f)) });
const tests = async (v, filter) => [...new Set((await v.getRelevantTestSpecifications(filter)).map((s) => local(s.moduleId)))];
const relatedTo = async (files, more) => {
  if (!files.length) return [];
  const v = await open(files, more);
  // Vitest counts what a setup file imports as an import of every test.
  if (!q.setupImports) for (const p of v.projects) p.config.setupFiles = [];
  const found = await tests(v);
  await v.close();
  return found;
};
const v = await createVitest("test", { ...options, watch: false, run: true });
const all = await tests(v, q.paths);
// Vitest relates setupFiles on its own, but not globalSetup: ask with those files in the place of the tests.
const configs = [v.config, ...v.projects.map((p) => p.config)];
const named = (key) => [...new Set(configs.flatMap((c) => c[key] ?? []).map((f) => resolve(f)))];
const global = named("globalSetup");
const before = [...global, ...named("setupFiles")];
await v.close();
const setup = before.some((f) => q.changed.includes(local(f))) || (q.setupImports && global.length > 0 && (await relatedTo(q.changed, { include: global.map(local) })).length > 0);
answer({ all, reached: await relatedTo(q.changed), reading: await relatedTo(q.readers), setup });
`;

const BUN = `${READ_QUESTION}
import { existsSync } from "node:fs";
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
const users = new Map(); // file: the files that import it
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
    if (!/^([A-Za-z]:)?[\\\\/]/.test(found) || /[\\\\/]node_modules[\\\\/]/.test(found)) continue;
    const target = local(found);
    if (!users.has(target)) users.set(target, new Set());
    users.get(target).add(file);
    if (!seen.has(target)) seen.add(target), todo.push(target);
  }
}
const reach = (from) => {
  const found = new Set(from);
  for (const f of found) for (const user of users.get(f) ?? []) found.add(user);
  return found;
};
const reached = reach(q.changed);
const reading = reach(q.readers);
answer({ all, reached: all.filter((f) => reached.has(f)), reading: all.filter((f) => reading.has(f)), setup: preload.some((f) => (q.setupImports ? reached.has(f) : q.changed.includes(f))) });
`;

export const LOOKUPS = {
  jest,
  vitest: (q: Question) => ask(process.execPath, ["--input-type=module", "-e", VITEST], q),
  bun: (q: Question) => ask(bunOf(q.cwd), ["-e", BUN], q),
};
