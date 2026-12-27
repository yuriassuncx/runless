import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { type Config, order, type Task } from "./config.ts";
import { baseTree, loadDiffs, removeDir, type Repo, snapshot } from "./git.ts";
import { binOf, bunOf } from "./runners.ts";
import { changesOf, generatedHash, type SavedGraph, type Selection, select } from "./select.ts";

/** full: every test ran for this tree or its ancestors. assumed: some were skipped because the base is trusted. */
type Proof = "full" | "assumed";
interface State {
  green: { tree: string; proof: Proof; ms: number; generated?: string }[]; // newest first
  failed: string[];
}

export interface Step {
  task: Task;
  action: "skip" | "partial" | "full";
  reason: string;
  selection?: Selection;
  proof: Proof;
  /** The tests depend on files that another task has yet to write. Called after it runs. */
  later?: () => Promise<Step>;
}
export interface Plan {
  repo: Repo;
  tree: string;
  base?: string;
  steps: Step[];
}
export interface Options {
  base?: string;
  all?: boolean;
  only?: string[];
  /** Select with the generated files as they are now, because nothing is going to run. */
  preview?: boolean;
}
export interface Failure {
  test?: string;
  file?: string;
  message: string;
}
export interface Result {
  task: string;
  status: "passed" | "failed" | "skipped" | "blocked";
  reason: string;
  ran?: number;
  total?: number;
  ms: number;
  failures?: Failure[];
  /** Chosen tests that did not run, because the ones that the change reaches failed. */
  waiting?: number;
}

const KEEP_GREEN = 20;

/** What a result depends on besides the files of the repository. */
function stateFile({ root, state }: Repo, task: Task): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify([2, task.run, task.runner, task.args, task.paths, task.cwd, task.inputs, task.contains, task.outputs, task.generators.map((g) => [g.run, g.cwd, g.inputs, g.contains, g.outputs]), process.version, process.platform, process.arch]));
  for (const name of task.env) hash.update(`${name}=${process.env[name] ?? ""}\0`);
  // Ignored by git, so the tree does not show a change in them. The last ones say which packages are installed.
  for (const dir of new Set([root, join(root, task.cwd)]))
    for (const name of [
      ".env",
      ".env.local",
      ".env.test",
      ".env.test.local",
      "node_modules/.package-lock.json",
      "node_modules/.yarn-integrity",
      "node_modules/.pnpm/lock.yaml",
    ])
      if (existsSync(join(dir, name))) hash.update(name).update(readFileSync(join(dir, name)));
  if (task.outputs) hash.update(root); // the files it wrote exist only in this worktree
  return join(state, `${hash.digest("hex").slice(0, 24)}.json`);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}
const readState = (file: string) => readJson<State>(file) ?? { green: [], failed: [] };

/** In its own file, because it is large and only a selection needs it. */
const graphFile = (file: string) => file.replace(/json$/, "graph.json");

