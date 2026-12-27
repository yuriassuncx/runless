# runless

**Run only the checks your change needs.** A local command line tool for any stack, made for people who work with coding agents.

A coding agent that runs the whole test suite after each edit spends most of its time waiting. runless looks at what changed, picks the tests that can notice it, skips the tasks that already passed with the same files, and prints only the failures.

```
$ runless check
skipped generate: its files are up to date
passed  typecheck 20.1s
passed  content 2.3s
skipped queries: nothing it reads changed since main
skipped admin: nothing it reads changed since main
failed  test 50/540 14.4s

test > src/lib/lib49.test.ts > label49 trims
Error: expect(received).toBe(expected) // Object.is equality

Expected: "49:a"
Received: "49: a "
    at Object.<anonymous> (src/lib/lib49.test.ts:4:52)
```

- **No model decides.** Fixed rules and the import graph of your test runner do, and each decision has a reason that you can read.
- **No service.** No account, no upload, no telemetry. It works offline.
- **In doubt, it runs everything.** A changed lockfile, a changed config or an error in the selection gives a full run.

## Contents

[Install](#install) · [Quick start](#quick-start) · [What it supports](#what-it-supports) · [Configuration](#configuration) · [With Claude Code](#with-claude-code) · [In CI](#in-ci) · [How it decides](#how-it-decides) · [Limits](#limits)

## Install

runless works on Windows, macOS and Linux, on x64 and ARM. You need Git 2.25 or later and Node 20.12 or later, also in a project that does not use JavaScript. runless is not on npm yet, so build it from the source with [Bun](https://bun.sh):

```sh
git clone https://github.com/yuriassuncx/runless
cd runless
bun install
bun run build
npm link
```

## Quick start

```sh
cd your-project
runless init          # writes runless.yml from your scripts, workflows and Go modules
runless plan          # shows what would run, and why. Runs nothing
runless check         # runs it
```

Read `runless.yml` before the first `check`: `init` makes a first version, and you know your project better.

| Command | What it does |
|---|---|
| `runless init` | Writes a first `runless.yml` |
| `runless plan [task...]` | Shows what would run, and why |
| `runless check [task...]` | Runs it |
| `runless replay [-n 20]` | Estimates how much of the work your last commits needed |

| Option | Meaning |
|---|---|
| `--base <ref>` | Compare with this ref. Default: `origin/HEAD`, `origin/main` or `main` |
| `--all` | No selection: every task and every test, except what already passed in full with these exact files |
| `--json` | Output for agents and scripts |
| `--config <file>` | Another configuration file |

Exit codes: `0` everything passed, `1` a check failed, `2` runless itself could not work.

## What it supports

| Stack | What runs after a change |
|---|---|
| Jest 27 or later, Vitest 3 or later, Bun, Go | Only the tests that the change can reach |
| Any other command: pytest, cargo, tsc, a linter, a build | The whole command, or nothing when no file that it reads changed |

## Configuration

`runless.yml` lists your checks and what each one reads.

```yaml
ignore: ["docs/**"]             # a change here never runs a task
tasks:
  codegen:
    run: npm run codegen
    inputs: ["src/**"]
    contains: "gql"             # only a file with this text matters
    outputs: ["generated"]
  typecheck:
    run: npm run typecheck
    needs: codegen
  test:
    runner: jest                # runless picks the tests
    needs: codegen
  api:
    run: pytest
    cwd: services/api
    inputs: ["services/api/**"]
```

Only `run` or `runner` is necessary. A task without `inputs` depends on the whole repository, which is always safe. In a list of files, a folder means everything in it.

A `run` command starts in `sh` on macOS and Linux, and in `cmd.exe` on Windows. A command such as `npm run lint` works in both.

| Key | Meaning |
|---|---|
| `run` | A command. It runs in full, or not at all |
| `runner` | `jest`, `vitest`, `bun` or `go`: runless picks the tests |
| `args` | Flags for the runner |
| `paths` | The tests that the runner takes, as you would write them after its command. Without it, all of them |
| `cwd` | The folder of the task |
| `needs` | Tasks that must pass first |
| `inputs` | What the task reads. Without it, the whole repository |
| `contains` | A changed input counts only if its text matches this regular expression, before or after the change |
| `outputs` | The files and folders ignored by git that the task writes, all of them. It then runs only when another task needs them |
| `full` | A change in these files runs every test |
| `always` | Tests that are never skipped |
| `setupImports: false` | A change in what the test setup imports does not run every test. For a setup that loads the application only when a test asks. List in `full` what it always loads |
| `env` | Environment variables that change the result |
| `cache: false` | Always runs in full. For tasks that use a network or a database |

## With Claude Code

This repository is a Claude Code plugin. Install the command line tool first, then:

```
/plugin marketplace add yuriassuncx/runless
/plugin install runless@runless
```

The skill teaches the loop: run `runless check --json`, read the failures, fix the cause, run it again, and say what really ran. For another agent, give it [`skills/runless/SKILL.md`](skills/runless/SKILL.md), which is plain Markdown. Only Claude Code has been tested.

## In CI

runless is one command with an exit code, so it fits any CI service. It needs the history up to the base branch:

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
# set up your tools, dependencies and runless here
- run: runless check --base origin/${{ github.base_ref }}
```

A CI machine starts without earlier results, so there the gain comes from the selection. Keep a full run on your main branch or before a release.

## How it decides

1. runless takes the git tree id of your files as they are now, with the uncommitted ones. Your index does not change.
2. It compares that tree with the trees where the task already passed, and with the point where your branch left the base. It uses the nearest one.
3. A task that reads none of the changed files is skipped.
4. For a test runner, it follows the imports from the tests to the changed files, as the runner itself resolves them.
5. It adds the tests that read files or start processes, because imports do not show what those depend on, and the tests that failed last time.

Every test runs when one of these changed: a lockfile, a `package.json`, a runner config, a test setup file or something that it imports. The same happens when a source file was deleted, and when anything goes wrong during the selection.

When the source of a generated file changed, runless generates the file first. Then it picks the tests that reach it.

The tests that the change reaches run first. When one of them fails, the slower ones that only might be affected wait until it passes, so a failure comes in seconds.

The import graph is kept between runs. While files are only edited, not added or deleted, the next `check` does not ask the runner for it again. This gives the same tests, because an edited file is itself a change to look up.

A result is stored only when the task passed and no file changed while it ran. Results stay in the `.git` folder, and the worktrees of a repository share them.

## Limits

- **It trusts the base.** If the base is already broken, `check` does not tell you. `check --all` trusts nothing: every test must have passed in full with these exact files.
- **The outside world.** A test that depends on the date, a network or a database can break without any change in your files. Run the whole suite on a schedule or on your main branch.
- **Submodules.** A new commit in a submodule runs every test. An edit in it that has no commit yet is not seen.
- **Yarn Plug'n'Play.** The Jest and Vitest runners need a `node_modules` folder. Without it, use `run`.
- **Hidden links.** A test that a change reaches only through a computed path, a plugin or a service is not in an import graph. List it in `always`.

## Development

```sh
bun install
bun run check     # types
bun run test      # needs Node 24, Go and Bun
bun run build
```

## License

[MIT](LICENSE)
