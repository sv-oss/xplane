# Framework Usage

Work in progress - documentation for using the core framework to author compositions in TypeScript. This is a higher-level overview; see the source code and tests for more details and examples.

### Install in Your Project (for development)

Add xplane packages to your TypeScript project:

```bash
npm install @xplane/core
# or
pnpm add @xplane/core
```

### Generate Types

```bash
# From CRDs
npx @xplane/codegen generate-types-from crd \
  --uri https://doc.crds.dev/raw/github.com/kubernetes-sigs/karpenter@v1.5.0 \
  --output-dir src/generated

# From Crossplane CompositeResourceDefinitions (XRDs)
npx @xplane/codegen generate-types-from xrd \
  --uri ./path/to/xrd.yaml \
  --output-dir src/generated

# From Kubernetes core API schema version
npx @xplane/codegen generate-types-from k8s \
  --k8s-version v1.31.0 \
  --output-dir src/generated

# From a Crossplane provider OCI package
npx @xplane/codegen generate-types-from xpkg \
  --oci xpkg.upbound.io/upbound/provider-aws-ec2:v2.5.0 \
  --groups ec2.aws.upbound.io \
  --output-dir src/generated
```

---

### Architecture: Runtime / Framework Contract

xplane separates the **runtime** (`@xplane/function`) from the **framework** (`@xplane/core`) via a clean contract:

```
┌─────────────────────────┐       ┌─────────────────────────┐
│   @xplane/function      │       │   @xplane/core          │
│   (runtime)             │       │   (framework)           │
│                         │       │                         │
│ • Crossplane SDK I/O    │       │ • Composition class     │
│ • Request extraction    │ ───── │ • Resource tracking     │
│ • Response building     │       │ • Pipeline engine       │
│ • Loader dispatch       │       │ • runComposition()      │
└─────────────────────────┘       └─────────────────────────┘
            │                                  │
            ▼                                  ▼
    CompositionInput (plain data)     CompositionResult (plain data)
```

The boundary is defined by `CompositionModule`:

```ts
interface CompositionModule {
  run(input: CompositionInput): CompositionResult;
}
```

- **`CompositionInput`** — plain serializable data: `xr`, `pipelineContext`, `observedComposed`, `observedRequired`
- **`CompositionResult`** — plain serializable data: `resources`, `externalResources`, `xrStatus`, `diagnostics`

The runtime never touches framework internals (no WeakMaps, no AsyncLocalStorage, no proxy access). The framework's `runComposition()` is the single entry point that:

1. Sets up internal context (DependencyGraph, EdgeCollector, AsyncLocalStorage)
2. Instantiates the Composition class
3. Runs the pipeline (hydrate → resolve → sequence → diagnose → emit)
4. Evaluates readiness per resource
5. Returns a fully serializable `CompositionResult`

---

### Author a Composition

A composition is a class that extends `Composition` and creates resources in its constructor:

```ts
import { Composition, Resource } from '@xplane/core';

class MyComposition extends Composition {
  constructor() {
    super();

    const vpc = new Resource(this, 'vpc', {
      apiVersion: 'ec2.aws.crossplane.io/v1beta1',
      kind: 'VPC',
      spec: {
        forProvider: {
          region: this.xr.spec.region,
          cidrBlock: '10.0.0.0/16',
        },
      },
    });

    // Cross-resource dependencies are tracked automatically
    const subnet = new Resource(this, 'subnet', {
      apiVersion: 'ec2.aws.crossplane.io/v1beta1',
      kind: 'Subnet',
      spec: {
        forProvider: {
          region: this.xr.spec.region,
          vpcId: vpc.status.atProvider.vpcId, // creates a dependency edge
        },
      },
    });
  }
}
```

#### Typing `this.xr` and `this.pipelineContext`

`Composition` is generic in three parameters and `Composition<TSpec, TStatus, TContext>` propagates the types through to the proxies you read from in the constructor:

```ts
class Composition<
  TSpec    = Record<string, unknown>,   // shape of this.xr.spec
  TStatus  = Record<string, unknown>,   // shape of this.xr.status (also written via this.xr.status = ...)
  TContext extends object = Record<string, unknown>, // map of keys → values for this.pipelineContext.get(...)
>
```