function writeState(file: string, state: State | SavedGraph) {
  mkdirSync(join(file, ".."), { recursive: true });
  const temp = `${file}.${process.pid}`;
  writeFileSync(temp, JSON.stringify(state));
  // Two agents can write at the same time: the last one wins and both files are whole.
  // Windows refuses the change while another program reads the file. A lost result only costs a new run.
  for (let i = 0; i < 10; i++)
    try {
      return renameSync(temp, file);
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  rmSync(temp, { force: true });
}

export async function makePlan(repo: Repo, config: Config, options: Options = {}): Promise<Plan> {
  const { root } = repo;
  const tree = snapshot(repo);
  const base = options.all ? undefined : baseTree(root, options.base ?? config.base);
  let tasks = order(config.tasks);
  if (options.only?.length) {
    const wanted = new Set<string>();
    const add = (name: string) => {
      const task = tasks.find((t) => t.name === name);
      if (!task) throw new Error(`no task "${name}"`);
      wanted.add(name);
      task.needs.forEach(add);
    };
    options.only.forEach(add);
    tasks = tasks.filter((t) => wanted.has(t.name));
  }
  const states = tasks.map((task) => readState(stateFile(repo, task)));
  const trees = [...states.flatMap((s) => s.green.map((g) => g.tree)), ...(base ? [base.tree] : [])];
  loadDiffs(root, trees.map((from) => [from, tree]));
  const plans = new Map<string, Promise<Step>>();
  tasks.forEach((task, i) => {
    const willRun = async () => {
      const generators = await Promise.all(task.generators.map((g) => plans.get(g.name)!));
      return generators.find((g) => g.action !== "skip" && !(options.preview && g.task.outputs!.every((o) => existsSync(join(root, o)))))?.task.name;
    };
    plans.set(task.name, planTask(repo, task, states[i]!, tree, base, options.all ?? false, willRun));
  });
  const steps = await Promise.all(plans.values());

  // A task that writes files runs only when a task that reads them does.
  for (const step of [...steps].reverse()) {
    if (!step.task.outputs || step.action === "skip") continue;
    const users = steps.filter((s) => s.task.needs.includes(step.task.name));
    if (users.length && users.every((s) => s.action === "skip")) Object.assign(step, { action: "skip", reason: "no task needs its files" });
  }
  return { repo, tree, base: base?.ref, steps };
}

async function planTask(repo: Repo, task: Task, state: State, tree: string, base: { ref: string; tree: string } | undefined, all: boolean, generatorToRun: () => Promise<string | undefined>): Promise<Step> {
  const { root } = repo;
  if (!task.cache) return { task, action: "full", reason: "cache: false", proof: "full" };

  if (task.outputs) {
    const last = state.green[0]; // its files are the ones of the last run, not of an older one
    const missing = task.outputs.find((o) => !existsSync(join(root, o)));
    if (last && !missing && changesOf(root, task, last.tree, tree)?.length === 0)
      return { task, action: "skip", reason: "its files are up to date", proof: last.proof };
    return { task, action: "full", reason: missing ? `${missing} does not exist` : last ? "its inputs changed" : "never ran in this worktree", proof: "full" };
  }

  const known = state.green.filter((g) => !all || g.proof === "full");
  const references = [
    ...known.map((g) => ({ tree: g.tree, proof: g.proof, generated: g.generated, name: "already passed with these files" })),
    ...(base ? [{ tree: base.tree, proof: "assumed" as Proof, generated: undefined, name: `nothing it reads changed since ${base.ref}` }] : []),
  ].flatMap((r) => {
    const changes = changesOf(root, task, r.tree, tree);
    return changes ? [{ ...r, changes }] : [];
  });
  const same = references.find((r) => !r.changes.length);
  if (same && !(state.failed.length && same.name.startsWith("nothing"))) return { task, action: "skip", reason: same.name, proof: same.proof };
  if (!references.length) return { task, action: "full", reason: all ? "--all" : "no earlier result and no base", proof: "full" };
  if (!task.runner) return { task, action: "full", reason: describe(references), proof: "full" };
  if (all) return { task, action: "full", reason: "--all", proof: "full" };

  const nearest = references.reduce((a, b) => (b.changes.length < a.changes.length ? b : a));
  const selected = async (): Promise<Step> => {
    const selection = await select({ root, task, from: nearest.tree, to: tree, lastFailed: state.failed, generated: nearest.generated, saved: readJson<SavedGraph>(graphFile(stateFile(repo, task))) });
    if (!selection.tests) return { task, action: "full", reason: selection.reason, selection, proof: "full" };
    if (!selection.tests.length) return { task, action: "skip", reason: "no test reaches the change", selection, proof: nearest.proof };
    return { task, action: "partial", reason: selection.reason, selection, proof: nearest.proof };
  };
  const generator = await generatorToRun();
  return generator ? { task, action: "partial", reason: `its tests are picked after ${generator} runs`, proof: nearest.proof, later: selected } : selected();
}

const describe = (references: { changes: { path: string }[] }[]) => {
  const { changes } = references.reduce((a, b) => (b.changes.length < a.changes.length ? b : a));
  return changes.length === 1 ? `${changes[0]!.path} changed` : `${changes[0]!.path} and ${changes.length - 1} more changed`;
};

export async function execute(plan: Plan, config: Config, onStart: (step: Step) => void = () => {}): Promise<Result[]> {
  const jobs = config.jobs ?? Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));
  const results = new Map<string, Result>();
  const running = new Map<string, Promise<void>>();
  const waiting = [...plan.steps];
  const passed: Step[] = [];

  const settle = (step: Step, result: Omit<Result, "task" | "reason"> & { reason?: string }) =>
    results.set(step.task.name, { task: step.task.name, reason: step.reason, ...result });
  const start = async (step: Step) => {
    if (step.later) Object.assign(step, await step.later(), { later: undefined });
    if (step.action === "skip") return settle(step, { status: "skipped", ms: 0, ran: 0, total: step.selection?.total });
    onStart(step);
    const outcome = await runInOrder(plan.repo.root, step);
    settle(step, outcome);
    if (outcome.status === "passed") passed.push(step);
  };

  while (waiting.length || running.size) {
    for (const step of [...waiting]) {
      const needs = step.task.needs.map((n) => results.get(n));
      if (needs.some((r) => !r)) continue;
      const { name } = step.task;
      const blocked = step.action !== "skip" && needs.some((r) => r!.status === "failed" || r!.status === "blocked");
      if (step.action !== "skip" && !blocked && running.size >= jobs) continue;
      waiting.splice(waiting.indexOf(step), 1);
      if (blocked) settle(step, { status: "blocked", ms: 0, reason: "a task it needs failed" });
      else running.set(name, start(step).then(() => void running.delete(name)));
    }
    if (running.size) await Promise.race(running.values());
  }

  // The files must be the same at the end: an edit during the run was not tested.
  const stable = snapshot(plan.repo) === plan.tree;
  for (const step of plan.steps) {
    const result = results.get(step.task.name)!;
    const file = stateFile(plan.repo, step.task);
    if (stable && step.selection?.built) writeState(graphFile(file), step.selection.built);
    if (result.status === "failed") {
      const failed = [...new Set((result.failures ?? []).flatMap((f) => f.file ?? []))];
      writeState(file, { ...readState(file), failed });
    } else if (stable && step.task.cache && (passed.includes(step) || (step.action === "skip" && step.selection))) {
      const green = readState(file).green.filter((g) => g.tree !== plan.tree);
      green.unshift({ tree: plan.tree, proof: step.proof, ms: result.ms, generated: generatedHash(plan.repo.root, step.task) });
      writeState(file, { green: green.slice(0, step.task.outputs ? 1 : KEEP_GREEN), failed: [] });
    }
  }
  const all = plan.steps.map((s) => results.get(s.task.name)!);
  mkdirSync(plan.repo.state, { recursive: true });
  appendFileSync(
    join(plan.repo.state, "history.jsonl"),
    `${JSON.stringify({ at: new Date().toISOString(), tree: plan.tree, results: all.map(({ failures, ...r }) => ({ ...r, failed: failures?.map((f) => f.file) })) })}\n`,
  );
  return all;
}

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const TAIL_LINES = 60;
const MESSAGE_LINES = 25;
/** A stack line inside a dependency or the runtime: the reader cannot fix anything there. */
const FOREIGN_FRAME = /^\s+at .*(?:[\\/]node_modules[\\/]|\bnode:|\(<anonymous>\)$)/;
const clip = (text: string, lines: number, from: "start" | "end") => {
  const all = text.replace(ANSI, "").trimEnd().split(/\r?\n/).filter((line) => !FOREIGN_FRAME.test(line));
  return (from === "start" ? all.slice(0, lines) : all.slice(-lines)).join("\n");
};

