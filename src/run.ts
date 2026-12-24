import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { type Config, order, type Task } from "./config.ts";
import { baseTree, loadDiffs, type Repo, snapshot } from "./git.ts";
import { binOf, changesOf, type Selection, select } from "./select.ts";

/** full: every test ran for this tree or its ancestors. assumed: some were skipped because the base is trusted. */
type Proof = "full" | "assumed";
interface State {
  green: { tree: string; proof: Proof; ms: number }[]; // newest first
  failed: string[];
}

export interface Step {
  task: Task;
  action: "skip" | "partial" | "full";
  reason: string;
  selection?: Selection;
  proof: Proof;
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
}

const KEEP_GREEN = 20;

/** What a result depends on besides the files of the repository. */
function stateFile({ root, state }: Repo, task: Task): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify([1, task.run, task.runner, task.args, task.cwd, task.inputs, task.contains, task.generators.map((g) => [g.run, g.cwd, g.inputs, g.contains]), process.version, process.platform, process.arch]));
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

function readState(file: string): State {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { green: [], failed: [] };
  }
}

function writeState(file: string, state: State) {
  mkdirSync(join(file, ".."), { recursive: true });
  const temp = `${file}.${process.pid}`;
  writeFileSync(temp, JSON.stringify(state));
  renameSync(temp, file); // two agents can write at the same time; the last one wins and both files are whole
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
  const steps = await Promise.all(tasks.map((task, i) => planTask(root, task, states[i]!, tree, base, options.all ?? false)));

  // A task that writes files runs only when a task that reads them does.
  for (const step of [...steps].reverse()) {
    if (!step.task.outputs || step.action === "skip") continue;
    const users = steps.filter((s) => s.task.needs.includes(step.task.name));
    if (users.length && users.every((s) => s.action === "skip")) Object.assign(step, { action: "skip", reason: "no task needs its files" });
  }
  return { repo, tree, base: base?.ref, steps };
}

async function planTask(root: string, task: Task, state: State, tree: string, base: { ref: string; tree: string } | undefined, all: boolean): Promise<Step> {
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
    ...known.map((g) => ({ tree: g.tree, proof: g.proof, name: "already passed with these files" })),
    ...(base ? [{ tree: base.tree, proof: "assumed" as Proof, name: `nothing it reads changed since ${base.ref}` }] : []),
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
  const selection = await select({ root, task, from: nearest.tree, to: tree, lastFailed: state.failed });
  if (!selection.tests) return { task, action: "full", reason: selection.reason, selection, proof: "full" };
  if (!selection.tests.length) return { task, action: "skip", reason: "no test reaches the change", selection, proof: nearest.proof };
  return { task, action: "partial", reason: selection.reason, selection, proof: nearest.proof };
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

  while (waiting.length || running.size) {
    for (const step of [...waiting]) {
      const needs = step.task.needs.map((n) => results.get(n));
      if (needs.some((r) => !r)) continue;
      const { name } = step.task;
      const done = (result: Omit<Result, "task" | "reason"> & { reason?: string }) => results.set(name, { task: name, reason: step.reason, ...result });
      if (step.action === "skip") {
        waiting.splice(waiting.indexOf(step), 1);
        done({ status: "skipped", ms: 0, ran: 0, total: step.selection?.total });
      } else if (needs.some((r) => r!.status === "failed" || r!.status === "blocked")) {
        waiting.splice(waiting.indexOf(step), 1);
        done({ status: "blocked", ms: 0, reason: "a task it needs failed" });
      } else if (running.size < jobs) {
        waiting.splice(waiting.indexOf(step), 1);
        onStart(step);
        running.set(
          name,
          runStep(plan.repo.root, step).then((outcome) => {
            running.delete(name);
            done(outcome);
            if (outcome.status === "passed") passed.push(step);
          }),
        );
      }
    }
    if (running.size) await Promise.race(running.values());
  }

  // The files must be the same at the end: an edit during the run was not tested.
  const stable = snapshot(plan.repo) === plan.tree;
  for (const step of plan.steps) {
    const result = results.get(step.task.name)!;
    const file = stateFile(plan.repo, step.task);
    if (result.status === "failed") {
      const failed = [...new Set((result.failures ?? []).flatMap((f) => f.file ?? []))];
      writeState(file, { ...readState(file), failed });
    } else if (stable && step.task.cache && (passed.includes(step) || (step.action === "skip" && step.selection))) {
      const green = readState(file).green.filter((g) => g.tree !== plan.tree);
      green.unshift({ tree: plan.tree, proof: step.proof, ms: result.ms });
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
const MAX_FAILURES = 20;
const clip = (text: string, lines: number, from: "start" | "end") => {
  const all = text.replace(ANSI, "").trimEnd().split(/\r?\n/);
  return (from === "start" ? all.slice(0, lines) : all.slice(-lines)).join("\n");
};

function runStep(root: string, step: Step): Promise<{ status: "passed" | "failed"; ms: number; ran?: number; total?: number; failures?: Failure[] }> {
  const { task, selection } = step;
  const cwd = join(root, task.cwd);
  const start = Date.now();
  const dir = mkdtempSync(join(tmpdir(), "runless-"));
  const report = join(dir, "report.json");
  const tests = selection?.tests ?? [];
  let command: [string, string[]] | undefined;
  if (task.runner === "jest")
    command = [process.execPath, [binOf(cwd, "jest"), "--json", `--outputFile=${report}`, ...task.args, ...(tests.length ? ["--runTestsByPath", ...tests] : [])]];
  else if (task.runner === "go") command = ["go", ["test", ...task.args, ...(tests.length ? tests : ["./..."])]];
  else if (task.runner === "vitest") command = [process.execPath, [binOf(cwd, "vitest"), "run", "--reporter=json", `--outputFile=${report}`, ...task.args]];
  else if (task.runner === "bun") command = ["bun", ["test", ...task.args]];

  return new Promise((resolve) => {
    const child = command
      ? spawn(command[0], command[1], { cwd, stdio: ["ignore", "pipe", "pipe"] })
      : spawn(task.run!, { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (chunk: Buffer) => {
      output = (output + chunk).slice(-200_000);
    };
    child.stdout!.on("data", keep);
    child.stderr!.on("data", keep);
    const finish = (ok: boolean) => {
      const found = readReport(report, cwd);
      rmSync(dir, { recursive: true, force: true });
      const failures = ok ? undefined : found?.failures.length ? found.failures.slice(0, MAX_FAILURES) : [{ message: clip(output, TAIL_LINES, "end") }];
      resolve({ status: ok ? "passed" : "failed", ms: Date.now() - start, ran: found?.files ?? (tests.length || undefined), total: selection?.total || found?.files, failures });
    };
    child.on("error", (error) => {
      output += String(error);
      finish(false);
    });
    child.on("close", (code) => finish(code === 0));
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