Supplying the parameters gives you full editor completion and type-checking on `this.xr.spec.*`, on values you write to `this.xr.status`, and on `this.pipelineContext.get('some-key')` — the returned value is narrowed to `TContext[key] | undefined`. Without parameters everything falls back to `Record<string, unknown>` and you'll be casting at every read.

```ts
import { Composition, type CompositionInput, runComposition } from '@xplane/core';
import type { MyAppSpec, MyAppStatus } from './generated/example.io.v1alpha1.js';

interface PipelineContext {
  'apiextensions.crossplane.io/environment': { vpcId: string; region: string };
}

class MyComposition extends Composition<MyAppSpec, MyAppStatus, PipelineContext> {
  constructor() {
    super();

    const env = this.pipelineContext.get('apiextensions.crossplane.io/environment')!;
    // env is { vpcId: string; region: string }

    this.xr.status.ready = true; // type-checked against MyAppStatus
    const region = this.xr.spec.region; // typed from MyAppSpec
  }
}

export const run = (input: CompositionInput) => runComposition(MyComposition, input);
```

`MyAppSpec` and `MyAppStatus` can be produced for you by the codegen — point [`@xplane/codegen generate-types-from xrd`](README.md#code-generator) at the XRD's YAML and it emits the matching `interface <Kind>Spec` / `interface <Kind>Status` (plus a `class <Kind> extends Resource`) for every served version. The `TContext` map is repo-specific; declare it once (e.g. `schemas/pipeline-context.ts`) and reuse it across compositions.

---

### Grouping Resources into Reusable Constructs

You can group resources in a class that extends `Construct`. The id of the class becomes part of the path of each resource inside it. A resource at `Composition/network/subnet` is emitted under the name `network/subnet`.

xplane removes any path segment named `Default` when it builds the logical name. This lets you wrap a resource in a new construct, or move it in the tree, without a change to its emitted name. A changed name makes Crossplane delete and recreate the resource, so this keeps a refactor safe.

Give the main resource inside a construct the id `Default`. The resource then takes the name of its parent construct:

```ts
class Vpc extends Construct {
  readonly resource: Resource;
  constructor(scope: Construct, id: string) {
    super(scope, id);
    this.resource = new Resource(this, 'Default', { apiVersion: 'ec2/v1', kind: 'VPC' });
  }
}

// new Vpc(this, 'vpc') emits one resource named "vpc".
```

Two limits apply. A resource may not use `Default` as its only id at the composition root. Two resources may not reduce to the same logical name, and xplane throws an error that names both.

---

### Reading Existing Cluster Resources

Use `Resource.fromExistingByName()` to read data from resources that already exist in the cluster (not managed by your composition). This leverages Crossplane's **Required Resources** mechanism to fetch live cluster state.

```ts
import { Composition, Resource } from '@xplane/core';

class MyComposition extends Composition {
  constructor() {
    super();

    // Read an existing GCP Project resource from the cluster
    const project = Resource.fromExistingByName(
      this,
      'gcp.upbound.io/v1beta1',
      'Project',
      'shared-project',
    );

    // Use fields from the existing resource — creates a dependency edge
    new Resource(this, 'bucket', {
      apiVersion: 'storage.gcp.upbound.io/v1beta1',
      kind: 'Bucket',
      spec: {
        forProvider: {
          project: project.status.atProvider.projectId,
        },
      },
    });
  }
}
```

#### Available Proxies

Each existing resource provides three tracked proxies:

| Proxy     | Description                                         | Example                               |
| --------- | --------------------------------------------------- | ------------------------------------- |
| `.status` | Observed status fields                              | `project.status.atProvider.projectId` |
| `.spec`   | Observed spec fields                                | `project.spec.forProvider.region`     |
| `.root`   | Arbitrary top-level fields (beyond `spec`/`status`) | `secret.root.data.password`           |

The `.root` proxy is useful for non-standard resources like Secrets or ConfigMaps that store data outside `spec`/`status`:

```ts
// Read a Secret's data field
const dbSecret = Resource.fromExistingByName(this, 'v1', 'Secret', 'db-creds', 'default');

new Resource(this, 'connection', {
  apiVersion: 'example.io/v1',
  kind: 'Connection',
  spec: {
    password: dbSecret.root.data.password,
  },
});
```

#### Namespaced Resources

Pass a namespace as the fifth argument:

```ts
const secret = Resource.fromExistingByName(this, 'v1', 'Secret', 'my-secret', 'my-namespace');
```

#### Selecting By Labels

When you do not know a resource's name but can identify it by labels, use
`Resource.fromExistingByLabels()`. It maps to Crossplane's `matchLabels` selector.

```ts
const config = Resource.fromExistingByLabels(this, 'v1', 'ConfigMap', {
  env: 'prod',
  project: 'acme',
});

new Resource(this, 'app', {
  apiVersion: 'example.io/v1',
  kind: 'App',
  spec: { region: config.root.data.region },
});
```

The selector must match **at most one** resource. If Crossplane returns more than one
match, synthesis throws — narrow the labels until the match is unique. `matchLabels` must
contain at least one label; an empty object throws immediately. Pass a namespace as the
fifth argument to scope the lookup. In every other respect (read-only proxies, dependency
blocking, resolution across iterations) it behaves exactly like `fromExistingByName`.

#### Generated Types

When using `@xplane/codegen`, generated resource classes include typed `fromExistingByName`
and `fromExistingByLabels` static methods:

```ts
import { Project } from './generated/gcp.upbound.io/v1beta1/project.js';

const project = Project.fromExistingByName(this, 'shared-project');
const byLabel = Project.fromExistingByLabels(this, { env: 'prod' });
```

#### How It Works

1. On the first reconciliation, xplane emits a `requireResource` requirement telling Crossplane to fetch the resource by name.
2. Crossplane fetches the resource and provides it on the next function call.
3. On subsequent calls, the existing resource's observed state is populated, dependency edges resolve, and dependent resources unblock.
4. If the resource cannot be found after multiple iterations, a `MissingRequiredResource` condition is set on the XR.

> **Read-only.** Resources loaded via `fromExistingByName` represent existing cluster state and
> are never emitted, so they cannot be modified. Any write — a direct assignment
> (`secret.stringData = …`), a nested write (`secret.metadata.labels.x = …`), or `setDesired(...)`
> — throws a `ReadOnlyResourceError` rather than silently doing nothing. Reads (`getObserved`,
> `.status`/`.spec`/`.root`) work as normal.

---

### Direct Desired / Observed Access

Reading a field on a resource proxy is **desired-first**: once your composition writes to a
path, reading it back returns the _desired_ value and no longer sees the runtime-observed
state. When you need to inspect observed and desired state explicitly — for example to preserve
server-managed annotations that must survive your own writes — use the dedicated accessors:

```ts
// Read purely from OBSERVED state (never falls back to desired):
const creator = svc.getObserved(['metadata', 'annotations', 'serving.knative.dev/creator']);

// Read purely from DESIRED state, with an optional default:
const replicas = deploy.getDesired('spec.replicas', 1);

// Write into DESIRED state, auto-creating intermediate objects:
svc.setDesired('spec.forProvider.region', 'us-east-1');
// Use the array form for keys containing dots/slashes (annotation & label keys):
svc.setDesired(['metadata', 'annotations', 'serving.knative.dev/creator'], creator);

// Only write if the path isn't already set:
deploy.setDesired('spec.replicas', 3, { overwrite: false });
```

Paths are either a **dot-string** (`'spec.forProvider.region'`) or an **array of segments**.
Use the array form for keys that themselves contain dots or slashes (Kubernetes annotation and
label keys), where a dot-string would be ambiguous. `setDesired` tracks cross-resource references
(dependency edges / pending markers) exactly like a normal assignment.

### Deep Writes & Clone-and-Override

Nested assignments auto-create the intermediate objects, so this works even when `foo` is unset:

```ts
resource.spec.foo.bar = 'baz'; // creates spec.foo = { bar: 'baz' }
```

You can also **clone another resource's value and override parts of it**. Assign the reference,
then write child fields on top:

```ts
app.spec.template = other.spec.template; // reference the whole subtree
app.spec.template.metadata.labels.tier = 'frontend'; // override one field
```

At resolve time the referenced base is cloned and your overrides are deep-merged on top
(overrides win). If the referenced value turns out to be a primitive (no child fields to merge
into), the pipeline fails with a descriptive error; if the reference is not yet observed, the
resource stays blocked until it is.

#### Gotchas: references are snapshots, and don't spread them

**References are captured at assignment time — order matters.** Reading another resource's
field yields a _snapshot_ of that reference (the source resource + path), not a live binding.
Every cross-resource read behaves this way: resource fields, `setDesired`, constructor props,
and `this.xr.status` writes. So a later override on the source does **not** flow back into a
consumer that already captured it:

```ts
b.spec.foo = a.spec.foo; // b snapshots a.spec.foo
c.spec.foo = b.spec.foo; // c snapshots b.spec.foo — which is still a plain alias to a
b.spec.foo.bar = 'baz'; // adds an override to b ONLY

// Result: b.spec.foo → a's value + { bar }, but c.spec.foo → a's value (no bar).
```

If C is meant to track B's final value (override included), reference it **after** B is fully
configured — or reference B's own applied/observed state. (This differs from plain-JS object
aliasing, where all three names would share one mutable object.) A pure alias chain with no
overrides collapses transparently: `c` depends directly on `a`, so resolving `a` alone satisfies
the whole chain.

