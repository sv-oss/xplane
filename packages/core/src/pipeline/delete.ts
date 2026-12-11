import { getResourceRef, isExternal } from '../core/resource.js';
import { collectDependencyPairs, DependencyGraph } from '../tracking/dependency-graph.js';
import { isSyntheticUsageDoc, USAGE_API_VERSION } from '../usage/options.js';
import { stripServerFields } from './emit.js';
import type { EmittedResource, PipelineState } from './types.js';

interface Metadata {
  name?: string;
  namespace?: string;
  deletionTimestamp?: string;
}

/** Retain dependencies until their observed dependents have actually disappeared. */
export function deleteResources(state: PipelineState): PipelineState {
  const composed = new Set(
    state.resources.filter((r) => !isExternal(r)).map((r) => getResourceRef(r).id),
  );
  const graph = new DependencyGraph();
  for (const id of composed) graph.addResource({ id });
  for (const pair of collectDependencyPairs(state.graph, state.composition.collector.edges)) {
    if (composed.has(pair.byId) && composed.has(pair.ofId)) {
      graph.addExplicitDependency({ id: pair.byId }, { id: pair.ofId });
    }
  }
  const sorted = graph.topologicalSort();
  if (sorted.order === null) {
    throw new Error(
      `Cannot order resource deletion: circular dependency ${sorted.cycle.join(' -> ')}`,
    );
  }

  const removeResources = new Set([...composed].map(resourceName));
  const observedByRef = new Map<string, string>();
  const usages: Array<Record<string, unknown>> = [];
  for (const [id, doc] of state.observedComposed) {
    if (
      isSyntheticUsageDoc(doc) &&
      doc.apiVersion === USAGE_API_VERSION &&
      (doc.kind === 'Usage' || doc.kind === 'ClusterUsage')
    ) {
      usages.push(doc);
      removeResources.add(resourceName(id));
    } else if (!composed.has(id)) {
      throw new Error(
        `Cannot order resource deletion: observed resource '${id}' is not declared. ` +
          'Keep resource declarations and dependencies stable throughout teardown.',
      );
    } else {
      const meta = doc.metadata as Metadata | undefined;
      observedByRef.set(referenceKey(doc.apiVersion, doc.kind, meta?.name, meta?.namespace), id);
    }
  }

  // A deleting composed Usage waits for its "by" resource. Omit both together,
  // but keep its "of" resource until protection has drained.
  const protectedIds = new Set<string>();
  for (const doc of usages) {
    const spec = doc.spec as
      | {
          of?: {
            apiVersion?: string;
            kind?: string;
            resourceRef?: { name?: string; namespace?: string };
          };
        }
      | undefined;
    const of = spec?.of;
    if (
      typeof of?.apiVersion !== 'string' ||
      typeof of.kind !== 'string' ||
      typeof of.resourceRef?.name !== 'string'
    ) {
      throw new Error(
        'Cannot order resource deletion: synthetic Usage has an invalid spec.of reference',
      );
    }
    const meta = doc.metadata as Metadata | undefined;
    const id = observedByRef.get(
      referenceKey(
        of.apiVersion,
        of.kind,
        of.resourceRef.name,
        of.resourceRef.namespace ?? meta?.namespace,
      ),
    );
    if (id) protectedIds.add(id);
  }

  // Traverse the full declared graph, including absent intermediate resources.
  for (const id of sorted.order.reverse()) {
    if (!state.observedComposed.has(id) && !protectedIds.has(id)) continue;
    for (const dependency of graph.getDependencies(id)) protectedIds.add(dependency);
  }

  const emitted: EmittedResource[] = [];
  for (const id of protectedIds) {
    const observed = state.observedComposed.get(id);
    if (!observed || (observed.metadata as Metadata | undefined)?.deletionTimestamp) continue;
    const name = resourceName(id);
    emitted.push({
      name,
      document: stripServerFields(observed),
      autoReady: false,
      readyChecks: [],
      preserved: true,
    });
    removeResources.delete(name);
  }
  return { ...state, emitted, deletion: { removeResources: [...removeResources] } };
}

function resourceName(id: string): string {
  return id.slice('Composition/'.length);
}

function referenceKey(
  apiVersion: unknown,
  kind: unknown,
  name: string | undefined,
  namespace: string | undefined,
): string {
  return JSON.stringify([apiVersion, kind, name, namespace ?? '']);
}
