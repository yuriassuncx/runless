import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { matcher } from "./glob.ts";
import { run } from "./runners.ts";

// Starting git costs about 100 ms on Windows, so this file asks for many things in one call and remembers the answers.

export interface Change {
  path: string; // from the repository root, forward slashes
  deleted: boolean;
  /** Only the content is new: the file was there before, and it still is. */
  edited: boolean;
}

export function git(cwd: string, args: string[], options: { env?: Record<string, string>; input?: string } = {}): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...options.env },
      input: options.input ?? "",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT" && existsSync(cwd)) throw new Error("git was not found: install it, or add it to PATH");
    throw error;
  }
}

/** On Windows an antivirus can hold a new file for a moment. */
export const removeDir = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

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
  const out = git(cwd, ["rev-parse", "--show-toplevel", "--git-path", "index", "--git-common-dir"]);
  const [top, index, common] = out.trim().split(/\r?\n/).map((p) => resolve(cwd, p)) as [string, string, string];
  // The runners answer with real paths. A network drive keeps its letter: cmd.exe cannot start in \\server\share.
  const real = realpathSync.native(top);
  return { root: real.startsWith("\\\\") ? top : real, index, state: join(common, "runless") };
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
    // With these, a setting of the user cannot make git refuse a file.
    git(root, ["-c", "core.safecrlf=false", "-c", "core.longpaths=true", "add", "-A"], { env });
    return git(root, ["write-tree"], { env }).trim();
  } finally {
    removeDir(dir);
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
    changes.push({ path: out.slice(status + 1, end), deleted: out.slice(at, status) === "D", edited: out.slice(at, status) === "M" });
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

const inFolder = (folder: string, extensions: string[]) => extensions.map((ext) => `:(top,glob)${folder === "." ? "" : `${folder}/`}**/*${ext}`);

/** Files of a tree, inside a folder, whose content matches the pattern (extended regex). */
export const grepTree = (root: string, tree: string, pattern: string, folder: string, extensions: string[]) =>
  grep(root, grepArgs(tree, pattern, inFolder(folder, extensions))).then((out) => paths(tree, out));

/** Each text that matches the pattern, with its file. */
export const grepTexts = (root: string, tree: string, pattern: string, folder: string, extensions: string[]) =>
  grep(root, grepArgs(tree, pattern, inFolder(folder, extensions), "-ozE")).then((out) => paths(tree, out, "\n").map((line) => line.split("\0") as [path: string, text: string]));

/** Which of these files of a tree match the pattern. */
export function grepFiles(root: string, tree: string, pattern: string, files: string[]): string[] {
  try {
    return paths(tree, git(root, grepArgs(tree, pattern, files.map((path) => `:(top,literal)${path}`))));
  } catch (error) {
    if ((error as { status?: number }).status === 1) return []; // no match
    throw error;
  }
}

const grepArgs = (tree: string, pattern: string, specs: string[], flags = "-lzE") =>
  ["grep", "--no-color", "--no-line-number", "--no-column", flags, "-e", pattern, tree, "--", ...specs];
const paths = (tree: string, out: string, end = "\0") => out.split(end).filter(Boolean).map((line) => line.slice(tree.length + 1));
const grep = (root: string, args: string[]) =>
  run(root, "git", args).catch((error: { code?: unknown }) => {
    if (error.code === 1) return ""; // no match
    throw error;
  });
