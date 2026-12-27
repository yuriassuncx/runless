import type { Config } from "./config.ts";
import { git, loadDiffs } from "./git.ts";
import { changesOf, type SavedGraph, select } from "./select.ts";

/**
 * What each of the last commits would have run. It reads the imports of the files on disk, not of each old commit,
 * so the numbers are an estimate: good to decide if runless is worth it, not to prove a selection right.
 */
export async function replay(root: string, config: Config, count: number) {
  const log = git(root, ["log", `-${count + 1}`, "--first-parent", "--no-show-signature", "--format=%h %T"]).trim().split("\n").map((l) => l.split(" ") as [string, string]);
  const commits = log.slice(0, -1).map(([commit, tree], i) => [commit, tree, log[i + 1]![1]] as const); // each one with the tree before it
  loadDiffs(root, commits.map(([, tree, before]) => [before, tree]));
  const tasks = [];
  for (const task of config.tasks) {
    const runs = [];
    let graph: SavedGraph | undefined; // one for all the commits
    for (const [commit, tree, from] of commits) {
      if (!changesOf(root, task, from, tree)?.length) runs.push({ commit, share: 0 });
      else if (!task.runner) runs.push({ commit, share: 1 });
      else {
        const s = await select({ root, task, from, to: tree, lastFailed: [], saved: graph && { ...graph, tree } });
        graph ??= s.built;
        runs.push(s.tests ? { commit, share: s.total ? s.tests.length / s.total : 0, tests: s.tests.length } : { commit, share: 1, reason: s.reason });
      }
    }
    tasks.push({ task: task.name, share: runs.reduce((n, r) => n + r.share, 0) / (runs.length || 1), full: runs.filter((r) => r.share === 1).length, runs });
  }
  const text = [
    `Last ${commits.length} commits, estimated with the current imports:`,
    ...tasks.map((t) => `${t.task}: ${Math.round(t.share * 100)}% of the work needed, ${t.full} commit(s) need all of it`),
  ].join("\n");
  return { commits: commits.length, tasks, text };
}
