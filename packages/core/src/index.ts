// Core

// Contract
export type {
  BlockedResource,
  CompositionInput,
  CompositionModule,
  CompositionResult,
  DeletionResult,
  DesiredResource,
  Diagnostic,
  ExternalResourceRequest,
} from './contract.js';
export {
  Composition,
  type CompositionContext,
  Construct,
  compositionStorage,
  computeLabelRefKey,
  computeLogicalId,
  type ExternalResourceRef,
  getCompositionContext,
  getDesiredDocument,
  getExternalRef,
  getObservedDocument,
  getReadyChecks,
  getResourceInternals,
  getResourceRef,
  getXrDesiredStatus,
  HIDDEN_ID,
  hasUnresolvedLabels,
  hydrateObserved,
  isExternal,
  type KubernetesResource,
  type PipelineContextAccessor,
  pickSingle,
  Resource,
  type ResourceConfig,
  type ResourceProps,
  type XrProxy,
} from './core/index.js';
// Logging
export { getLogger, withLogger, type XplaneLogger } from './logging/index.js';
// Pipeline
export {
  type DiagnosticReport,
  diagnose,
  type EmittedResource,
  emit,
  hydrate,
  type PipelineInput,
  type PipelineState,
  type ResourceClassification,
  resolve,
  runPipeline,
  sequence,
} from './pipeline/index.js';
// Readiness
export {
  DEFAULT_CHECKS,
  evaluateReadiness,
  type ReadyCheck,
  type ReadyCheckFn,
} from './readiness/index.js';
// Entry point
export { runComposition } from './run.js';
// Tracking
export {
  createPrimitiveReadProxy,
  createReadProxy,
  createTokenRegistry,
  createWriteProxy,
  type DependencyEdge,
  DependencyGraph,
  EdgeCollector,
  getReadProxyMeta,
  isReadProxy,
  Pending,
  PendingMerge,
  PendingTemplate,
  ReadOnlyResourceError,
  type ReadProxyMeta,
  type ResourceRef,
  tokenRegistryStorage,
} from './tracking/index.js';
// Usage edge emission
export {
  buildUsageReason,
  buildUsageResources,
  type CompositionOptions,
  deriveObjectRef,
  isSyntheticUsageDoc,
  type ResolvedCompositionOptions,
  resolveCompositionOptions,
  SYNTHETIC_ANNOTATION_KEY,
  SYNTHETIC_USAGE_VALUE,
  USAGE_API_VERSION,
  type UsageEdgeOptions,
  usageResourceName,
} from './usage/index.js';
