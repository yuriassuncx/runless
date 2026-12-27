import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import { parse } from "yaml";
import { git } from "./git.ts";

export const RUNNERS = ["jest", "vitest", "bun", "go"] as const;
export type RunnerName = (typeof RUNNERS)[number];

export interface Task {
  name: string;
  run?: string;
  runner?: RunnerName;
  args: string[]; // flags for the runner
  paths: string[]; // which tests the runner takes, as its own positional arguments; empty means all
  cwd: string; // from the repository root
  needs: string[];
  inputs: string[]; // globs from the repository root; empty means the whole repository
  contains?: string; // extended regex: a changed input counts only if its text matches, before or after
  outputs?: string[]; // ignored files or folders it writes, all of them; the result is then valid only in this worktree
  full: string[]; // globs that force every test of a runner task
  setupImports: boolean; // false: a change in what the setup files import does not force every test
  always: string[]; // test globs a runner task never skips
  env: string[];
  cache: boolean;
  generators: Task[]; // the tasks with outputs it needs, directly or not
}

export interface Config {
  base?: string;
  jobs?: number;
  tasks: Task[];
}

export const CONFIG_FILE = "runless.yml";

const strings = (value: unknown, where: string): string[] => {
  if (value === undefined || value === null) return [];
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || list.some((v) => typeof v !== "string")) throw new Error(`${where} must be a list of strings`);
  return list;
};

/** A path as git writes it: "./src/", "src\\" and "src" are the same. */
const clean = (path: string) => posix.normalize(path.replaceAll("\\", "/")).replace(/(.)\/+$/, "$1");

/** Globs from the repository root. A folder means all that is in it: "src" is also "src/**". */
const globs = (value: unknown, where: string): string[] =>
  strings(value, where).flatMap((text) => {
    const not = text.startsWith("!") ? "!" : "";
    const glob = clean(text.slice(not.length));
    if (glob === ".") return [`${not}**`];
    return /[*?]/.test(posix.basename(glob)) ? [not + glob] : [not + glob, `${not}${glob}/**`];
  });

const TASK_KEYS = new Set(["run", "runner", "args", "paths", "cwd", "needs", "inputs", "contains", "outputs", "full", "setupImports", "always", "env", "cache"]);

export function parseConfig(text: string): Config {
  const raw = parse(text) as Record<string, any> | null;
  if (!raw || typeof raw !== "object" || !raw.tasks || typeof raw.tasks !== "object")
    throw new Error(`${CONFIG_FILE} needs a "tasks" map`);
  const ignore = globs(raw.ignore, "ignore").map((glob) => `!${glob}`);
  const tasks = Object.entries(raw.tasks as Record<string, any>).map(([name, t]): Task => {
    const at = `tasks.${name}`;
    if (!t || typeof t !== "object") throw new Error(`${at} must be a map`);
    for (const key of Object.keys(t)) if (!TASK_KEYS.has(key)) throw new Error(`${at}.${key} is not a known key`);
    if (!t.run && !t.runner) throw new Error(`${at} needs "run" or "runner"`);
    if (t.run && t.runner) throw new Error(`${at} has both "run" and "runner"; keep one`);
    if (t.runner && !RUNNERS.includes(t.runner)) throw new Error(`${at}.runner must be one of ${RUNNERS.join(", ")}`);
    if (t.cache !== undefined && typeof t.cache !== "boolean") throw new Error(`${at}.cache must be true or false`);
    if (t.setupImports !== undefined && typeof t.setupImports !== "boolean") throw new Error(`${at}.setupImports must be true or false`);
    const args = strings(t.args, `${at}.args`);
    if (args.some((arg, i) => !arg.startsWith("-") && !args[i - 1]?.startsWith("-"))) throw new Error(`${at}.args takes flags only; put files and folders in "paths"`);
    const inputs = globs(t.inputs, `${at}.inputs`);
    const cwd = clean(String(t.cwd ?? "."));
    if (cwd.startsWith("..") || isAbsolute(cwd)) throw new Error(`${at}.cwd must be a folder of the repository`);
    return {
      name,
      run: t.run,
      runner: t.runner,
      args,
      paths: strings(t.paths, `${at}.paths`),
      cwd,
      needs: strings(t.needs, `${at}.needs`),
      inputs: ignore.length && !inputs.length ? ["**", ...ignore] : [...inputs, ...(inputs.length ? ignore : [])],
      contains: t.contains === undefined ? undefined : String(t.contains),
      outputs: t.outputs === undefined ? undefined : strings(t.outputs, `${at}.outputs`).map(clean),
      full: globs(t.full, `${at}.full`),
      setupImports: t.setupImports ?? true,
      always: globs(t.always, `${at}.always`),
      env: strings(t.env, `${at}.env`),
      cache: t.cache ?? true,
      generators: [],
    };
  });
  const byName = new Map(tasks.map((t) => [t.name, t]));
  for (const task of order(tasks)) {
    // git does not see generated files, so a change in what they come from must count for the tasks that use them.
    if (task.outputs && !task.inputs.length) throw new Error(`tasks.${task.name} has "outputs", so it also needs "inputs"`);
    const needed = task.needs.map((n) => byName.get(n)!);
    task.generators = [...new Set(needed.flatMap((t) => (t.outputs ? [t, ...t.generators] : t.generators)))];
  }
  return { base: raw.base, jobs: raw.jobs, tasks };
}

