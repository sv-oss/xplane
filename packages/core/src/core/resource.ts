import { Construct } from 'constructs';

import type { ReadyCheck, ReadyCheckFn } from '../readiness/index.js';
import {
  createLazyWriteProxy,
  createPrimitiveReadProxy,
  createReadProxy,
  createWriteProxy,
  type DependencyGraph,
  type EdgeCollector,
  ensureChildContainer,
  getReadProxyMeta,
  isReadProxy,
  Pending,
  ReadOnlyResourceError,
  type ResourceRef,
  resolveAssignedValue,
} from '../tracking/index.js';
import { processStringValue } from '../tracking/token-registry.js';
import { compositionStorage } from './context.js';

/** Construct id hidden from a resource's logical identity, enabling refactoring
 * without renaming composed resources (mirrors aws/constructs `HIDDEN_ID`). */
export const HIDDEN_ID = 'Default';

/**
 * Derive a resource's logical id from its construct path by dropping every
 * segment equal to {@link HIDDEN_ID}. The root segment is always preserved.
 * Throws when nothing remains (a resource using the reserved id as its only id).
 */
export function computeLogicalId(path: string): string {
  const segments = path.split('/');
  const kept = segments.filter((seg, i) => i === 0 || seg !== HIDDEN_ID);
  if (kept.length <= 1) {
    throw new Error(
      `A resource may not use the reserved id '${HIDDEN_ID}' as its only identity ` +
        `(construct path '${path}'). Give it a distinct id.`,
    );
  }
  return kept.join('/');
}

// ─── Types ────────────────────────────────────────────────────────────────────