**Don't spread proxies or references.** A resource field / reference is a live proxy (or a
pending marker), not a plain object, so `{ ...resource.spec }` and `[...resource.status.list]`
do _not_ do what they look like:

- `{ ...aReference }` copies the pending marker's internals (or per-key proxies), not the
  concrete value — it silently replaces the target with the whole referenced value rather than
  merging fields.
- `[...observedArrayProxy]` yields raw elements but **drops dependency tracking** for them.

To read concrete values use `getObserved` / `getDesired`; to reference another resource use
direct assignment, `setDesired`, or the clone-and-override pattern above.

---

### Explicit Resource Dependencies

xplane already infers dependencies automatically whenever you read from another resource's `.status`, `.spec`, or `.root` proxy — the resulting `Pending` marker keeps the dependent blocked until the upstream field is observed. When you need an ordering that has **no field-level data flow**, use the constructs API's `node.addDependency()`:

```ts
const db = new Resource(this, 'db', { apiVersion: 'rds/v1', kind: 'Instance' /* ... */ });
const svc = new Resource(this, 'svc', { apiVersion: 'apps/v1', kind: 'Deployment' /* ... */ });

// Block `svc` until `db` is observed in the cluster AND Ready.
svc.node.addDependency(db);
```

Semantics:

- Works on any construct, not just `Resource`. `parentA.node.addDependency(parentB)` fans out to every `Resource` under `parentA`, each made to wait on every `Resource` under `parentB`.
- "Ready" uses the same checks as `xplane-utils watch` / `Resource.markReady(...)` — i.e. the resource's configured readiness checks plus `DEFAULT_CHECKS`. For external (`fromExistingByName`) targets, the dependency is satisfied as soon as Crossplane returns observed state.
- Blocked dependents surface as a `dependency` diagnostic on the XR (`"… is waiting for <target> to be Ready"`) and the resource is not emitted until the dependency is satisfied.
- Cycles introduced via `addDependency` are reported as `cycle` diagnostics.

