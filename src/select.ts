import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative } from "node:path";
import type { Task } from "./config.ts";
import { type Change, diff, grepFiles, grepTexts, grepTree, treeFiles } from "./git.ts";
import { matcher } from "./glob.ts";
import { GRAPHS, reach, run, slash, tooLong } from "./runners.ts";

export interface Selection {
  /** undefined: the whole suite. Otherwise test files (Go: packages), from the task's cwd. */
  tests?: string[];
  /** The ones to run first, because they are the most likely to fail. */
  first?: string[];
  total: number;
  reason: string;
  /** The graph that this selection had to build. Valid for these files only if they did not change meanwhile. */
  built?: SavedGraph;
}
export interface SavedGraph {
  tree: string;
  generated?: string;
  graph: unknown;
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

/** Code that reads files, starts processes or computes an import: what it depends on is not in its imports. */
const READS_FILES = [
  "['\"](node:)?(fs|fs/promises|child_process|worker_threads)['\"]",
  "import\\.meta\\.glob|require\\.context|new (Shared)?Worker\\(|Bun\\.(file|spawn|Glob|\\$)",
  "from ['\"](bun|globby|fast-glob|tinyglobby|glob|execa|fs-extra)['\"]",
  "(import|require)\\([[:space:]]*[^'\"/[:space:])]",
].join("|");
const CODE = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const CODE_FILE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/;
const DOC = /\.(md|txt)$/;
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface SelectInput {
  root: string;
  task: Task;
  from: string; // tree
  to: string; // tree
  lastFailed: string[]; // test files, from the task's cwd
  generated?: string; // what generatedHash gave for the "from" tree, when known
  saved?: SavedGraph; // from an earlier run
}

/** Which tests of a runner task a change needs. Any doubt gives the whole suite. */
export async function select(input: SelectInput): Promise<Selection> {
  const { root, task, from, to } = input;
  const forced = diff(root, from, to, [...fullGlobs(task), ...task.full]);
  if (forced?.length) return { total: 0, reason: `${forced[0]!.path} can affect every test` };
  try {
    const changes = [...(diff(root, from, to, task.inputs) ?? [])];
    const module = changes.find((c) => statSync(join(root, c.path), { throwIfNoEntry: false })?.isDirectory());
    if (module) return { total: 0, reason: `${module.path} is another repository, such as a submodule` };
    // git does not see the generated files. When a source of theirs changed, all of them count as changed,
    // unless they came out the same.
    const same = input.generated !== undefined && input.generated === generatedHash(root, task);
    for (const g of same ? [] : task.generators) if (changesOf(root, g, from, to)?.length) changes.push(...g.outputs!.flatMap((o) => filesIn(root, o)));
    return await (task.runner === "go" ? selectGo(input, changes) : selectJs(input, changes));
  } catch (error) {
    return { total: 0, reason: `could not select tests: ${firstLine(error)}` };
  }
}

const firstLine = (error: unknown) => {
  const { stderr, message } = error as { stderr?: string; message?: string };
  const text = stderr?.trim() || message || String(error);
  return /^\w*Error\b.*/m.exec(text)?.[0] ?? text.split("\n")[0]!; // Node prints the place of an error before it
};

const filesIn = (root: string, path: string): Change[] =>
  statSync(join(root, path)).isDirectory()
    ? readdirSync(join(root, path), { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile())
        .map((f) => ({ path: slash(relative(root, join(f.parentPath, f.name))), deleted: false, edited: true }))
    : [{ path, deleted: false, edited: true }];

/** The content of the generated files that a task uses, as they are on disk. */
export function generatedHash(root: string, task: Task): string | undefined {
  const outputs = task.generators.flatMap((g) => g.outputs!);
  if (!outputs.length || !outputs.every((o) => existsSync(join(root, o)))) return undefined;
  const hash = createHash("sha256");
  for (const { path } of outputs.flatMap((o) => filesIn(root, o)).sort((a, b) => (a.path < b.path ? -1 : 1)))
    hash.update(`${path}\0`).update(createHash("sha256").update(readFileSync(join(root, path))).digest());
  return hash.digest("hex");
}

/**
 * Where the disk ignores capital letters, as on Windows and macOS, "./Foo" also finds foo.ts, but no runner
 * relates the two. Gives the files with such an import, from the root.
 */
async function otherCase(root: string, tree: string, cwd: string, tracked: string[]): Promise<string[]> {
  if (!existsSync(join(root, ".GIT"))) return [];
  const names = new Set<string>();
  for (const file of tracked)
    for (const part of file.split("/")) for (let end = part.length; end > 0; end = part.lastIndexOf(".", end - 1)) names.add(part.slice(0, end));
  const lower = new Set([...names].map((n) => n.toLowerCase()));
  const wrong = (part: string) => !names.has(part) && lower.has(part.toLowerCase());
  const imports = await grepTexts(root, tree, "['\"]([.][.]?|[@~#])/[^'\"]*['\"]", cwd, CODE);
  return [...new Set(imports.filter(([, text]) => text.slice(1, -1).replace(CODE_FILE, "").split("/").some(wrong)).map(([file]) => file))];
}

/**
 * The import graph of the runner, from an earlier run when it still gives the right answer.
 *
 * It does while files were only edited, and each edit is one of the changes to look up. Take a new path from a test to
 * a changed file, and the first edited file on it: all before that file has the imports that it had, so the old graph
 * has that part, and the edited file is itself a change. A new or deleted file can change what an import finds.
 */
async function graphOf<T>({ root, task, to, saved }: SelectInput, changes: Change[], build: () => Promise<T>): Promise<{ graph: T; built?: SavedGraph }> {
  const generated = generatedHash(root, task);
  const since = saved && saved.generated === generated ? diff(root, saved.tree, to) : undefined;
  const config = matcher([...fullGlobs(task), ...task.full]);
  const known = new Set(changes.map((c) => c.path));
  if (since?.every((c) => DOC.test(c.path) || (c.edited && known.has(c.path) && !config(c.path)))) return { graph: saved!.graph as T };
  const graph = await build();
  return { graph, built: { tree: to, generated, graph } };
}

async function selectJs(input: SelectInput, changes: Change[]): Promise<Selection> {
  const { root, task, to, lastFailed } = input;
  const cwd = join(root, task.cwd);
  const local = (path: string) => (task.cwd === "." ? path : path.slice(task.cwd.length + 1));
  const code = changes.filter((c) => !DOC.test(c.path));

  const outside = code.find((c) => task.cwd !== "." && !c.path.startsWith(`${task.cwd}/`));
  if (outside) return { total: 0, reason: `${outside.path} is outside ${task.cwd}; declare "inputs" if the tests do not use it` };
  // A deleted test has nothing to run. Any other deleted file may still be imported.
  const gone = code.find((c) => c.deleted && !TEST_FILE.test(c.path));
  if (gone) return { total: 0, reason: `${gone.path} was deleted` };

  const files = code.filter((c) => !c.deleted).map((c) => local(c.path));
  const grep = async (pattern: string) => (await grepTree(root, to, pattern, task.cwd, CODE)).map(local);
  // Styles, fixtures and snapshots are in no import graph: take the code that names them instead.
  const names = [...new Set(files.filter((f) => !CODE_FILE.test(f)).map((f) => literal(posix.basename(f, ".snap"))))];
  if (tooLong(names)) return { total: 0, reason: "too many files changed" };
  const snapshots = files.filter((f) => f.endsWith(".snap")).map((f) => posix.join(posix.dirname(f), "..", posix.basename(f, ".snap")));
  const reads = grep(READS_FILES);
  const naming = names.length ? grep(names.join("|")) : [];
  const tracked = treeFiles(root, to, task.cwd);
  const [readers, users, miscased, { graph, built }] = await Promise.all([
    reads,
    naming,
    otherCase(root, to, task.cwd, tracked),
    graphOf(input, changes, () => GRAPHS[task.runner as keyof typeof GRAPHS]({ cwd, task, tracked })),
  ]);
  const changed = [...new Set([...files, ...snapshots, ...users])];
  const all = graph.tests;
  const near = reach(graph, changed.filter((f) => !f.endsWith(".snap")));
  const reached = all.filter((t) => near.has(t));
  const far = reach(graph, [...readers, ...miscased.map(local)]);
  const reading = all.filter((t) => far.has(t));
  const trigger = matcher(graph.triggers ?? []);
  if (graph.setup.some((f) => (task.setupImports ? near.has(f) : changed.includes(f))) || (graph.triggers?.length && changed.some((f) => trigger(slash(join(cwd, f))))))
    return { total: all.length, reason: "the change is part of the test setup, or of what it imports", built };

  const always = matcher(task.always);
  const isTest = new Set(all);
  const declared = task.always.length ? all.filter((t) => always(posix.join(task.cwd, t))) : [];
  const chosen = [...new Set([...reached, ...reading, ...declared, ...lastFailed])].filter((t) => isTest.has(t)).sort();
  if (tooLong(chosen)) return { total: all.length, reason: "too many tests affected", built };
  const likely = new Set([...reached, ...lastFailed]);
  return { tests: chosen, first: chosen.filter((t) => likely.has(t)), total: all.length, reason: `${reached.length} reached by the change, ${chosen.length - reached.length} that read files or always run`, built };
}

interface GoPackage {
  ImportPath: string;
  Dir: string; // from the root of the repository
  Deps?: string[];
  TestImports?: string[];
  XTestImports?: string[];
  TestGoFiles?: string[];
  XTestGoFiles?: string[];
}

// Without a field list, go also works out if each package is up to date, which takes seconds.
const GO_FIELDS = "-json=ImportPath,Dir,Deps,TestImports,XTestImports,TestGoFiles,XTestGoFiles";

async function selectGo(input: SelectInput, changes: Change[]): Promise<Selection> {
  const { root, task, to, lastFailed } = input;
  const cwd = join(root, task.cwd);
  const tags = task.args.flatMap((arg, i) => (/^--?tags=/.test(arg) ? [arg] : /^--?tags$/.test(arg) ? [arg, task.args[i + 1]!] : []));
  const list = async (paths: string[]) =>
    // `go list -json` prints objects one after the other
    JSON.parse(`[${(await run(cwd, "go", ["list", ...tags, GO_FIELDS, ...paths])).replace(/^\}\r?\n\{/gm, "},{")}]`) as GoPackage[];
  const { graph, built } = await graphOf(input, changes, async () => {
    const [every, chosen] = await Promise.all([list(["./..."]), task.paths.length ? list(task.paths) : undefined]);
    const own = new Set(every.map((p) => p.ImportPath));
    const packages = every.map((p): GoPackage => ({ ...p, Dir: slash(relative(root, p.Dir)) || ".", Deps: p.Deps?.filter((d) => own.has(d)) }));
    return { packages, paths: chosen?.map((p) => p.ImportPath) };
  });
  const { packages } = graph;
  const wanted = graph.paths && new Set(graph.paths);
  const tested = packages.filter((p) => (p.TestGoFiles?.length || p.XTestGoFiles?.length) && (!wanted || wanted.has(p.ImportPath)));
  const dirs = new Map(packages.map((p) => [p.Dir, p.ImportPath]));
  const changed = new Set<string>();
  const loose = new Set<string>();
  for (const { path } of changes) {
    // testdata and embedded files belong to the nearest package above them
    let dir = posix.dirname(path);
    while (!dirs.has(dir) && dir !== ".") dir = posix.dirname(dir);
    const owner = dirs.get(dir);
    if (owner && (dir !== "." || !path.includes("/") || !path.endsWith(".go"))) changed.add(owner);
    else if (path.endsWith(".go")) return { total: tested.length, reason: `${path} is in no known package`, built };
    else for (const part of path.split("/")) loose.add(literal(part));
  }
  // A file outside every package, such as a migration: take the packages that name it or one of its folders.
  if (tooLong([...loose])) return { total: tested.length, reason: "too many files changed", built };
  if (loose.size)
    for (const file of await grepTree(root, to, `["/\`](${[...loose].join("|")})["/\`]`, task.cwd, [".go"])) {
      const owner = dirs.get(posix.dirname(file));
      if (owner) changed.add(owner);
    }
  const deps = new Map(packages.map((p) => [p.ImportPath, p.Deps ?? []]));
  const outside = new Set((await grepTree(root, to, "\"\\.\\./|\"\\.\\.\"|os/exec", task.cwd, ["_test.go"])).map((f) => dirs.get(posix.dirname(f))));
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
    built,
  };
}
