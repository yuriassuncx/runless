# runless

Runs only the checks your change needs. It works on your machine, for any stack, and it is made for coding agents.

An agent that runs the whole test suite after each edit spends most of its time waiting. runless looks at what changed, picks the tests that can notice it, skips the tasks that already passed with the same files, and prints only the failures.

```
$ runless check
passed  codegen 2.1s
passed  typecheck 12.4s
skipped admin: nothing it reads changed since origin/main
passed  test 12/310 8.2s
```

## Use it

```
npm install -g runless

runless init      # writes runless.yml from your scripts, workflows and Go modules
runless plan      # what would run, and why. Runs nothing
runless check     # runs it
runless replay    # how much your last 20 commits would have skipped
```

`check --json` gives an agent the status, the failed tests and their messages. The exit code is 0 when everything passed, 1 when a check failed and 2 when runless itself could not work.

## runless.yml

```yaml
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
```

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
| `setupImports: false` | A change in what the test setup imports does not run every test. For a setup that loads the application only when a test asks. List in `full` what it always loads |
| `always` | Tests that are never skipped |
| `env` | Environment variables that change the result |
| `cache: false` | Always runs in full. For tasks that use a network or a database |

## How it decides

No model takes part in the decision, and every decision has a reason that you can read.

1. runless takes the git tree id of your files as they are now, with the uncommitted ones. Your index does not change.
2. It compares that tree with the trees where the task already passed, and with the point where your branch left the base. It uses the nearest one.
3. For a test runner, it asks the runner which tests reach the changed files. Bun has no such question, so runless follows the imports with Bun's own scanner and resolver. It adds the tests that read files or start processes, because imports do not show what those depend on, and the tests that failed last time.

Every test runs when a lockfile, a `package.json`, a runner config, a test setup file or something that it imports changed, when a source file was deleted, and when anything goes wrong during the selection.

When the source of a generated file changed, runless generates the file first. Then it picks the tests that reach it.

A result is stored only when the task passed and no file changed while it ran. The worktrees of a repository share their results.

## What it does not promise

- **It trusts the base.** If the base is already broken, `check` does not tell you. `check --all` trusts nothing: every test must have passed in full with these exact files.
- A test that depends on the date, a network or a database can break without any change in your files. Run the whole suite on a schedule or on your main branch.
- A test that a change reaches only through a computed path, a plugin or a service is not found by an import graph. List it in `always`.

## For coding agents

`skills/runless/SKILL.md` teaches the loop to an agent: check, fix, check again, and say what ran.

- **Claude Code:** this repository is a plugin. `/plugin marketplace add yuriassuncx/runless`, then `/plugin install runless@runless`.
- **Codex:** copy `skills/runless` to `.agents/skills/` in your repository.

## Requirements

Node 20 or later, and git 2.31 or later. Vitest needs version 3 or later.

## License

MIT