type Outcome = Omit<Result, "task" | "reason" | "status"> & { status: "passed" | "failed" };

/** Fewer than this do not pay for a second start of the runner, which takes one to three seconds. */
const WORTH_WAITING = 10;

/** First the tests that the change reaches: a failure there comes in seconds, and the other tests can wait for the fix. */
async function runInOrder(root: string, step: Step): Promise<Outcome> {
  const { tests = [], first = [] } = step.selection ?? {};
  if (!first.length || tests.length - first.length < WORTH_WAITING) return runStep(root, step.task, step.selection);
  const one = await runStep(root, step.task, { ...step.selection!, tests: first });
  const others = tests.filter((t) => !first.includes(t));
  if (one.status === "failed") return { ...one, waiting: others.length };
  const two = await runStep(root, step.task, { ...step.selection!, tests: others });
  return { ...two, ms: one.ms + two.ms, ran: (one.ran ?? 0) + (two.ran ?? 0) };
}

function runStep(root: string, task: Task, selection?: Selection): Promise<Outcome> {
  const cwd = join(root, task.cwd);
  const start = Date.now();
  const dir = mkdtempSync(join(tmpdir(), "runless-"));
  const report = join(dir, "report.json");
  const tests = selection?.tests ?? [];
  const only = tests.length ? tests : task.paths;
  let command: [string, string[]] | undefined;
  if (task.runner === "jest")
    command = [process.execPath, [binOf(cwd, "jest"), "--json", `--outputFile=${report}`, ...task.args, ...(tests.length ? ["--runTestsByPath"] : []), ...only]];
  else if (task.runner === "go") command = ["go", ["test", ...task.args, ...(only.length ? only : ["./..."])]];
  else if (task.runner === "vitest") command = [process.execPath, [binOf(cwd, "vitest"), "run", ...task.args, "--reporter=json", `--outputFile=${report}`, ...only]];
  else if (task.runner === "bun")
    command = [bunOf(cwd), ["test", ...task.args, "--reporter=junit", `--reporter-outfile=${report}`, ...(tests.length ? tests.map((t) => `./${t}`) : task.paths)]];

  return new Promise((resolve) => {
    const env = { ...process.env, PWD: cwd }; // Go believes PWD, which can have a link in it
    const child = command
      ? spawn(command[0], command[1], { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
      : spawn(task.run!, { cwd, env, shell: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout!.setEncoding("utf8"); // a character can come in two chunks
    child.stderr!.setEncoding("utf8");
    const keep = (chunk: string) => {
      output = (output + chunk).slice(-200_000);
    };
    child.stdout!.on("data", keep);
    child.stderr!.on("data", keep);
    let finished = false;
    const finish = (ok: boolean) => {
      if (finished) return;
      finished = true;
      const text = output.replace(ANSI, "");
      const found = task.runner === "go" ? readGo(text) : task.runner === "bun" ? readJunit(report, text) : readReport(report, cwd);
      removeDir(dir);
      const failures = ok ? undefined : found?.failures.length ? found.failures : [{ message: clip(output, TAIL_LINES, "end") }];
      // Paths from the folder of the task are shorter, and an agent can open them.
      for (const f of failures ?? []) f.message = f.message.replaceAll(cwd + sep, "").replaceAll(`${cwd.split(sep).join("/")}/`, "");
      resolve({ status: ok ? "passed" : "failed", ms: Date.now() - start, ran: found?.files || tests.length || undefined, total: selection?.total || found?.files, failures });
    };
    child.on("error", (error) => {
      output += String(error);
      finish(false);
    });
    child.on("close", (code) => finish(code === 0));
    // A daemon that the command left behind can keep the output open for ever.
    child.on("exit", (code) => {
      setTimeout(() => {
        if (finished) return;
        finish(code === 0);
        child.stdout!.destroy();
        child.stderr!.destroy();
      }, 3000).unref();
    });
  });
}

/** Jest's JSON report. Vitest writes the same format. */
function readReport(file: string, cwd: string): { files: number; failures: Failure[] } | undefined {
  if (!existsSync(file)) return undefined;
  const data = JSON.parse(readFileSync(file, "utf8"));
  const failures: Failure[] = [];
  for (const suite of data.testResults ?? []) {
    if (suite.status !== "failed") continue;
    const path = relative(cwd, suite.name).split(sep).join("/");
    const broken = (suite.assertionResults ?? []).filter((a: any) => a.status === "failed");
    if (!broken.length) failures.push({ file: path, message: clip(suite.message ?? "", MESSAGE_LINES, "start") });
    for (const a of broken) failures.push({ test: a.fullName, file: path, message: clip((a.failureMessages ?? []).join("\n"), MESSAGE_LINES, "start") });
  }
  return { files: data.testResults?.length ?? 0, failures };
}

/** Bun's JUnit report. Before Bun 1.5 it leaves out a file that breaks while it loads, which only the output shows. */
export function readJunit(file: string, output: string): { files: number; failures: Failure[] } {
  const decode = (text: string) =>
    text.replace(/&(?:#(\d+)|(lt|gt|quot|apos|amp));/g, (_, code, name) =>
      code ? String.fromCodePoint(Number(code)) : { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" }[name as "lt"],
    );
  const xml = existsSync(file) ? readFileSync(file, "utf8") : ""; // there is none when no file could load
  const path = (text: string) => decode(text).replaceAll("\\", "/");
  const failures: Failure[] = [];
  const reported = new Set<string>();
  for (const [, name, source, body] of xml.matchAll(/<testcase name="([^"]*)"[^>]*? file="([^"]*)"[^>]*(?<!\/)>([\s\S]*?)<\/testcase>/g)) {
    const failure = /<(?:failure|error)[^>]*>([\s\S]*?)<\/(?:failure|error)>|<(?:failure|error)[^>]*?(?: message="([^"]*)")?[^>]*\/>/.exec(body!);
    const unhandled = name === "(unhandled error)";
    if (unhandled) reported.add(path(source!));
    if (failure) failures.push({ test: unhandled ? undefined : decode(name!), file: path(source!), message: clip(decode(failure[1] ?? failure[2] ?? ""), MESSAGE_LINES, "start") });
  }
  // In GitHub Actions the name of the file starts with "::group::".
  for (const [, source, message] of output.matchAll(/^(?:::group::)?(\S.*\.[cm]?[jt]sx?):\r?\n\s*# Unhandled error[^\n]*\n([\s\S]*?)(?=\n-{10,}\r?\n\r?\n|$(?![\s\S]))/gm))
    if (!reported.has(path(source!))) failures.push({ file: path(source!), message: clip(message!, MESSAGE_LINES, "start") });
  return { files: new Set([...xml.matchAll(/<testsuite [^>]*?file="([^"]*)"/g)].map((m) => m[1])).size, failures };
}

/** The text of `go test`: each package ends with a line of its own. */
export function readGo(output: string): { files: number; failures: Failure[] } {
  const failures: Failure[] = [];
  let files = 0;
  let lines: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const end = /^(ok|FAIL|---|\?)\s+(\S+)\s*(\t|\[|$)/.exec(line);
    if (!end || end[1] === "---") {
      lines.push(line);
      continue;
    }
    if (end[1] !== "?") files++;
    if (end[1] === "FAIL") {
      const names = lines.flatMap((l) => /^--- FAIL: (\S+)/.exec(l)?.[1] ?? []);
      failures.push({ test: names.join(", ") || undefined, file: end[2], message: clip(lines.join("\n") || line, TAIL_LINES, "end") });
    }
    lines = [];
  }
  return { files, failures };
}
