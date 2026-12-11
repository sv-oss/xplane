# Contribution Guide

A full contribution guide has not been published yet, but contributions are very welcome! Please open an issue or reach out if you're interested in contributing or have any questions about the project.

## Project Structure

```
packages/
├── devtools/          # Developer tools & testing utilities
│   └── src/assertions/ # Template, Match, Simulator
├── core/              # Core composition framework
│   ├── src/
│   │   ├── core/       # Resource, Composition, construct tree
│   │   ├── tracking/   # Proxy-based dependency tracking
│   │   ├── sequencing/ # Dependency resolution & ordering
│   │   └── ready/      # Ready condition detection
│   └── __tests__/
├── codegen/           # Type generation from CRDs/providers
│   ├── src/
│   │   ├── cli.ts      # CLI entry point
│   │   ├── generator/  # Code emission logic
│   │   ├── schema/     # Resource definition types
│   │   └── sources/    # CRD, Kubernetes, OCI sources
│   └── __tests__/
└── function/          # Crossplane function runtime
    ├── src/
    │   ├── handler.ts  # CompositionHandler implementation
    │   ├── loader/     # Composition loading plugins
    │   │   ├── dispatch.ts # DispatchLoader (routes by input.kind)
    │   │   ├── git.ts      # GitLoader (sparse checkout from any git repo)
    │   │   ├── inline.ts   # InlineLoader (evaluate bundled JS)
    │   │   └── sandbox.ts  # Shared VM sandbox for code evaluation
    │   └── serve.ts    # HTTP server for function
    └── __tests__/
```

## Development

### Prerequisites

- Node.js ≥ 24.0.0
- pnpm 9.15.4+

### Setup

```bash
# Install dependencies
pnpm install

# Build all packages
pnpm build

# Run tests
pnpm test

# Lint & format
pnpm lint
pnpm lint:fix

# Type check
pnpm typecheck
```

### Workspace Commands

This is a [Turborepo](https://turbo.build/) monorepo managed with `pnpm`. Common tasks:

```bash
pnpm build          # Build all packages (uses tsup)
pnpm test           # Run all test suites (uses Vitest)
pnpm lint           # Run Biome linter
pnpm lint:fix       # Auto-fix Biome violations
pnpm typecheck      # Run TypeScript type checking
pnpm clean          # Remove all dist/ and build artifacts
```

## PR Prereleases

Maintainers can add the **`publish-prerelease`** label to a same-repository pull
request to publish all public npm packages and the Crossplane OCI package. Adding
the label, pushing more commits while it remains, or reopening a labeled PR
triggers the [PR Prerelease workflow](.github/workflows/prerelease.yml). Fork PRs
are not eligible; do not use `pull_request_target` to publish untrusted PR code.

Each run uses `<base-version>-pr.<PR-number>.<run-id>.<run-attempt>` (for example,
`1.14.1-pr.42.123456.1`), so commits and reruns get distinct versions. npm packages
use the `pr-<PR-number>` dist-tag; OCI packages use the matching `v<version>` tag
and a moving `pr-<PR-number>` alias pointing to the most recently published build.
Neither npm nor OCI `latest` is changed. No release commits, Git tags, changelogs,
or GitHub releases are created.

```bash
# Install the most recently published npm prerelease for PR #42
pnpm add @xplane/core@pr-42

# Install an exact version for reproducibility
pnpm add @xplane/core@1.14.1-pr.42.123456.1
```

For a Crossplane `Function`, set `spec.package` to
`ghcr.io/sv-oss/function-xplane:pr-42` for the most recently published PR build, or
`ghcr.io/sv-oss/function-xplane:v1.14.1-pr.42.123456.1` for an exact version.
The workflow run summary lists the actual version and both OCI references.
Removing the label stops future triggers; already-running jobs and published
packages are not removed.

### Prerelease Cleanup

The [cleanup workflow](.github/workflows/cleanup-prereleases.yml) applies cleanup
every Sunday at 04:00 UTC. Manual runs default to **dry run**; disable that input
to apply cleanup immediately. Both jobs print their planned operations to the
run summary, and applying runs also report each completed operation.

Manual runs also accept an optional **retention-days** input:

- **Blank:** use the scheduled policy below.
- **Positive integer:** override the npm closed-PR tag retention and both OCI
  age thresholds. Open OCI PRs still retain their newest 3 builds and PR alias.
- **`0`:** force cleanup of all PR previews, including open PRs and their aliases,
  without age or newest-build protections. npm removes PR dist-tags only;
  published npm versions remain installable. Stable OCI images and shared
  architecture manifests referenced by retained images remain protected.

Use a dry run first before applying a zero-day cleanup. Negative, fractional,
and invalid values are rejected before either job modifies a registry.

- **npm:** remove matching `pr-<number>` dist-tags 7 days after PR closure.
  Published versions remain installable; nothing is deprecated or unpublished.
- **OCI, open PRs:** retain the newest 3 builds, all builds younger than 7 days,
  and the build carrying the moving `pr-<number>` alias.
- **OCI, closed PRs:** delete builds once both publication and PR closure are at
  least 30 days old, including their PR alias.
- **Safety:** only the exact publishing version format is eligible. Stable tags,
  unrelated images, and architecture manifests referenced by retained images
  are preserved. Exclusively owned child manifests are deleted only after their
  parent indexes. Inventory failures abort the affected job before cleanup.

OCI manifest inspection is skipped when no builds are eligible. Otherwise it
uses bounded parallel requests, per-request timeouts, and progress logging.

Cleanup always checks out the default branch, never PR code. Cleanup and both
publishing workflows share a concurrency group so registry mutations cannot race.
GitHub Actions may replace older pending runs within that group.


### Code Quality

- **Linting**: [Biome](https://biomejs.dev/) (formatting + linting)
- **Testing**: [Vitest](https://vitest.dev/)
- **Type Checking**: TypeScript strict mode
- **Build**: [tsup](https://tsup.egoist.dev/) (ESM + CommonJS)

## How It Works

### Dependency Tracking

Resources use `Proxy` wrappers on `spec` and `status` to intercept reads/writes:

```typescript
const vpc = new Resource(this, 'vpc', { spec: { cidr: '10.0.0.0/16' } });
const subnet = new Resource(this, 'subnet', { spec: {} });

// Reading vpc.status.id automatically records a dependency:
// vpc → subnet
subnet.spec.vpcId = vpc.status.id;
```

### Composition Lifecycle

1. **Instantiation**: Subclass `Composition`, add `Resource` instances in constructor
2. **Composition**: Framework collects resources and builds dependency graph
3. **Sequencing**: `resolveSequencing()` computes creation order from dependency edges
4. **Reconciliation**: `CompositionHandler` iteratively applies desired state, respecting sequencing
5. **Ready Detection**: Auto-ready checks if resources have reached target conditions
