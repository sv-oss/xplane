import type { Composition } from '../core/composition.js';
import type { Resource } from '../core/resource.js';
import type { ReadyCheck } from '../readiness/index.js';
import type { DependencyGraph } from '../tracking/index.js';

// ─── Pipeline State ───────────────────────────────────────────────────────────

export interface PipelineState {
  /** The fully-constructed Composition instance. */
  composition: Composition;
  /** All resources in the composition tree (including external). */
  resources: Resource[];
  /** The dependency graph. */
  graph: DependencyGraph;
  /** Observed composed resources from Crossplane (keyed by resource name). */
  observedComposed: ReadonlyMap<string, Record<string, unknown>>;
  /** Observed existing/required resources from Crossplane (keyed by refKey). */
  observedRequired: ReadonlyMap<string, Record<string, unknown>[]>;
  /** Classification of resources after sequencing. */
  classification: Map<string, ResourceClassification>;
  /**
   * Root-cause diagnostics produced by the diagnose phase. Cascading pending
   * diagnostics (those that only wait on already-blocked or not-found
   * resources) are filtered out.
   */
  diagnostics: DiagnosticReport[];
  /**
   * Every blocked resource's still-pending paths, unfiltered, keyed by resource
   * id. Used to describe what each blocked resource waits for in
   * `status.xplane.blockedResources`. Populated by `diagnose`.
   */
  pendingPathsByResource?: Map<string, NonNullable<DiagnosticReport['pendingPaths']>>;
  /** Emitted desired resources (final output). */
  emitted: EmittedResource[];
  /** Desired XR status patches (from this.xr.status assignments). */
  xrStatusPatches: Record<string, unknown>;
  /**
   * Resources blocked because at least one explicit graph dependency is not
   * yet Ready. Maps the blocked resource's id → list of dependency target ids
   * still awaiting readiness. Populated by `sequence`.
   */
  dependencyBlocks?: Map<string, string[]>;
}

export type ResourceClassification = 'emit' | 'blocked' | 'external';

export interface DiagnosticReport {
  resource: string;
  reason: 'pending' | 'cycle' | 'not-found' | 'dependency';
  pendingPaths?: Array<{
    path: string;
    waitingOn: { resource: string; path: string };
  }>;
  cycle?: string[];
  detail?: string;
  /** For `reason: 'dependency'` — list of dependency target ids the resource is waiting on. */
  waitingOn?: string[];
}

export interface EmittedResource {
  /** The construct path (used as resource name in Crossplane). */
  name: string;
  /** The desired Kubernetes resource document. */
  document: Record<string, unknown>;
  /** Whether autoReady was enabled for this resource. */
  autoReady: boolean;
  /** Custom readiness checks registered by the composition author. */
  readyChecks: ReadyCheck[];
  /**
   * True when this resource is blocked (pending dependencies) but has previously-observed
   * state that is being emitted as-is to prevent Crossplane from deleting it.
   * The handler must mark it as READY_FALSE.
   */
  preserved?: boolean;
}
