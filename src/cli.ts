#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CONFIG_FILE, detect, loadConfig } from "./config.ts";
import { openRepo } from "./git.ts";
import { replay } from "./replay.ts";
import { execute, makePlan, type Plan, type Result } from "./run.ts";

const HELP = `runless: runs only the checks your change needs.

  runless init                 write a first ${CONFIG_FILE} from what the repository has
  runless plan  [task...]      show what would run, and why. Runs nothing
  runless check [task...]      run it
  runless replay [-n 20]       how much the last commits would have skipped

  --base <ref>     compare with this ref (default: origin/HEAD, origin/main, main)
  --all            no selection: every task and every test, except what already passed in full
  --json           for agents and scripts
  --config <file>  default: ${CONFIG_FILE} at the repository root
`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: "string" },
      all: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      config: { type: "string" },
      number: { type: "string", short: "n", default: "20" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, ...only] = positionals;
  if (!command || values.help) {
    console.log(HELP);
    return command || values.help ? 0 : 2;
  }
  const repo = openRepo(process.cwd());
  const { root } = repo;
  const say = (text: string) => values.json || console.log(text);
  const path = values.config ? resolve(values.config) : join(root, CONFIG_FILE);

  if (command === "init") {
    if (existsSync(path)) throw new Error(`${path} already exists`);
    writeFileSync(path, detect(root));
    console.log(`Wrote ${path}. Read it, then run "runless plan".`);
    return 0;
  }
  const config = loadConfig(root, path);
  const options = { base: values.base, all: values.all, only, preview: command === "plan" };
  if (command === "plan") {
    const plan = await makePlan(repo, config, options);
    console.log(values.json ? JSON.stringify(planJson(plan), null, 2) : planText(plan));
    return 0;
  }
  if (command === "check") {
    const start = Date.now();
    const plan = await makePlan(repo, config, options);
    const planMs = Date.now() - start;
    const results = await execute(plan, config, (s) => say(`... ${s.task.name}: ${s.reason}`));
    const failed = results.some((r) => r.status === "failed" || r.status === "blocked");
    if (values.json) console.log(JSON.stringify({ status: failed ? "failed" : "passed", ms: Date.now() - start, planMs, tasks: results.map(shorten) }, null, 2));
    else console.log(resultText(results, Date.now() - start));
    return failed ? 1 : 0;
  }
  if (command === "replay") {
    const report = await replay(root, config, Number(values.number));
    console.log(values.json ? JSON.stringify(report, null, 2) : report.text);
    return 0;
  }
  throw new Error(`unknown command "${command}"`);
}

const planJson = (plan: Plan) => ({
  tree: plan.tree,
  base: plan.base,
  tasks: plan.steps.map((s) => ({ task: s.task.name, action: s.action, reason: s.reason, tests: s.selection?.tests, total: s.selection?.total || undefined })),
});

const planText = (plan: Plan) =>
  plan.steps
    .map((s) => {
      const count = s.selection?.tests && s.action === "partial" ? ` ${s.selection!.tests!.length}/${s.selection!.total}` : "";
      return `${s.action.padEnd(8)}${s.task.name}${count}: ${s.reason}`;
    })
    .join("\n");

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

const MAX_FAILURES = 20;
/** One bad change can break hundreds of tests: show the first ones, and say how many there are. */
const shorten = (r: Result) =>
  (r.failures?.length ?? 0) > MAX_FAILURES ? { ...r, failures: r.failures!.slice(0, MAX_FAILURES), moreFailures: r.failures!.length - MAX_FAILURES } : r;

function resultText(results: Result[], ms: number): string {
  const lines = results.map((r) => {
    const count = r.ran && r.total ? ` ${r.ran}/${r.total}` : "";
    return `${r.status.padEnd(8)}${r.task}${count}${r.ms ? ` ${seconds(r.ms)}` : `: ${r.reason}`}`;
  });
  for (const r of results.map(shorten)) {
    for (const f of r.failures ?? []) lines.push("", `${r.task}${f.file ? ` > ${f.file}` : ""}${f.test ? ` > ${f.test}` : ""}`, f.message);
    if (r.waiting) lines.push("", `${r.task}: ${r.waiting} more tests wait until these pass`);
    if ("moreFailures" in r) lines.push("", `${r.task}: ${r.moreFailures} more failures`);
  }
  return [...lines, "", `Total ${seconds(ms)}`].join("\n");
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`runless: ${error.message}`);
    process.exitCode = 2;
  },
);
