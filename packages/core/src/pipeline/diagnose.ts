import {
  getDesiredDocument,
  getExternalRef,
  getObservedDocument,
  getResourceRef,
  isExternal,
  type Resource,
} from '../core/resource.js';
import { Pending, PendingMerge, PendingTemplate } from '../tracking/index.js';

import type { DiagnosticReport, PipelineState } from './types.js';

/**
 * DIAGNOSE phase: produce structured diagnostics for blocked resources.
 *
 * For each resource classified as 'blocked':
 * - Find all Pending markers in the desired document
 * - Report what they're waiting on (source resource + path)
 *
 * For circular dependencies (detected in sequence phase):
 * - Produce a 'cycle' diagnostic with the full cycle path
 */
export function diagnose(state: PipelineState): PipelineState {
  const diagnostics: DiagnosticReport[] = [];

  // Check for cycles from the graph
  const sortResult = state.graph.topologicalSort();
  if (sortResult.order === null && sortResult.cycle) {
    const firstCycleMember = sortResult.cycle[0];
    if (firstCycleMember) {
      diagnostics.push({
        resource: firstCycleMember,
        reason: 'cycle',
        cycle: sortResult.cycle,
      });
    }
  }

  // Report external resources that were required but not found.
  // Skip externals whose lookup name is itself unresolved (still a pending
  // template token, or non-string): the handler never sent a require for
  // them, so they aren't "not found" — they are downstream-blocked, and the
  // root cause (whatever upstream they're waiting on) will be reported on
  // its own.
  for (const resource of state.resources) {
    if (!isExternal(resource)) continue;
    const ref = getExternalRef(resource);
    if (!ref) continue;
    const observed = getObservedDocument(resource);
    if (Object.keys(observed).length > 0) continue; // hydrated, no problem
    if (typeof ref.name !== 'string' || ref.name.startsWith('__pending__')) continue;
    const nsDisplay = ref.namespace ? ` in namespace '${ref.namespace}'` : '';
    diagnostics.push({
      resource: getResourceRef(resource).id,
      reason: 'not-found',
      detail: `External resource ${ref.apiVersion}/${ref.kind} '${ref.name}'${nsDisplay} was required but not found by Crossplane`,
    });
  }

  const resourceById = new Map<string, Resource>();
  for (const resource of state.resources) resourceById.set(getResourceRef(resource).id, resource);

  // For each blocked resource, find pending paths. The full set is kept in
  // `pendingPathsByResource` so every blocked resource can say what it waits
  // for; only root causes are added to `diagnostics` (below).
  const pendingDiagnostics: DiagnosticReport[] = [];
  const pendingPathsByResource = new Map<string, NonNullable<DiagnosticReport['pendingPaths']>>();
  for (const resource of state.resources) {
    if (isExternal(resource)) continue;

    const ref = getResourceRef(resource);
    const classification = state.classification.get(ref.id);
    if (classification !== 'blocked') continue;

    // Skip if already reported as cycle member
    if (sortResult.order === null && sortResult.cycle?.includes(ref.id)) continue;

    const desired = getDesiredDocument(resource);
    const pendingPaths = findPendingPaths(desired, '', resourceById);

    if (pendingPaths.length > 0) {
      pendingPathsByResource.set(ref.id, pendingPaths);
      pendingDiagnostics.push({
        resource: ref.id,
        reason: 'pending',
        pendingPaths,
      });
    }
  }

  // Filter out cascading diagnostics: only keep pending diagnostics that have
  // at least one dependency that is NOT itself blocked or not-found.
  // This surfaces only root causes rather than the full dependency cascade.
  const notFoundIds = new Set(
    diagnostics.filter((d) => d.reason === 'not-found').map((d) => d.resource),
  );
  const blockedIds = new Set(pendingDiagnostics.map((d) => d.resource));

  for (const diag of pendingDiagnostics) {
    const isRootCause = diag.pendingPaths?.some((p) => {
      const dep = p.waitingOn.resource;
      // If waiting on something that isn't blocked or not-found, this IS a root cause
      return !blockedIds.has(dep) && !notFoundIds.has(dep);
    });
    if (isRootCause) {
      diagnostics.push(diag);
    }
  }

  // Pending references are not graph edges, so a circular wait made only of
  // pending values (A's template waits on B, B waits on A) is invisible to the
  // graph cycle check above. Every member of such a cycle waits only on other
  // blocked resources, so the filter drops them all; report the cycle itself.
  for (const cycle of findPendingCycles(pendingPathsByResource)) {
    diagnostics.push({ resource: cycle[0]!, reason: 'cycle', cycle });
  }

  // Emit `dependency` diagnostics for resources blocked by explicit
  // construct-level dependencies (node.addDependency). These are emitted in
  // addition to any pending/cycle/not-found diagnostic for the same resource
  // — the user explicitly asked to wait on these targets, so they're always
  // surfaced even when the targets are themselves blocked.
  if (state.dependencyBlocks) {
    for (const [resourceId, waitingOn] of state.dependencyBlocks) {
      if (waitingOn.length === 0) continue;
      diagnostics.push({
        resource: resourceId,
        reason: 'dependency',
        waitingOn: [...waitingOn],
      });
    }
  }

  return { ...state, diagnostics, pendingPathsByResource };
}

