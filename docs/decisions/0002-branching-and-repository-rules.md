# 0002: Branching and repository rules

Status: accepted

## Context
The repository is public and has one owner. Strangers must not be able to merge anything or read secrets, and the owner must still be able to merge their own pull requests.

## Decision
- Long-lived branches: `main` (production) and `development`. Short-lived branches: `feature/*`, `fix/*`, `chore/*`, branched from `development`.
- Feature PRs target `development`. A release PR from `development` to `main` deploys to production.
- Merged branches are deleted automatically on GitHub (repository setting "Automatically delete head branches"). Local branches are not deleted automatically; the owner cleans them up.
- Rulesets on `main` and `development`: pull request required, no force pushes, no deletion, required status checks (lint, test, coverage, Sonar, CodeQL once they exist), conversations resolved before merge, review from code owners required, stale approvals dismissed on new commits.
- `.github/CODEOWNERS` names the owner for every path.
- The owner is the only bypass actor, for pull requests only. GitHub does not allow approving your own PR, so bypass is how the owner merges their own work.
- No collaborators are added. Fork PR workflows require approval and receive no secrets.
- Feature PRs are squash-merged, with Conventional Commit titles. Release PRs use a merge commit (ADR 0004).

## Consequences
- A stranger can open a fork PR but cannot merge it, because merging needs write access.
- Bypass also lets the owner skip required checks. Passing checks before merging is a discipline rule, not a hard lock.
- Required status checks can only be selected in the ruleset after the workflows have run once, so they are added during M2.

## Settings to apply on GitHub (cannot be done from the repo)
1. Settings > General > Pull Requests: enable "Allow squash merging" and "Allow merge commits" (not rebase), set the default squash message to "Pull request title", enable "Automatically delete head branches".
2. Settings > Rules > Rulesets: create one ruleset for `development` (squash only) and one for `main` (merge commit only), both with the rules above, and add the owner to each bypass list with "For pull requests only".
3. Settings > Actions > General: "Require approval for all outside collaborators", and set workflow permissions to read-only.
4. Settings > Code security: enable secret scanning, push protection and Dependabot alerts.
