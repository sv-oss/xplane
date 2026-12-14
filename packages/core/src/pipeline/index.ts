import type { ExternalResourceRequest } from '../contract.js';
import type { Composition } from '../core/composition.js';
import type { Resource } from '../core/resource.js';
import { getExternalRef, getResourceRef, hasUnresolvedLabels } from '../core/resource.js';
import { deleteResources } from './delete.js';
import { diagnose } from './diagnose.js';
import { emit } from './emit.js';
import { hydrate } from './hydrate.js';
import { resolve } from './resolve.js';
import { sequence } from './sequence.js';
import type { PipelineState } from './types.js';

export { diagnose } from './diagnose.js';
export { emit } from './emit.js';
export { hydrate } from './hydrate.js';
export { resolve } from './resolve.js';
export { sequence } from './sequence.js';
export type {
  DiagnosticReport,
  EmittedResource,
  PipelineState,
  ResourceClassification,
} from './types.js';

/**
 * Input to the pipeline — provided by the handler or simulator.
 */
export interface PipelineInput {
  /** The constructed Composition instance. */
  composition: Composition;
  /** Observed composed resources from Crossplane (keyed by resource name). */
  observedComposed: ReadonlyMap<string, Record<string, unknown>>;
  /** Observed existing/required resources (keyed by refKey). */
  observedRequired: ReadonlyMap<string, Record<string, unknown>[]>;
  /** Simulators supply a complete snapshot; omitted lookups are confirmed misses. */
  externalLookupsComplete?: boolean;
}

/**
 * Run the rendering pipeline, or reverse-dependency teardown for a deleting XR.
 *
 * Phases: hydrate → resolve → sequence → diagnose → emit
 */
export function runPipeline(
  input: PipelineInput,
): PipelineState & { externalResources: ExternalResourceRequest[] } {
  const resources = collectResources(input.composition);
  const externalResources = collectExternalRequests(resources);
  linkConstructDependencies(input.composition);

  const initialState: PipelineState = {
    composition: input.composition,
    resources,
    graph: input.composition.graph,
    observedComposed: input.observedComposed,
    observedRequired: input.observedRequired,
    classification: new Map(),
    diagnostics: [],
    emitted: [],
    xrStatusPatches: {},
  };

  if (input.composition.xr.metadata?.deletionTimestamp) {
    const pending =
      !input.externalLookupsComplete &&
      externalResources.some((request) => !input.observedRequired.has(request.refKey));
    return { ...deleteResources(initialState, pending), externalResources };
  }

  // Run phases sequentially — each transforms the state
  let state = initialState;
  state = hydrate(state);
  state = resolve(state);
  state = sequence(state);
  state = diagnose(state);
  state = emit(state);

  return { ...state, externalResources };
}

function collectExternalRequests(resources: Resource[]): ExternalResourceRequest[] {
  const requests: ExternalResourceRequest[] = [];
  for (const resource of resources) {
    const ref = getExternalRef(resource);
    if (!ref) continue;
    const base = {
      refKey: ref.refKey,
      apiVersion: ref.apiVersion,
      kind: ref.kind,
      ...(ref.namespace ? { namespace: ref.namespace } : {}),
    };
    if (ref.selector === 'labels') {
      if (!ref.matchLabels || hasUnresolvedLabels(ref.matchLabels)) continue;
      requests.push({ ...base, selector: 'labels', matchLabels: ref.matchLabels });
    } else if (typeof ref.name === 'string' && !ref.name.startsWith('__pending__')) {
      requests.push({ ...base, selector: 'name', name: ref.name });
    }
  }
  return requests;
}

/**
 * Collect all Resource instances from the composition's construct tree.
 */
function collectResources(composition: Composition): Resource[] {
  const resources: Resource[] = [];
  collectFromNode(composition, resources);
  return resources;
}

function collectFromNode(construct: import('constructs').Construct, resources: Resource[]): void {
  for (const child of construct.node.children) {
    // Check if it's a Resource (has our internals)
    if (isResourceInstance(child)) {
      resources.push(child as Resource);
    }
    // Recurse into children
    collectFromNode(child, resources);
  }
}

function isResourceInstance(obj: unknown): obj is Resource {
  if (obj === null || typeof obj !== 'object') return false;
  const r = obj as Record<string, unknown>;
  if (!('resource' in r) || r.resource === null || typeof r.resource !== 'object') return false;
  return 'autoReady' in (r.resource as object);
}

/**
 * Translate constructs-level `node.addDependency()` calls into explicit edges
 * on the dependency graph. For every construct C in the tree, every Resource
 * under C is made to depend on every Resource under each of C's dependency
 * targets. This way, blocking on construct-level dependencies fans out to
 * every leaf Resource the user expects.
 */
export function linkConstructDependencies(composition: Composition): void {
  const graph = composition.graph;
  const visit = (c: import('constructs').Construct): void => {
    const deps = c.node.dependencies;
    if (deps && deps.length > 0) {
      const dependents = collectResourcesUnder(c);
      if (dependents.length > 0) {
        for (const dep of deps) {
          const targets = collectResourcesUnder(dep);
          for (const d of dependents) {
            for (const t of targets) {
              if (d === t) continue;
              graph.addExplicitDependency(getResourceRef(d), getResourceRef(t));
            }
          }
        }
      }
    }
    for (const child of c.node.children) visit(child);
  };
  visit(composition);
}

function collectResourcesUnder(c: import('constructs').Construct): Resource[] {
  const out: Resource[] = [];
  const walk = (n: import('constructs').Construct): void => {
    if (isResourceInstance(n)) out.push(n);
    for (const child of n.node.children) walk(child);
  };
  walk(c);
  return out;
}