---

### Automatic Reverse-Order Deletion

On Crossplane 2.5+, enable the alpha `--enable-function-controlled-deletion` feature
and configure the Crossplane Composition:

```yaml
spec:
  mode: Pipeline
  deletionPolicy: Pipeline
  # Existing compositeTypeRef and pipeline configuration remain unchanged.
```

There is no xplane setting to enable. `spec.mode: Pipeline` selects function-based
composition; the separate `spec.deletionPolicy: Pipeline` makes Crossplane invoke
functions when the XR has a deletion timestamp. With `Background` (the default)
or `Foreground`, Crossplane handles deletion without invoking xplane.

xplane automatically reverses both implicit field dependencies and explicit
`node.addDependency(...)` relationships. For `app -> database -> network`, it
omits `app` from desired state first, retains `database` until `app` disappears
from observed state, then deletes `database` before `network`. A resource with a
deletion timestamp still counts as present. Independent branches advance
concurrently, and resources that were never created are not created during
teardown. Crossplane first fetches resolvable external lookups so the constructor
can use their data to rebuild the graph. While a lookup is outstanding, xplane
retains observed application resources that are not already terminating.
Readiness and confirmed empty lookup results do not gate deletion.
Crossplane performs the actual deletes and removes the XR's finalizer only when
the whole pipeline desires nothing and its controlled resources are gone.