/** Dependencies first. */
export function order(tasks: Task[]): Task[] {
  const byName = new Map(tasks.map((t) => [t.name, t]));
  const done = new Set<string>();
  const out: Task[] = [];
  const visit = (task: Task, path: string[]) => {
    if (done.has(task.name)) return;
    if (path.includes(task.name)) throw new Error(`tasks need each other: ${[...path, task.name].join(" > ")}`);
    for (const need of task.needs) {
      const dep = byName.get(need);
      if (!dep) throw new Error(`tasks.${task.name}.needs: no task "${need}"`);
      visit(dep, [...path, task.name]);
    }
    done.add(task.name);
    out.push(task);
  };
  for (const task of tasks) visit(task, []);
  return out;
}

export function loadConfig(root: string, path = join(root, CONFIG_FILE)): Config {
  if (!existsSync(path)) throw new Error(`no ${path}. Run "runless init" first`);
  return parseConfig(readFileSync(path, "utf8"));
}

const CHECK_SCRIPT = /^(generate|codegen|typecheck|type-check|types|tsc|lint|knip|format:check|fmt:check|check|test|test:unit)$|^check:/;
const NOT_A_CHECK = /deploy|publish|release|start|dev|watch|install|e2e/;
const GENERATOR = /^(generate|codegen)$/;

/** Writes a first runless.yml from the package scripts, the workflows and the Go modules of the repository. */
export function detect(root: string): string {
  const files = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").sort();
  const has = (name: string) => files.includes(name);
  const pm = has("bun.lock") || has("bun.lockb") ? "bun" : has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : "npm";
  const workflows = files
    .filter((f) => /^\.github\/(workflows|actions)\/.*\.ya?ml$/.test(f) && existsSync(join(root, f)))
    .map((f) => readFileSync(join(root, f), "utf8"))
    .join("\n");
  const inCi = new Set([...workflows.matchAll(/\b(?:npm|pnpm|yarn|bun)(?: run)? ([\w:.-]+)/g)].map((m) => m[1]!));
  const lines: string[] = [];

  const folders = [...new Set(files.filter((f) => /(^|\/)(package\.json|go\.mod)$/.test(f)).map((f) => posix.dirname(f)))];
  const prefixOf = (dir: string) => {
    if (dir === ".") return "";
    const name = posix.basename(dir);
    return `${folders.filter((f) => posix.basename(f) === name).length > 1 ? dir : name}:`;
  };

  for (const file of files.filter((f) => /(^|\/)package\.json$/.test(f) && existsSync(join(root, f)))) {
    const dir = posix.dirname(file);
    let pkg: { scripts?: Record<string, string> } | null;
    try {
      pkg = JSON.parse(readFileSync(join(root, file), "utf8").replace(/^\uFEFF/, ""));
    } catch {
      continue; // a template or a test fixture
    }
    const names = Object.entries(pkg?.scripts ?? {}).filter(
      ([name, cmd]) =>
        (CHECK_SCRIPT.test(name) || inCi.has(name)) &&
        !NOT_A_CHECK.test(name) &&
        // a root script that only forwards to a workspace, which is listed on its own
        !(dir === "." && /workspace|--filter|--cwd|turbo|\bnx\b/.test(cmd)),
    );
    const prefix = prefixOf(dir);
    const generator = names.find(([name]) => GENERATOR.test(name))?.[0];
    for (const [name, cmd] of names) {
      const runner = /\bvitest\b/.test(cmd) ? "vitest" : /\bjest\b/.test(cmd) ? "jest" : /\bbun test\b/.test(cmd) ? "bun" : undefined;
      // Only the runner and the paths of the tests: a longer command would lose its other parts.
      const plain = runner && /^(?:bun test|jest|vitest(?: run)?)((?: +[\w./@][\w./@-]*)*)$/.exec(cmd.trim());
      lines.push(`  "${prefix}${name}":`);
      lines.push(plain ? `    runner: ${runner}` : `    run: ${JSON.stringify(`${pm} run ${name}`)}`);
      if (plain?.[1]) lines.push(`    paths: ${JSON.stringify(plain[1].trim().split(/ +/))}`);
      if (dir !== ".") lines.push(`    cwd: ${JSON.stringify(dir)}`, `    # inputs: ["${dir}/**"]  # uncomment if nothing outside it matters`);
      if (name === generator) lines.push("    # outputs: []  # the ignored files it writes, and then also the inputs they come from");
      else if (generator) lines.push(`    needs: ["${prefix}${generator}"]`);
    }
  }
  for (const file of files.filter((f) => /(^|\/)go\.mod$/.test(f))) {
    const dir = posix.dirname(file);
    const prefix = prefixOf(dir);
    const cwd = dir === "." ? [] : [`    cwd: ${JSON.stringify(dir)}`];
    lines.push(`  "${prefix}go-vet":`, "    run: go vet ./...", ...cwd, `  "${prefix}go-test":`, "    runner: go", ...cwd);
  }
  if (!lines.length) lines.push("  # No known script found. Declare your own commands:", "  test:", '    run: "echo replace me && exit 1"');
  return [
    "# runless: which checks this repository has, and what each one reads.",
    "# A task with no inputs depends on the whole repository, which is always safe.",
    '# ignore: ["docs/**"]  # changes here never run a task',
    "tasks:",
    ...lines,
    "",
  ].join("\n");
}

