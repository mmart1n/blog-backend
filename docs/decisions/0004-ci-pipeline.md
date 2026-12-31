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
- Dependabot opens weekly update PRs for npm packages and pinned actions against `development`. It also updates the pinned image digests in the service Dockerfiles (`docker`) and in `compose.yaml` (`docker-compose`). Major updates of Node (base image and `@types/node`) and ESLint are ignored: Node moves to the next LTS in one deliberate PR, and ESLint moves with Nx through `nx migrate`.
- **Container scanning with Trivy** (`.github/workflows/container.yml`), on pull requests, pushes and weekly:
  - `trivy-image (<service>)` builds each service image and scans it for vulnerabilities and secrets. It fails on HIGH or CRITICAL findings that have a fix. Unfixed ones are reported, since nobody can act on them yet.
  - Before the scan, the same job starts the image once, with made-up config values, and waits for `GET /health/live` to answer. No other check runs the finished image, so a package the Dockerfile forgot to copy would only show at the first real start. This answers only "does it start?": no Redis or Cognito runs next to it, so it proves nothing about working with them. It is a step in this job and not a job of its own, because the image is already built there, and `trivy-image` is already a required check.
  - `trivy-config` scans the Dockerfiles for risky settings and fails on HIGH or CRITICAL. Trivy does not check compose files.
  - The weekly run matters because new CVEs are published against images whose code has not changed.
  - Pushes and the weekly run upload SARIF to the Security tab, next to CodeQL. Pull requests only print the result, because fork and Dependabot PRs cannot write to the Security tab.
  - The image upload contains only findings that have a fixed version, at every severity. The Security tab is a to-do list, and alerts nobody can act on bury the real ones (alert fatigue). Every run prints the full report, unfixed findings included, in the job log, and a finding reaches the Security tab as soon as a fix is published. The first upload on `main` opened 41 alerts in Debian system libraries of the distroless base, none with a fix. GitHub closes them as "fixed" once this rule is on `main`, which only means they left the upload.
  - Accepted findings go in `.trivyignore`, each with its reason.
- **Trivy runs from its container image pinned by digest, not from `aquasecurity/trivy-action`.** In March 2026 attackers force-pushed most of that action's tags to a credential stealer and published a malicious Trivy release. The image reference lives in `.github/trivy/Dockerfile`, which nothing builds, so Dependabot can propose upgrades. That entry has a 7-day `cooldown`, longer than the malicious releases stayed public.
- The `pr-title` job requires a Conventional Commit title, because the title becomes the squash commit message. It is a few lines of shell rather than a third-party action.
- Workflows get read-only permissions at most, actions are pinned to commit SHAs, and `pull_request_target` is not used, so fork code never runs with secrets.
- Release PRs (`development` to `main`) are merged with a merge commit. Squashing them would put a commit on `main` that `development` does not have, and the next release would list, and could conflict with, already released changes.

## Consequences
- Sonar findings show up at release time, not on the feature PR that introduced them.
- Only files under a project's `src/` are measured, and `main.ts` files are excluded. A new project must use `vitest.shared.mts` to be covered by the gate.
- `verify`, `pr-title`, the two CodeQL jobs, `trivy-image (gateway)` and `trivy-config` become required status checks after their first run. Each new service image adds its `trivy-image` check.
- The single ruleset from ADR 0002 is split in two: `development` allows squash merges only, `main` allows merge commits only.
- `dependabot.yml` is read from `main`, so changes to it apply only after a release.