When `emitXplaneStatus` is enabled, `status.xplane.emittedResources` continues
updating during deletion. It lists all still-observed composed resources,
including retained and terminating resources, and removes entries as resources
disappear. Entries have `ready: false`, `blockedResources` is empty, and synthetic
Usage visibility still follows `usageOptions.includeInXplaneStatus`. This status
reporting does not re-add resources to desired state or publish constructor-derived
XR status patches. Existing application status is retained, with incoming pipeline
status taking precedence over observed values.

During teardown, `status.xplane.deletingResources` contains identities
(`apiVersion`, `kind`, `nodePath`, and optional `name`/`namespace`) of observed
resources whose deletion xplane has requested or whose deletion timestamp is
present. These remain a subset of `emittedResources`, which still lists all
resources that exist. `status.xplane.deletedResources` retains identities after
they disappear, until the XR itself disappears. History is restored from the
observed XR status on each invocation, not function context. Never-created live
desired resources are not treated as deleted. History begins with the first
persisted teardown status; resources already gone before then cannot be recovered.
Declare both new arrays in a restrictive XRD status schema, or preserve unknown
fields under `status.xplane`, so Kubernetes does not prune this history. If
synthetic Usages are visible, allow the optional `syntheticUsage: true` marker
on entries in all three resource lists. A construct path alone does not identify
a framework-generated Usage.

**Initial limitation: keep the resource graph stable throughout teardown.**
xplane reconstructs the graph by running the composition constructor on every
invocation; it does not persist dependency history. Keep declaring the same
resource identities and relationships even after resources start disappearing.
Do not conditionally remove declarations when the XR is deleting. Cycles,
constructor failures, and observed application resources no longer declared
produce explicit errors rather than an unordered fallback. Missing historical
edges cannot always be detected. Pin both the CompositionRevision and the
composition source/bundle immutably, and use explicit dependencies for
relationships not captured by tracked assignments.

Operational considerations:

- Rebuild full composition bundles with a deletion-aware `@xplane/core`. Upgrading
  the function alone does not replace bundled code. The runtime rejects a live
  result for a deleting XR rather than risking resource recreation.
- xplane must know the graph of resources it orders. In multi-function pipelines,
  place it after resource producers for keys it controls; later functions must
  not re-add withheld resources. Dependencies among another function's resources
  are not inferred. Unrecognized observed application resources stop teardown.
- External resources loaded with `fromExistingByName` or `fromExistingByLabels`
  are not deletion targets, but dependency paths through them still count.
- Existing framework-synthesized Usages are omitted during teardown, and new
  ones are not synthesized. xplane allows their dependents to delete while
  retaining protected dependencies until the Usage resources disappear.
- Use a plain XR delete. `--cascade=foreground` makes Crossplane defer to
  Kubernetes garbage collection and bypasses function-controlled ordering.
- A nested XR needs its own recorded `Pipeline` policy for internal ordered
  teardown (or `Foreground` to wait for unordered child deletion). Crossplane
  chooses propagation so those child policies can run. LegacyCluster XRs do not
  support these Composition deletion policies.
- Provider finalizers or an unavailable function can stall deletion indefinitely.
  Investigate XR events and resource finalizers; there is no timeout that
  downgrades to unordered deletion. Manually removing finalizers is an explicit
  operator escape hatch that can bypass cleanup and ordering guarantees.