/** Minimal shape for a Kubernetes resource — only apiVersion + kind required. */
export interface KubernetesResource {
  apiVersion: string;
  kind: string;
  metadata?: {
    name?: string;
    namespace?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** Props passed to the Resource constructor — becomes the desired document. */
export interface ResourceProps {
  apiVersion: string;
  kind: string;
  [key: string]: unknown;
}

/** Framework configuration accessible via `resource.resource`. */
export interface ResourceConfig<TObserved = Record<string, unknown>> {
  autoReady: boolean;
  addReadyCheck(fn: (observed: TObserved) => boolean | undefined, priority?: number): void;
}

/** Internal metadata stored per Resource (not exposed on the proxy). */
interface ResourceInternals {
  /** Unique reference for the dependency graph. */
  ref: ResourceRef;
  /** The desired document (what the user wrote). */
  desired: Record<string, unknown>;
  /** The observed document (populated by the hydrate phase). */
  observed: Record<string, unknown>;
  /** Whether this is an external (existing) resource. */
  external: boolean;
  /** For external resources: the lookup key. */
  externalRef?: ExternalResourceRef;
  /**
   * For external resources: Crossplane has answered the lookup (possibly with
   * no match). Captured at construction and hydration rather than read from the
   * ambient composition context, so it stays valid after that scope exits.
   */
  requirementResolved?: boolean;
  /** Framework config. */
  config: ResourceConfig;
  /** Custom readiness checks registered by the composition author. */
  readyChecks: ReadyCheck[];
  /** The dependency graph. */
  graph: DependencyGraph;
  /** The edge collector. */
  collector: EdgeCollector;
}

export interface ExternalResourceRef {
  selector: 'name' | 'labels';
  apiVersion: string;
  kind: string;
  /** For selector:'name' — the name to match (may be unresolved). */
  name?: unknown;
  /** For selector:'labels' — the label map to match. */
  matchLabels?: Record<string, string>;
  namespace?: string;
  refKey: string;
}

// ─── WeakMap stores for internal data ─────────────────────────────────────────

const internals = new WeakMap<Resource, ResourceInternals>();

// ─── Resource class ───────────────────────────────────────────────────────────

/**
 * A Kubernetes resource within a Composition.
 *
 * The Resource instance acts as a "desired-first, fallback-to-observed" proxy:
 * - Reading a path that exists in the desired document returns the desired value.
 * - Reading a path that does NOT exist in desired falls through to a tracked
 *   ReadProxy over observed state (creates dependency edges).
 * - Writing always goes to the desired document.
 *
 * The only reserved properties are `node` (from Construct) and `resource`
 * (framework config namespace).
 */
export class Resource extends Construct {
  readonly resource: ResourceConfig;
  declare metadata: {
    name?: string;
    namespace?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    [key: string]: unknown;
  };

  constructor(scope: Construct, id: string, props: ResourceProps) {
    super(scope, id);

    const graph = scope.node.tryGetContext('xplane:graph') as DependencyGraph;
    const collector = scope.node.tryGetContext('xplane:collector') as EdgeCollector;

    if (!graph || !collector) {
      throw new Error('Resource must be created within a Composition tree.');
    }

    const logicalId = computeLogicalId(this.node.path);
    graph.registerLogicalId(logicalId, this.node.path);
    const ref: ResourceRef = { id: logicalId };
    graph.addResource(ref);

    const readyChecks: ReadyCheck[] = [];
    const config: ResourceConfig = {
      autoReady: true,
      addReadyCheck(fn: ReadyCheckFn, priority = 50) {
        readyChecks.push({ fn, priority });
      },
    };
    this.resource = config;

    // Process props — deep scan for ReadProxy values in the desired doc
    const desired = processDesiredProps(props, ref, collector);

    const internal: ResourceInternals = {
      ref,
      desired,
      observed: {},
      external: false,
      config,
      readyChecks,
      graph,
      collector,
    };
    internals.set(this, internal);

    // Pre-hydrate composed resources from observed data if available — so that
    // proxy reads during sibling construction (e.g. `Secret.fromExistingByName(this, other.status.x)`)
    // return real values instead of pending tokens that bake into construct IDs.
    const ctx = compositionStorage.getStore();
    if (ctx) {
      const observed = ctx.observedComposed.get(ref.id);
      if (observed) {
        Object.assign(internal.observed, observed);
      }
    }

    // Return a proxy over `this` that implements the desired-first/observed-fallback
    const proxy = createResourceProxy(this, internal);

    // Patch the construct tree so node.children / findAll() yield the proxy
    // instead of the raw instance (which was registered during super()).
    // biome-ignore lint/suspicious/noExplicitAny: accessing private _children is intentional
    (scope.node as any)._children[this.node.id] = proxy;

    // Patch node.host so that node.findAll() (used by .with()) starts from the
    // proxy rather than the raw instance. Without this, applyTo() receives the
    // raw Resource where declared-only fields like `spec` are undefined at runtime.
    // biome-ignore lint/suspicious/noExplicitAny: patching constructs Node internals is intentional
    (this.node as any).host = proxy;

    // biome-ignore lint/correctness/noConstructorReturn: Proxy wrapping is intentional
    return proxy;
  }

  /**
   * Read a value from this resource's OBSERVED document by dot-path (e.g.
   * `'metadata.annotations'`) or by path segments (e.g.
   * `['metadata', 'annotations', 'serving.knative.dev/creator']` — required for
   * keys that themselves contain dots).
   *
   * Unlike reading through the resource proxy, this NEVER falls back to desired
   * state, so it always reflects the runtime-observed value even after the
   * composition has written to the same path. Returns `defaultValue` (or
   * `undefined`) when any step of the path is missing.
   */
  getObserved<T = unknown>(path: string | readonly string[], defaultValue?: T): T | undefined {
    const internal = getResourceInternals(this);
    return getByPath(internal.observed, normalizePath(path), defaultValue) as T | undefined;
  }

  /**
   * For resources created with `fromExistingByName` / `fromExistingByLabels`:
   * true once Crossplane has answered the lookup, including when nothing
   * matched. `getObserved` is `undefined` both before the first answer and
   * when nothing matched, so use this to tell "not fetched yet" from
   * "does not exist". Always false for non-external resources, and false when
   * the lookup key is still unresolved.
   */
  isRequirementResolved(): boolean {
    return getResourceInternals(this).requirementResolved === true;
  }

  /**
   * Read a value from this resource's DESIRED document by dot-path or path
   * segments. Returns the raw stored value — which may be an unresolved pending
   * reference for a cross-resource assignment — or `defaultValue` when the path
   * is missing.
   */
  getDesired<T = unknown>(path: string | readonly string[], defaultValue?: T): T | undefined {
    const internal = getResourceInternals(this);
    return getByPath(internal.desired, normalizePath(path), defaultValue) as T | undefined;
  }

  /**
   * Write a value into this resource's DESIRED document by dot-path or path
   * segments, auto-creating intermediate objects along the way. Cross-resource
   * references are tracked (dependency edges / pending markers) exactly like a
   * normal property assignment.
   *
   * Intermediate path segments follow the deep-write collision policy: plain
   * objects are merged into, a stored reference is upgraded to a clone-and-merge,
   * and a primitive/array intermediate throws.
   *
   * With `{ overwrite: false }`, the write is skipped when the target path
   * already holds a value.
   */
  setDesired(
    path: string | readonly string[],
    value: unknown,
    options: { overwrite?: boolean } = {},
  ): void {
    const internal = getResourceInternals(this);
    const segments = normalizePath(path);
    const { overwrite = true } = options;

    const key = segments[segments.length - 1]!;
    const fullPath = segments.join('.');

    if (internal.external) throw new ReadOnlyResourceError(internal.ref, fullPath);

    let container = internal.desired;
    let walked = '';
    for (const seg of segments.slice(0, -1)) {
      walked = walked ? `${walked}.${seg}` : seg;
      container = ensureChildContainer(container, seg, walked);
    }

    if (!overwrite && container[key] !== undefined) return;
    container[key] = resolveAssignedValue(value, internal.ref, fullPath, internal.collector);
  }

  /**
   * Look up an existing cluster resource by name.
   * Returns a Resource that only has observed state (no desired output).
   *
   * The `name` parameter accepts either a plain string or a PrimitiveReadProxy
   * (returned when reading a tracked property like `ns.metadata.labels['x']`).
   * Proxies are coerced to their underlying string via `Symbol.toPrimitive`.
   */
  static fromExistingByName(
    scope: Construct,
    apiVersion: string,
    kind: string,
    name: unknown,
    namespace?: string,
  ): Resource {
    const resolvedName = coerceToString(name);
    const refKey = computeRefKey(apiVersion, kind, resolvedName, namespace);
    const id = `__existing__${refKey.replace(/\//g, '_')}`;

    const instance = new Resource(scope, id, { apiVersion, kind });
    const internal = internals.get(instance)!;
    internal.external = true;
    internal.externalRef = {
      selector: 'name',
      apiVersion,
      kind,
      name: resolvedName ?? name,
      namespace,
      refKey,
    };

    // Pre-hydrate from context if observed data is already available (from a prior iteration)
    const ctx = compositionStorage.getStore();
    if (ctx) {
      const list = ctx.requiredResources.get(refKey);
      if (list) {
        internal.requirementResolved = true;
        Object.assign(internal.observed, pickSingle(list, refKey));
      }
    }

    return instance;
  }

  /**
   * Look up an existing cluster resource by label selector.
   * Returns a Resource that only has observed state (no desired output).
   * Throws during hydration if 2+ resources match the selector.
   *
   * The identity of this Resource is derived from the selector (not the matched
   * name), so it exists and blocks dependents on the first iteration.
   */
  static fromExistingByLabels(
    scope: Construct,
    apiVersion: string,
    kind: string,
    matchLabels: Record<string, unknown>,
    namespace?: string,
  ): Resource {
    if (Object.keys(matchLabels).length === 0) {
      throw new Error('fromExistingByLabels: matchLabels must contain at least one label');
    }
    const resolvedLabels = coerceLabels(matchLabels);
    const refKey = computeLabelRefKey(apiVersion, kind, resolvedLabels, namespace);
    const id = `__existing_labels__${refKey.replace(/[/=:]/g, '_')}`;

    const instance = new Resource(scope, id, { apiVersion, kind });
    const internal = internals.get(instance)!;
    internal.external = true;
    internal.externalRef = {
      selector: 'labels',
      apiVersion,
      kind,
      matchLabels: resolvedLabels,
      namespace,
      refKey,
    };

    // Pre-hydrate from context if observed data is already available (from a prior iteration)
    const ctx = compositionStorage.getStore();
    if (ctx) {
      const list = ctx.requiredResources.get(refKey);
      if (list) {
        internal.requirementResolved = true;
        Object.assign(internal.observed, pickSingle(list, refKey));
      }
    }

    return instance;
  }

  /**
   * Generate a deterministic unique name based on the XR identity and construct path.
   * Useful for resource fields that need unique names (e.g., AWS resource names).
   */
  static uniqueName(
    scope: Construct,
    options: {
      maxLength?: number;
      separator?: string;
      allowedPattern?: RegExp;
      extra?: string;
    } = {},
  ): string {
    const maxLength = options.maxLength ?? 63;
    const separator = options.separator ?? '-';
    const allowedPattern = options.allowedPattern ?? /[^a-zA-Z0-9]/g;
    const escapedSep = separator.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const collapseRe = new RegExp(`${escapedSep}+`, 'g');

    const clean = (s: string) =>
      s
        .replace(/\s+/g, '')
        .replace(allowedPattern, separator)
        .replace(collapseRe, separator)
        .replace(new RegExp(`^${escapedSep}|${escapedSep}$`, 'g'), '');

    const xrMeta = scope.node.tryGetContext('xplane:xr-meta') as
      | { name?: string; namespace?: string }
      | undefined;

    const parts: string[] = [];
    if (xrMeta?.namespace) parts.push(clean(xrMeta.namespace));
    if (xrMeta?.name) parts.push(clean(xrMeta.name));
    for (const s of scope.node.scopes.slice(1)) {
      if (s.node.id === HIDDEN_ID) continue;
      const c = clean(s.node.id);
      if (c) parts.push(c);
    }
    if (options.extra) {
      const c = clean(options.extra);
      if (c) parts.push(c);
    }

    const full = parts.join(separator);
    const hash = shortHash(full);
    const withHash = `${full}${separator}${hash}`;

    if (withHash.length <= maxLength) return withHash;
    const prefix = full.slice(0, maxLength - hash.length - separator.length);
    return `${prefix}${separator}${hash}`;
  }

  /**
   * Like {@link uniqueName} but produces names compliant with RFC 1123 DNS labels:
   * lowercase alphanumeric characters and hyphens only, starting and ending with
   * an alphanumeric character. Suitable for use as Kubernetes resource names.
   */
  static uniqueNameRfc1123(
    scope: Construct,
    options: {
      maxLength?: number;
      extra?: string;
    } = {},
  ): string {
    const maxLength = options.maxLength ?? 63;

    const clean = (s: string) =>
      s
        .toLowerCase()
        .replace(/\s+/g, '')
        .replace(/[^a-z0-9-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');

    const xrMeta = scope.node.tryGetContext('xplane:xr-meta') as
      | { name?: string; namespace?: string }
      | undefined;

    const parts: string[] = [];
    if (xrMeta?.namespace) parts.push(clean(xrMeta.namespace));
    if (xrMeta?.name) parts.push(clean(xrMeta.name));
    for (const s of scope.node.scopes.slice(1)) {
      if (s.node.id === HIDDEN_ID) continue;
      const c = clean(s.node.id);
      if (c) parts.push(c);
    }
    if (options.extra) {
      const c = clean(options.extra);
      if (c) parts.push(c);
    }

    const full = parts.join('-');
    const hash = shortHash(full);
    const withHash = `${full}-${hash}`;

    if (withHash.length <= maxLength) return withHash;
    const prefix = full.slice(0, maxLength - hash.length - 1);
    const trimmedPrefix = prefix.replace(/-+$/, '');
    return trimmedPrefix ? `${trimmedPrefix}-${hash}` : hash;
  }
}

// ─── Internal accessors (used by pipeline phases) ─────────────────────────────

export function getResourceInternals(resource: Resource): ResourceInternals {
  const internal = internals.get(resource);
  if (!internal) throw new Error('Resource internals not found');
  return internal;
}

export function getResourceRef(resource: Resource): ResourceRef {
  return getResourceInternals(resource).ref;
}

export function getDesiredDocument(resource: Resource): Record<string, unknown> {
  return getResourceInternals(resource).desired;
}

export function getObservedDocument(resource: Resource): Record<string, unknown> {
  return getResourceInternals(resource).observed;
}

export function hydrateObserved(resource: Resource, data: Record<string, unknown>): void {
  const internal = getResourceInternals(resource);
  Object.assign(internal.observed, data);
}

/** Record that Crossplane has answered this external resource's lookup. */
export function markRequirementResolved(resource: Resource): void {
  getResourceInternals(resource).requirementResolved = true;
}

export function isExternal(resource: Resource): boolean {
  return getResourceInternals(resource).external;
}

export function getExternalRef(resource: Resource): ExternalResourceRef | undefined {
  return getResourceInternals(resource).externalRef;
}

export function getReadyChecks(resource: Resource): ReadyCheck[] {
  return getResourceInternals(resource).readyChecks;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Coerce a value to a string, handling PrimitiveReadProxy objects that wrap
 * primitive values behind a `Symbol.toPrimitive` method.
 * Returns `undefined` if the value cannot be resolved to a string.
 *
 * Reads via `valueOf` rather than `String()`/`Symbol.toPrimitive`: the latter
 * intentionally returns a registry-backed token on `PrimitiveReadProxy` so
 * template-literal coercion can record dependency edges. For ID/name use
 * sites we need the raw concrete value, otherwise we'd construct lookup
 * keys containing `__pending__tpl_*__` tokens.
 */
function coerceToString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  // Only unwrap proxy-like objects (not raw primitives like `42`, which
  // should fall through to the caller's `name` fallback). PrimitiveReadProxy
  // exposes the raw value via `valueOf` — bypassing `Symbol.toPrimitive`,
  // which intentionally returns a registry-backed token under a composition
  // run so template-literal coercion can record dependency edges.
  if (value != null && typeof value === 'object') {
    const v = value as { valueOf?: () => unknown };
    if (typeof v.valueOf === 'function') {
      const raw = v.valueOf();
      if (typeof raw === 'string') return raw;
      if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
    }
  }
  return undefined;
}

export function computeRefKey(
  apiVersion: string,
  kind: string,
  name: string | undefined,
  namespace?: string,
): string {
  const namePart = name ?? '__unresolved__';
  if (namespace) return `${apiVersion}/${kind}/${namespace}/${namePart}`;
  return `${apiVersion}/${kind}/${namePart}`;
}

/** Compute a deterministic refKey from a label selector — labels sorted for stability. */
export function computeLabelRefKey(
  apiVersion: string,
  kind: string,
  labels: Record<string, string>,
  namespace?: string,
): string {
  const labelPart = Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k]}`)
    .join(',');
  const prefix = namespace ? `${apiVersion}/${kind}/${namespace}` : `${apiVersion}/${kind}`;
  return `${prefix}?${labelPart}`;
}

/**
 * Pick the single item from a required-resource list.
 * Throws if 2+ items are returned — the caller expected at most one match.
 */
export function pickSingle(
  list: Record<string, unknown>[],
  refKey: string,
): Record<string, unknown> | undefined {
  if (list.length > 1) {
    throw new Error(
      `required resource selector '${refKey}' matched ${list.length} resources but at most one was expected`,
    );
  }
  return list[0];
}

/**
 * Normalize a path argument into non-empty segments. Strings are split on `.`;
 * arrays are taken verbatim so keys containing dots (e.g. annotation keys) can
 * be addressed unambiguously.
 */
function normalizePath(path: string | readonly string[]): string[] {
  const segments = typeof path === 'string' ? path.split('.') : [...path];
  if (segments.length === 0 || segments.some((s) => s === '')) {
    throw new Error(`Invalid path: ${JSON.stringify(path)}`);
  }
  return segments;
}

/**
 * Read a nested value by path segments, returning `defaultValue` when any step
 * is missing or the traversal hits a non-object.
 */
function getByPath(
  doc: Record<string, unknown>,
  segments: string[],
  defaultValue: unknown,
): unknown {
  let current: unknown = doc;
  for (const seg of segments) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return defaultValue;
    }
    current = (current as Record<string, unknown>)[seg];
  }
  return current === undefined ? defaultValue : current;
}

function shortHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h) ^ s.charCodeAt(i);
    h = h >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * Process the desired props — deep-scan for ReadProxy values and replace them
 * with Pending markers (recording edges in the collector).
 */
function processDesiredProps(
  props: ResourceProps,
  owner: ResourceRef,
  collector: EdgeCollector,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    result[key] = processValue(value, owner, key, collector);
  }
  return result;
}

function processValue(
  value: unknown,
  owner: ResourceRef,
  path: string,
  collector: EdgeCollector,
): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    return processStringValue(value, (meta) => {
      collector.add({ from: meta.owner, fromPath: meta.path, to: owner, toPath: path });
    });
  }

  if (typeof value !== 'object') return value;

  if (isReadProxy(value)) {
    const meta = getReadProxyMeta(value)!;
    collector.add({
      from: meta.owner,
      fromPath: meta.path,
      to: owner,
      toPath: path,
    });
    // Try to get concrete value
    const prim = tryExtractPrimitive(value);
    if (prim !== undefined) return prim;
    return new Pending(meta.owner, meta.path);
  }

  if (Array.isArray(value as object)) {
    return (value as unknown[]).map((item, i) =>
      processValue(item, owner, `${path}[${i}]`, collector),
    );
  }

  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    result[key] = processValue(val, owner, `${path}.${key}`, collector);
  }
  return result;
}

function tryExtractPrimitive(proxy: object): string | number | boolean | undefined {
  const valueOfFn = (proxy as { valueOf?: () => unknown }).valueOf;
  if (typeof valueOfFn === 'function') {
    const result = valueOfFn.call(proxy);
    if (result !== undefined && result !== null && typeof result !== 'object') {
      return result as string | number | boolean;
    }
  }
  return undefined;
}

/**
 * Creates the "desired-first, fallback-to-observed" proxy around a Resource.
 */
function createResourceProxy(resource: Resource, internal: ResourceInternals): Resource {
  const { ref, desired, collector } = internal;

  const proxy = new Proxy(resource, {
    get(target, prop, receiver) {
      // Framework reserved properties
      if (prop === 'node') return Reflect.get(target, prop, receiver);
      if (prop === 'resource') return Reflect.get(target, prop, receiver);
      if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver);

      // Prototype methods and inherited Construct methods (e.g. .with(), .toString())
      if (prop === 'constructor') return Reflect.get(target, prop, receiver);
      const protoValue = Reflect.get(target, prop, receiver);
      if (typeof protoValue === 'function') return protoValue.bind(proxy);

      // Check desired first
      if (prop in desired) {
        const value = desired[String(prop)];
        if (typeof value === 'object' && value !== null && !Pending.is(value)) {
          // Return a WriteProxy so nested writes go to desired
          // Pass observed at the same path for fallback reads
          const observed = internal.observed;
          const observedAtPath =
            String(prop) in observed && typeof observed[String(prop)] === 'object'
              ? (observed[String(prop)] as Record<string, unknown>)
              : {};
          return createWriteProxy(value as object, {
            owner: ref,
            collector,
            basePath: String(prop),
            observed: observedAtPath,
            readOnly: internal.external,
          });
        }
        return value;
      }

      // Fallback to observed via ReadProxy
      const observed = internal.observed;
      if (String(prop) in observed) {
        const value = observed[String(prop)];
        if (typeof value === 'object' && value !== null) {
          // Return a lazy-write proxy so reads fall through to observed while
          // nested writes auto-vivify into desired.
          return createLazyWriteProxy({
            owner: ref,
            collector,
            path: String(prop),
            target: createReadProxy(value as object, ref, String(prop)),
            materialize: () => ensureChildContainer(desired, String(prop), String(prop)),
            readOnly: internal.external,
          });
        }
        // Primitive observed value — wrap in ReadProxy for tracking
        return createPrimitiveReadProxyFromResource(value, ref, String(prop));
      }

      // Path exists in neither — return a lazy-write proxy that behaves as a
      // ReadProxy for reads but auto-initializes the path in desired on write.
      return createLazyWriteProxy({
        owner: ref,
        collector,
        path: String(prop),
        target: createReadProxy(Object.create(null) as object, ref, String(prop)),
        materialize: () => ensureChildContainer(desired, String(prop), String(prop)),
        readOnly: internal.external,
      });
    },

    set(target, prop, value) {
      if (typeof prop === 'symbol') return Reflect.set(target, prop, value);
      if (prop === 'resource') return Reflect.set(target, prop, value);

      // All writes go to desired, processing ReadProxy values
      const path = String(prop);
      if (internal.external) throw new ReadOnlyResourceError(ref, path);
      desired[path] = processValue(value, ref, path, collector);
      return true;
    },

    has(target, prop) {
      if (typeof prop === 'symbol') return Reflect.has(target, prop);
      if (prop === 'node' || prop === 'resource') return true;
      return prop in desired || prop in internal.observed;
    },
  }) as Resource;

  // Store internal mapping for the proxy too, so internals.get(proxy) works
  internals.set(proxy, internal);
  return proxy;
}

/**
 * Coerce a Record<string, unknown> of label values to Record<string, string>.
 * Values are coerced via coerceToString (handles PrimitiveReadProxy).
 * Any unresolvable value is left as-is (will be filtered in run.ts).
 */
function coerceLabels(raw: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const coerced = coerceToString(v);
    if (coerced !== undefined) {
      result[k] = coerced;
      continue;
    }

    // Allow unresolved tracked reads (stringify to __pending__* tokens).
    if (v != null && typeof v === 'object' && isReadProxy(v)) {
      result[k] = String(v);
      continue;
    }

    // Allow plain primitives.
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      result[k] = String(v);
      continue;
    }

    throw new Error(
      `fromExistingByLabels: label '${k}' must be a string (or a tracked read), got ${v === null ? 'null' : typeof v}`,
    );
  }
  return result;
}

/** Returns true when any label value contains an unresolved pending token. */
export function hasUnresolvedLabels(labels: Record<string, string>): boolean {
  return Object.values(labels).some((v) => v.startsWith('__pending__'));
}

/**
 * Wrap a primitive observed value so it carries ReadProxy metadata
 * for dependency tracking when assigned elsewhere.
 */
function createPrimitiveReadProxyFromResource(
  value: unknown,
  owner: ResourceRef,
  path: string,
): unknown {
  if (value === null || value === undefined) return value;
  return createPrimitiveReadProxy(value as string | number | boolean, owner, path);
}
