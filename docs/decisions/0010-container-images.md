# 0010: Container images

Status: accepted

## Context
Every service ships as a container image: prod-like mode runs it locally (ADR 0008), Kubernetes on `kind` runs it in M15, and a deploy runs it in M16. An image is the unit that gets attacked and scanned, so what goes into it matters more than how fast it builds. The gateway is the first service to get one, and it sets the pattern for the others.

## Decision
- **One Dockerfile per service, next to its code** (`apps/<name>/Dockerfile`), built from the repo root so the workspace and the shared libs are in the build context. `npm run image:<name>` builds it.
- **Multi-stage build:**
  1. `build` runs `npm ci` and `tsc --build`.
  2. `prod-deps` runs `npm ci --omit=dev --workspace @blog/<name>`, which installs only the service's runtime dependencies and the workspace libs it uses (linked).
  3. `runtime` copies only the compiled `dist/` folders, the `package.json` files and the production `node_modules`.

  TypeScript, Nx, test tools and npm itself never reach the final image.
- **Runtime base is distroless** (`gcr.io/distroless/nodejs24-debian13:nonroot`): the Node binary and the system libraries it needs, with no shell, no package manager and no curl. Build stages use `node:24-trixie-slim`, the same Debian 13, so native modules (Prisma's engines from M6) match the runtime's C library.
- **Non-root:** `USER 65532:65532`, numeric so Kubernetes `runAsNonRoot` can check it. Application files are owned by root and read-only for that user.
- **Pinned by digest**, every base image, like the compose images.
- **No dependency install scripts:** every `npm ci` in a Dockerfile uses `--ignore-scripts`, and tools are called by path (`./node_modules/.bin/tsc`), never through `npx`, which could download a package on demand. A compromised package then cannot run code during the build (the npm worm pattern). A dependency that needs a build step gets it as an explicit `RUN` (Prisma, M6). Found by the SonarQube quality gate on the M3 release PR.
- **Build context as an allowlist:** `apps/<name>/Dockerfile.dockerignore` ignores everything and allows only the files the build needs. `.env`, the local certificates, `.git` and any future file can never land in an image layer.
- **Signals:** `CMD` in exec form, so Node is PID 1 and receives `SIGTERM` directly, and the graceful shutdown in `main.ts` runs. Compose gives it `stop_grace_period: 15s`, longer than the app's own 10 s deadline.
- **Health probes** are the app's `/health/live` and `/health/ready`, called by compose (with `node -e fetch(...)`, as there is no curl) and later by Kubernetes. The image defines no `HEALTHCHECK` of its own, because Kubernetes ignores it.

## Measured on the gateway (2026-12-18)
| Runtime base | Size | HIGH CVEs (Trivy) | Notes |
|---|---|---|---|
| `node:24-alpine` | 239 MB | 25, all fixable | from busybox (the shell) and npm's bundled `glob`, `minimatch`, `tar` |
| distroless `nodejs24-debian13` | 222 MB | 0 (27 MEDIUM, no fix yet) | no shell, no npm |

The gateway image is 238 MB: the base plus 16 MB of compiled code and production dependencies.

## Consequences
- Much less to attack and much less for Trivy to report (M3 item 5). An attacker with code execution has no shell to run or tools to download with.
- `docker exec <container> sh` does not work. Debug with logs, `docker debug`, or temporarily the `:debug` variant of the base image, which adds busybox.
- `npm ci` in the build stages reads the root lockfile, which lists every workspace. When a second service exists, check whether the build still installs cleanly with only the gateway's and its libs' manifests copied, and if not, copy every workspace `package.json` into the build stage.
- Small leftovers (`.d.ts`, `.d.ts.map`, `tsbuildinfo`) are copied with `dist/`. They are harmless, and stripping them is not worth the extra Dockerfile lines.

## Alternatives considered
- **`node:24-alpine` runtime:** familiar and has a shell for debugging, but it ships npm and busybox and their CVEs. Removing npm by hand in the Dockerfile would work, but distroless gives the same result by design.
- **Single-stage image:** simpler, but ships the compiler, dev dependencies and the npm cache.
- **Bundling to one file (esbuild):** smallest image, but Trivy can no longer see which package versions are inside, which defeats the scan.
- **Running the TypeScript source directly with Node's type stripping:** no build step, but it ships the source and the whole workspace, and every service start would strip types again.