/**
 * Recursively find all Pending markers in a document and report their source.
 * For a {@link PendingTemplate} only the slots whose source value is still
 * unobserved are reported (a partially resolved template leaves the whole
 * template in place).
 */
function findPendingPaths(
  obj: unknown,
  basePath: string,
  resourceById: ReadonlyMap<string, Resource>,
  filterResolved = false,
): Array<{ path: string; waitingOn: { resource: string; path: string } }> {
  const results: Array<{ path: string; waitingOn: { resource: string; path: string } }> = [];

  if (obj === null || obj === undefined) return results;
  if (Pending.is(obj)) {
    if (filterResolved && getObservedValue(resourceById, obj.source.id, obj.path) !== undefined) {
      return results;
    }
    results.push({
      path: basePath,
      waitingOn: { resource: obj.source.id, path: obj.path },
    });
    return results;
  }
  if (PendingMerge.is(obj)) {
    // The node is blocked on its base reference; also surface any nested
    // pending markers held in the local overrides. While the base is missing
    // the overrides are left unresolved, so markers whose source is already
    // observed are not waits and must be filtered out.
    const baseValue = getObservedValue(resourceById, obj.source.id, obj.path);
    if (!filterResolved || baseValue === undefined || baseValue === null) {
      results.push({
        path: basePath,
        waitingOn: { resource: obj.source.id, path: obj.path },
      });
    }
    results.push(...findPendingPaths(obj.overrides, basePath, resourceById, true));
    return results;
  }
  if (PendingTemplate.is(obj)) {
    // A string interpolating one or more values; each still-unobserved slot is
    // a separate thing the resource is waiting for.
    for (const slot of obj.slots) {
      const source = resourceById.get(slot.source.id);
      const observed = source ? getObservedDocument(source) : undefined;
      if (observed && getNestedValue(observed, slot.path) != null) continue;
      results.push({ path: basePath, waitingOn: { resource: slot.source.id, path: slot.path } });
    }
    return results;
  }
  if (typeof obj !== 'object') return results;

  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const childPath = basePath ? `${basePath}[${i}]` : `[${i}]`;
      results.push(...findPendingPaths(obj[i], childPath, resourceById, filterResolved));
    }
    return results;
  }

  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const childPath = basePath ? `${basePath}.${key}` : key;
    results.push(...findPendingPaths(value, childPath, resourceById, filterResolved));
  }
  return results;
}

function getObservedValue(
  resourceById: ReadonlyMap<string, Resource>,
  id: string,
  path: string,
): unknown {
  const source = resourceById.get(id);
  const observed = source ? getObservedDocument(source) : undefined;
  return observed ? getNestedValue(observed, path) : undefined;
}

function getNestedValue(obj: Record<string, unknown>, path: string): unknown {
  let current: unknown = obj;
  for (const segment of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * Find circular waits among blocked resources: resources whose pending paths
 * point (directly or transitively) back at themselves. Each cycle is returned
 * once, as a path that ends with its first member repeated (matching the
 * graph cycle diagnostic).
 */
function findPendingCycles(
  pendingPathsByResource: ReadonlyMap<string, ReadonlyArray<{ waitingOn: { resource: string } }>>,
): string[][] {
  const cycles: string[][] = [];
  const seen = new Set<string>();
  const done = new Set<string>();
  const stack: string[] = [];

  const visit = (id: string): void => {
    const onStack = stack.indexOf(id);
    if (onStack !== -1) {
      const members = stack.slice(onStack);
      const key = [...members].sort().join('\0');
      if (!seen.has(key)) {
        seen.add(key);
        cycles.push([...members, id]);
      }
      return;
    }
    if (done.has(id)) return;
    stack.push(id);
    for (const path of pendingPathsByResource.get(id) ?? []) {
      if (pendingPathsByResource.has(path.waitingOn.resource)) visit(path.waitingOn.resource);
    }
    stack.pop();
    done.add(id);
  };

  for (const id of pendingPathsByResource.keys()) visit(id);
  return cycles;
}