- Kubernetes resource disappearance is the completion signal. Cloud deletion
  depends on provider finalizer behavior and delete/orphan management policies.

### Emitting Crossplane Usage Edges

xplane can synthesize Crossplane v2 `Usage` / `ClusterUsage` resources for dependency edges it observes — both field-level reads (`a.spec.x = b.status.y`) and explicit `node.addDependency(...)` links. This lets Crossplane protect dependencies from being deleted while a dependent still references them, even when the composition spans namespaced and cluster-scoped resources.

The two edge kinds are gated independently. Explicit edges are on by default; implicit (field-level) edges are off by default and must be opted into. Pass options to `super()` in your composition:

```ts
class MyComposition extends Composition {
  constructor() {
    super({
      usageOptions: {
        emitImplicitEdges: false, // synthesize Usages for field-level reads (default false)
        emitExplicitEdges: true, // synthesize Usages for node.addDependency links (default true)
        replayDeletion: false, // forwarded to spec.replayDeletion (default false)
        includeExternal: false, // emit Usages whose `of` is a fromExistingByName target (default false)
        includeInXplaneStatus: false, // show synthesized Usages in status.xplane.emittedResources (default false)
      },
    });
    // ... resources
  }
}
```

Behavior:

- One Usage doc per `(by, of)` pair. A pair contributed by both an explicit link and one or more field-level reads collapses into a single Usage; when the implicit path is enabled the field paths are surfaced in `spec.reason`.
- Synthesized Usages use `metadata.generateName` (derived from the two construct ids), so multiple XRs of the same composition in the same namespace get unique Kubernetes names — Crossplane assigns the random suffix and tracks the binding in the XR's `resourceRefs`.
- The scope is chosen from the dependent's observed `metadata.namespace`: present → `Usage` (namespaced), absent → `ClusterUsage`.
- Usages are only emitted after the dependent has observed state (Crossplane needs a concrete `apiVersion` / `kind` / `resourceRef.name` for `spec.by` / `spec.of`). On the first reconcile of a new dependent no Usage is emitted; it appears on the next reconcile.
- Resources whose `of` is an external (`fromExistingByName`) target are skipped unless `includeExternal: true`.
- Set `includeInXplaneStatus: true` to surface synthesized `Usage` / `ClusterUsage` docs in the XR's `status.xplane.emittedResources` list; by default they still flow through Crossplane's desired state but are hidden from that status (synthesized docs are stamped with the `xplane.crossplane.io/synthetic: usage` annotation for filtering).

---

### VM Sandbox & Bundling

When xplane runs your composition inside the Crossplane Function pod, it executes your code in a **Node.js VM sandbox** — an isolated JavaScript environment separate from the host process. This section explains how it works and how you can fully bundle your compositions without relying on the sandbox's built-in globals.

#### How the Sandbox Works

1. **Your composition code is loaded as a string** — either inline (embedded in the Crossplane input) or fetched from a git repository.
2. **A VM context is created** with a curated set of globals (like `console`, `JSON`, `Map`, etc.) and the core xplane classes (`Composition`, `Resource`, `Construct`, `runComposition`).
3. **Your code runs inside that context**, isolated from the host Node.js process. It cannot access the filesystem, network, or anything outside the sandbox unless explicitly provided.
4. **The sandbox looks for `exports.run`** — your bundle must export a `run` function with signature `(input: CompositionInput) => CompositionResult`. For thin bundles, use the sandbox-provided `runComposition` global to wrap your class.

#### How Context Flows (AsyncLocalStorage)

The xplane runtime uses Node.js `AsyncLocalStorage` to pass context (XR data, pipeline context, dependency graph) into your Composition constructor. The handler wraps instantiation in `compositionStorage.run(ctx, () => new YourComposition())`, so the `Composition` constructor automatically picks up the XR, pipeline context, and other runtime data.

This means:

