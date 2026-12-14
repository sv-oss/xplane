/**
 * Options that configure Usage / ClusterUsage emission for a Composition.
 *
 * When either `emitImplicitEdges` or `emitExplicitEdges` is true, the
 * framework synthesizes one Crossplane `Usage` (namespaced dependent) or
 * `ClusterUsage` (cluster-scoped dependent) per collapsed `(by, of)`
 * dependency pair tracked by the dependency graph. The two flags gate the
 * two kinds of edges independently:
 *
 * - **Implicit edges** are inferred from field-level reads (e.g.
 *   `a.spec.x = b.status.y`). Off by default.
 * - **Explicit edges** are authored via `node.addDependency(...)`. On by
 *   default.
 *
 * A pair contributed to by both kinds is emitted when at least one of the
 * enabled flags matches.
 *
 * Synthesized docs carry a `metadata.annotations` marker keyed by
 * {@link SYNTHETIC_ANNOTATION_KEY} so downstream layers can identify them
 * without contract-shape changes.
 */
export interface UsageEdgeOptions {
  /**
   * When `true`, synthesize Usage docs for edges inferred from field-level
   * reads across resources. Defaults to `false`.
   */
  emitImplicitEdges?: boolean;
  /**
   * When `true`, synthesize Usage docs for edges declared via
   * `node.addDependency(...)`. Defaults to `true`.
   */
  emitExplicitEdges?: boolean;
  /**
   * When `true`, set `spec.replayDeletion: true` on every synthesized doc.
   * Defaults to `false` (Crossplane's own default).
   */
  replayDeletion?: boolean;
  /**
   * When `true`, also synthesize Usage entries where the dependency (`of`)
   * is an external (observed-only) resource that xplane does not emit itself.
   * Defaults to `false`.
   */
  includeExternal?: boolean;
  /**
   * When `true`, synthesized Usage/ClusterUsage docs are included in
   * `status.xplane.emittedResources`. When `false` (default), they are still
   * emitted as desired composed resources but are filtered out of the XR
   * status list to keep it focused on author-emitted resources.
   */
  includeInXplaneStatus?: boolean;
}

/** Options accepted by the `Composition` constructor. */
export interface CompositionOptions {
  /** Fine-grained Usage emission options. */
  usageOptions?: UsageEdgeOptions;
  /**
   * Mirror of the `Composition.emitXplaneStatus` field; setting it via
   * options is equivalent to assigning the field in the constructor body.
   */
  emitXplaneStatus?: boolean;
}

/** Fully-resolved options with defaults applied. */
export interface ResolvedCompositionOptions {
  readonly emitXplaneStatus: boolean;
  readonly usageOptions: Required<UsageEdgeOptions>;
}

/** Apply defaults to user-supplied composition options. */
export function resolveCompositionOptions(
  input: CompositionOptions | undefined,
): ResolvedCompositionOptions {
  const usage = input?.usageOptions ?? {};
  return {
    emitXplaneStatus: input?.emitXplaneStatus === true,
    usageOptions: {
      emitImplicitEdges: usage.emitImplicitEdges === true,
      emitExplicitEdges: usage.emitExplicitEdges !== false,
      replayDeletion: usage.replayDeletion === true,
      includeExternal: usage.includeExternal === true,
      includeInXplaneStatus: usage.includeInXplaneStatus === true,
    },
  };
}

/** Annotation key stamped on every framework-synthesized resource document. */
export const SYNTHETIC_ANNOTATION_KEY = 'xplane.crossplane.io/synthetic';

/** Annotation value used for synthesized Usage / ClusterUsage docs. */
export const SYNTHETIC_USAGE_VALUE = 'usage';

/** Crossplane v2 API group/version used for emitted Usage / ClusterUsage docs. */
export const USAGE_API_VERSION = 'protection.crossplane.io/v1beta1';

/** Identify framework-synthesized protection resources by their annotation. */
export function isSyntheticUsageDoc(doc: Record<string, unknown>): boolean {
  const metadata = doc.metadata;
  if (!metadata || typeof metadata !== 'object') return false;
  const annotations = (metadata as Record<string, unknown>).annotations;
  if (!annotations || typeof annotations !== 'object') return false;
  return (
    (annotations as Record<string, unknown>)[SYNTHETIC_ANNOTATION_KEY] === SYNTHETIC_USAGE_VALUE &&
    doc.apiVersion === USAGE_API_VERSION &&
    (doc.kind === 'Usage' || doc.kind === 'ClusterUsage')
  );
}
