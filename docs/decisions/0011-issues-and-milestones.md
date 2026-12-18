# 0011: Issues and milestones

Status: accepted

## Context
Until M3, work was planned in conversation and recorded only in PRs and ADRs. Nothing on GitHub showed what was planned before a PR existed, or how far a milestone had come. The repo is public and meant to show production practice, and tracking work in issues is part of that.

## Decision
- **Every PR has an issue, opened before the work starts,** from the form in `.github/ISSUE_TEMPLATE/task.yml`, with *Context*, *Scope*, *Out of scope* and *Done when*. Claude opens it with `gh issue create` once the owner has approved the plan.
- **Milestones match the plan:** M0 to M16 exist as GitHub milestones with the descriptions from `docs/plan.md`. Every issue belongs to one. M0 to M3 were recorded afterwards as closed issues that link their PRs.
- **Branch names start with the issue number,** for example `feature/61-request-logging`, so a branch points to its issue.
- **The PR description starts with `Closes #N`** (`.github/pull_request_template.md`).
- **Issues close on release.** GitHub's closing keywords act only when the change reaches the default branch, `main`. Feature PRs merge into `development`, so the issue stays open until the release PR brings the commit to `main`. The repo's squash commit message is set to the PR title and description, so `Closes #N` travels inside the squash commit. Then an open issue honestly means "not released yet".

## Consequences
- Each milestone page shows its progress, and every PR links back to why it exists.
- Between a feature merge and the next release, finished issues stay open, linked to their merged PR. That is intended.
- If someone changes the squash commit message setting back to "commit messages", issues stop closing automatically. That setting is part of this decision.
- A security problem must never be filed as a public issue. Private vulnerability reporting and `SECURITY.md` come in M14.

## Alternatives considered
- **A workflow that closes issues when the PR merges into `development`:** "done" would then mean "merged", not "released", and it adds a workflow with `issues: write`.
- **Making `development` the default branch:** issues would close on merge, but Dependabot, scheduled workflows and the repo landing page all follow the default branch, so several ADRs would change.
- **Projects board:** useful for a team, more than one person needs. Milestones give the progress view for free.
