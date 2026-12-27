---
name: runless
description: Use after changing code in a repository that has a runless.yml, in place of running its whole test suite, type check or lint. Also use to set up runless in a repository, or when the user asks which checks a change needs.
---

# runless

`runless check --json` runs only the checks that your change needs and reports the failures. Use it in place of the full test command.

## After each change

1. Run `runless check --json` from the repository. If the command is not found, use `npx --no-install runless check --json`. If that fails too, ask the user to install runless.
2. Read the exit code:
   - `0`: every check that the change needs passed. Go on.
   - `1`: a check failed. `tasks[].failures` has the test, the file and the message, and `moreFailures` counts the ones left out. `waiting` counts the tests that did not run yet because these failed: they run in a later `check`. Fix the cause and run the same command again. runless remembers what failed and what passed, so do not pick tests yourself.
   - `2`: runless did not work. Read the message on stderr. If you cannot fix it, run the project's own commands and tell the user.
3. A task with the status `blocked` did not run, because a task that it needs failed.

`runless plan --json` shows what would run, with the reason, and runs nothing.

## Rules

- Do not run the whole suite after an edit. `check` already runs it when a change can affect every test, such as a lockfile or a runner config.
- `check` trusts the base branch. Before you say that the whole project passes, run `runless check --all --json`: it accepts only full results for these exact files.
- When you report, say what ran. "12 of 310 test files ran and passed" is true. "All tests pass" is true only after `--all`.
- Do not edit `runless.yml` to make a failure go away. A change in `inputs`, `contains` or `cache` can hide a failure, so ask the user first.

## Setting it up

1. Run `runless init`. It writes `runless.yml` from the scripts, the workflows and the Go modules.
2. Compare it with the CI workflow. Every check of the pull request job needs a task.
3. A task that writes files ignored by git needs `outputs` with all of them, and `inputs` with what they come from. The tasks that use those files need it in `needs`.
4. Set `cache: false` in a task that uses a network or a database.
5. Run `runless check --all`, then make a small change and read `runless plan`. Show the user both results.
