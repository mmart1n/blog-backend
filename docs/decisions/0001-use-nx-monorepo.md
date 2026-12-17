# 0001: Use an Nx monorepo

Status: accepted

## Context
The backend is several services, Lambdas and shared libraries that change together (shared contracts, protobuf definitions, config). They need one toolchain and CI that only builds and tests what a change affects.

## Decision
Use Nx with npm workspaces, TypeScript in strict mode, and Vitest for tests. Apps live in `apps/`, shared code in `libs/`. CI uses `nx affected`.

## Consequences
- Shared libraries are versioned together with their consumers, with no publishing step.
- Nx caching and `affected` keep CI fast as the repo grows.
- Contributors need to learn Nx conventions. The Nx generators and lint boundaries are part of the setup.
