import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { matcher } from "./glob.ts";

// Starting git costs about 100 ms on Windows, so this file asks for many things in one call and remembers the answers.

export interface Change {
  path: string; // from the repository root, forward slashes
  deleted: boolean;
}

export function git(cwd: string, args: string[], options: { env?: Record<string, string>; input?: string } = {}): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
    input: options.input ?? "",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

const tryGit = (cwd: string, args: string[]) => {
  try {
    return git(cwd, args).trim();
  } catch {
    return undefined;
  }
};

export interface Repo {
  root: string;
  index: string;
  /** Shared by every worktree of the repository, so a result from one is reused in the others. */
  state: string;
}

export function openRepo(cwd: string): Repo {
  const out = git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "index", "--git-common-dir"]);
  const [root, index, common] = out.trim().split(/\r?\n/).map((p) => resolve(p)) as [string, string, string];
  return { root, index, state: join(common, "runless") };
}

/**
 * The tree id of the files on disk: staged, unstaged and untracked, without the ignored ones.
 * Uses a copy of the index, so the user's index does not change.
 */
export function snapshot({ root, index }: Repo): string {
  const dir = mkdtempSync(join(tmpdir(), "runless-"));
  try {
    const copy = join(dir, "index");
    if (existsSync(index)) {
      copyFileSync(index, copy);
      // git reads a file again when it is not older than the index. A copy with a new date hides
      // an edit that kept the size of the file, made in the second in which the index was written.
      const written = Math.floor(statSync(index).mtimeMs / 1000);
      utimesSync(copy, written, written);
    }
    const env = { GIT_INDEX_FILE: copy };
    git(root, ["add", "-A"], { env });
    return git(root, ["write-tree"], { env }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const diffs = new Map<string, Change[]>(); // a tree id never changes its content

/** Reads the difference of many pairs of trees at once. Pairs with a tree git no longer has are left out. */
export function loadDiffs(root: string, pairs: [from: string, to: string][]) {
  const wanted = pairs.filter(([from, to]) => !diffs.has(`${from} ${to}`));
  if (!wanted.length) return;
  const ids = [...new Set(wanted.flat())];
  const answers = git(root, ["cat-file", "--batch-check"], { input: `${ids.join("\n")}\n` }).trim().split("\n");
  const exists = new Set(ids.filter((_, i) => / tree \d+$/.test(answers[i]!.trim())));
  const known = [...new Set(wanted.filter((p) => p.every((id) => exists.has(id))).map((p) => p.join(" ")))];
  if (!known.length) return;
  const out = git(root, ["diff-tree", "--stdin", "-r", "--no-renames", "--name-status", "-z"], { input: `${known.join("\n")}\n` });
  // "<tree> <tree>\n", then a status and a path for each file, each one ended by NUL
  const header = /[0-9a-f]{40,64} [0-9a-f]{40,64}\n/y;
  let changes: Change[] = [];
  for (let at = 0; at < out.length; ) {
    header.lastIndex = at;
    const match = header.exec(out);
    if (match) {
      diffs.set(match[0].trim(), (changes = []));
      at = header.lastIndex;
      continue;
    }
    const status = out.indexOf("\0", at);
    const end = out.indexOf("\0", status + 1);
    changes.push({ path: out.slice(status + 1, end), deleted: out.slice(at, status) === "D" });
    at = end + 1;
  }
}

/** The files that differ between two trees, limited to the globs. Undefined when git no longer has one of them. */
export function diff(root: string, from: string, to: string, globs: string[] = []): Change[] | undefined {
  loadDiffs(root, [[from, to]]);
  const all = diffs.get(`${from} ${to}`);
  if (!all || !globs.length) return all;
  const matches = matcher(globs);
  return all.filter((c) => matches(c.path));
}

/** The tree where this branch left the base, or undefined when there is no base. */
export function baseTree(root: string, base?: string): { ref: string; tree: string } | undefined {
  const refs = base ? [base] : ["origin/HEAD", "origin/main", "origin/master", "main", "master"];
  for (const ref of refs) {
    const commit = tryGit(root, ["merge-base", ref, "HEAD"]);
    const tree = commit && tryGit(root, ["rev-parse", "--verify", `${commit}^{tree}`]);
    if (tree) return { ref, tree };
  }
  if (base) throw new Error(`base "${base}" not found, or it has no common commit with HEAD`);
  return undefined;
}

/** Every file of a tree inside a folder, from that folder. */
export const treeFiles = (root: string, tree: string, folder: string) =>
  git(root, ["ls-tree", "-r", "-z", "--name-only", folder === "." ? tree : `${tree}:${folder}`]).split("\0").filter(Boolean);

/** Files of a tree, inside a folder, whose content matches the pattern (extended regex). */
export const grepTree = (root: string, tree: string, pattern: string, folder: string, extensions: string[]) =>
  grep(root, tree, pattern, extensions.map((ext) => `:(top,glob)${folder === "." ? "" : `${folder}/`}**/*${ext}`));

/** Which of these files of a tree match the pattern. */
export const grepFiles = (root: string, tree: string, pattern: string, paths: string[]) =>
  grep(root, tree, pattern, paths.map((path) => `:(top,literal)${path}`));

function grep(root: string, tree: string, pattern: string, specs: string[]): string[] {
  try {
    return git(root, ["grep", "-lzE", "-e", pattern, tree, "--", ...specs])
      .split("\0")
      .filter(Boolean)
      .map((line) => line.slice(tree.length + 1));
  } catch (error) {
    if ((error as { status?: number }).status === 1) return []; // no match
    throw error;
  }
}
