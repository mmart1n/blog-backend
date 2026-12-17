# 0004: CI pipeline

Status: accepted

## Context
Every change reaches `development` and `main` through a pull request (ADR 0002), so checks belong there. The repository is public: fork PRs run untrusted code, and GitHub Actions minutes are free.

## Decision
- GitHub Actions runs on pull requests to, and pushes to, `development` and `main`.
- The `verify` job checks formatting, then lints, typechecks, tests and builds. Pull requests run only the affected projects (`nx affected` against the target branch). Pushes run everything.
- `verify` fails a pull request when less than 80% of its changed lines are covered, using `diff-cover` on the Vitest `lcov` reports. This does not depend on SonarQube Cloud, so it also applies to fork PRs.
- SonarQube Cloud runs inside `verify` on release PRs and pushes to `main`, and fails the job when the "Sonar way" quality gate fails. The Free plan cannot analyse pull requests into other branches.
- CodeQL analyses the TypeScript code and the workflow files on pull requests, pushes and weekly. It is a committed workflow rather than GitHub's default setup, so the configuration is reviewable. Default setup must stay off.
- Dependabot opens weekly update PRs for npm packages and pinned actions against `development`.
- The `pr-title` job requires a Conventional Commit title, because the title becomes the squash commit message. It is a few lines of shell rather than a third-party action.
- Workflows get read-only permissions at most, actions are pinned to commit SHAs, and `pull_request_target` is not used, so fork code never runs with secrets.
- Release PRs (`development` to `main`) are merged with a merge commit. Squashing them would put a commit on `main` that `development` does not have, and the next release would list, and could conflict with, already released changes.

## Consequences
- Sonar findings show up at release time, not on the feature PR that introduced them.
- Only files under a project's `src/` are measured, and `main.ts` files are excluded. A new project must use `vitest.shared.mts` to be covered by the gate.
- `verify`, `pr-title` and the two CodeQL jobs become required status checks after their first run.
- The single ruleset from ADR 0002 is split in two: `development` allows squash merges only, `main` allows merge commits only.
- `dependabot.yml` is read from `main`, so changes to it apply only after a release.