- **If you rely on the sandbox globals** (don't bundle `@xplane/core`): your code uses the host's `Composition` and `Resource` classes directly. They share the same `compositionStorage` instance, so context flows naturally.
- **If you fully bundle `@xplane/core`**: your bundled copy has its own `AsyncLocalStorage` instance, but the sandbox evaluates your module with the host's `compositionStorage` already active — the `run()` wrapper around instantiation ensures context is available to any `AsyncLocalStorage` instance in the same async context.

#### Bundling Your Composition

**Option 1: Full bundle (recommended for production)**

Produce a fully self-contained bundle that includes `@xplane/core`. This decouples your composition from the function pod's runtime version:

```ts
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  format: 'cjs',
  platform: 'node',
  noExternal: [/@xplane\/core/, /constructs/],
});
```

**Option 2: Lightweight bundle with `vmGlobals()`**

Use the `vmGlobals()` plugin from `@xplane/devtools/bundler` to rewrite `@xplane/core` imports to reference the sandbox globals at build time. This produces smaller output but ties you to the function pod's `@xplane/core` version:

```ts
import { defineConfig } from 'tsdown';
import { vmGlobals } from '@xplane/devtools/bundler';

export default defineConfig({
  entry: ['src/index.ts'],
  format: 'cjs',
  platform: 'node',
  plugins: [vmGlobals()],
});
```

The `vmGlobals()` plugin is compatible with Rollup, Rolldown, and Vite. It works by intercepting imports:

- `import { Composition, Resource } from '@xplane/core'` → `const Composition = globalThis.Composition; ...`
- `import { Construct } from 'constructs'` → `const Construct = globalThis.Construct;`

> **Note:** The `vmGlobals()` approach produces smaller output but couples your composition to the pod's runtime version. For production deployments, prefer full bundles for version independence and reproducibility.

Your entry point just needs to export `run`:

```ts
import { runComposition } from '@xplane/core';
import { MyVpc } from './my-vpc.js';
export const run = (input) => runComposition(MyVpc, input);
```

The resulting CJS bundle assigns `exports.run = ...`, which is exactly what the sandbox expects.

#### What's Available in the Sandbox

If you do _not_ fully bundle and instead rely on the VM context, these globals are provided:

| Category      | Globals                                                                      |
| ------------- | ---------------------------------------------------------------------------- |
| xplane        | `Composition`, `Resource`, `Construct`, `runComposition`                     |
| Standard JS   | `JSON`, `Math`, `Date`, `Array`, `Object`, `Map`, `Set`, `RegExp`, `Promise` |
| Errors        | `Error`, `TypeError`, `RangeError`                                           |
| Text/Encoding | `TextEncoder`, `TextDecoder`, `Buffer`, `atob`, `btoa`                       |
| URLs          | `URL`, `URLSearchParams`, `encodeURIComponent`, `decodeURIComponent`         |
| Numbers       | `parseInt`, `parseFloat`, `isNaN`, `isFinite`                                |
| Other         | `console`, `require`, `exports`                                              |

No filesystem, network, or child process access is available inside the sandbox. The code has a **5-second execution timeout** to prevent infinite loops.

#### Example: Using Sandbox Globals

When relying on the sandbox-injected globals, you don't need any `import` statements — `Composition`, `Resource`, `runComposition`, and other classes are already in scope:

```js
class MyConfig extends Composition {
  constructor() {
    super();

    new Resource(this, 'config', {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: {
        namespace: this.xr.spec.namespace,
      },
      data: {
        appName: this.xr.spec.appName,
        environment: this.xr.spec.environment ?? 'production',
      },
    });
  }
}

exports.run = (input) => runComposition(MyConfig, input);
```

This code runs as-is inside the VM — no bundler, no build step. The sandbox provides `Composition`, `Resource`, `runComposition`, and `exports` automatically.

#### Summary

| Approach                                         | Pros                                              | Cons                                              |
| ------------------------------------------------ | ------------------------------------------------- | ------------------------------------------------- |
| **Full bundle with `exports.run`** (recommended) | Self-contained, no version coupling, reproducible | Larger output, duplicates classes in memory       |
| **Lightweight bundle with `vmGlobals()`**        | Minimal size, uses host's runtime                 | Tied to the function pod's `@xplane/core` version |
| **Rely on sandbox globals** (no bundler)         | Zero build step, smallest payload                 | Tied to pod version, no type safety               |
