import type {
  FunctionHandler,
  Logger,
  RunFunctionRequest,
  RunFunctionResponse,
  Resource as SdkResource,
} from '@crossplane-org/function-sdk-typescript';
import {
  fatal,
  fromObject,
  getContextKey,
  getDesiredComposedResources,
  getInput,
  getObservedComposedResources,
  getObservedCompositeResource,
  getRequiredResources,
  normal,
  Ready,
  requireResource,
  setContextKey,
  setDesiredComposedResources,
  to,
  toObject,
} from '@crossplane-org/function-sdk-typescript';

import type {
  BlockedResource,
  CompositionInput,
  CompositionModule,
  CompositionResult,
  DesiredResource,
} from '@xplane/core';

import type { CompositionLoader } from './loader/types.js';
import { isSyntheticUsageDoc } from './usage-status.js';

/** Context key for tracking iteration count across invocations. */
const ITERATION_KEY = 'xplane.function.iteration';

/** Maximum number of iterations before signalling fatal. */
const MAX_ITERATIONS = 5;

interface ResourceStatus {
  syntheticUsage?: boolean;
  apiVersion: string;
  kind: string;
  nodePath: string;
  name?: string;
  namespace?: string;
}

interface XplaneStatus {
  emittedResources: Array<ResourceStatus & { ready: boolean }>;
  blockedResources: Array<ResourceStatus & { waitingFor?: string[] }>;
  deletingResources?: ResourceStatus[];
  deletedResources?: ResourceStatus[];
}

/**
 * Crossplane FunctionHandler — thin I/O adapter between the SDK wire format
 * and the composition module's `run()` function.
 *
 * This handler has zero knowledge of framework internals (no WeakMaps,
 * no internal accessors, no AsyncLocalStorage). It only:
 * 1. Extracts CompositionInput from the Crossplane request
 * 2. Calls module.run(input)
 * 3. Maps CompositionResult to the Crossplane response
 */
export class CompositionHandler implements FunctionHandler {
  private readonly _loader: CompositionLoader;

  constructor(loader: CompositionLoader) {
    this._loader = loader;
  }

  async RunFunction(req: RunFunctionRequest, logger?: Logger): Promise<RunFunctionResponse> {
    try {
      return await this._run(req, logger);
    } catch (err) {
      // Last-resort safety net: the upstream FunctionRunner logs only `error.message`
      // (no stack), so any error escaping this handler loses its trace. Log the full
      // error here (Pino's default `err` serializer expands it to {type, message, stack})
      // and convert it into a fatal response so Crossplane still gets a valid reply.
      logger?.error({ err }, 'Composition handler failed');
      const rsp = to(req);
      fatal(rsp, `Internal error: ${err instanceof Error ? err.message : String(err)}`);
      return rsp;
    }
  }

  private async _run(req: RunFunctionRequest, logger?: Logger): Promise<RunFunctionResponse> {
    const rsp = to(req);

    // Track iteration count via context key
    const [iterationCtxValue] = getContextKey(req, ITERATION_KEY);
    const iteration = typeof iterationCtxValue === 'number' ? iterationCtxValue + 1 : 1;
    setContextKey(rsp, ITERATION_KEY, iteration);

    // Load the composition module
    const rawInput = getInput(req) ?? {};
    let module: CompositionModule;
    try {
      module = await this._loader.load(rawInput as Record<string, unknown>, logger);
    } catch (err) {
      logger?.error({ err }, 'Failed to load composition');
      fatal(rsp, `Failed to load composition: ${err instanceof Error ? err.message : String(err)}`);
      return rsp;
    }

    // Extract CompositionInput from the Crossplane request
    const input = extractInput(req);

    const log = logger?.child(xrIdentity(input.xr));
    log?.info({ iteration, loader: this._loader.name }, 'Running composition');

    // Run the composition — pure data in, pure data out
    let result: CompositionResult;
    try {
      result = module.run(input);
    } catch (err) {
      log?.error({ err }, 'Composition run threw');
      fatal(rsp, `Composition failed: ${err instanceof Error ? err.message : String(err)}`);
      return rsp;
    }

    if (readMetadata(input.xr)?.deletionTimestamp && !result.deletion) {
      fatal(
        rsp,
        'Composition returned no deletion plan for a deleting XR. Rebuild the composition bundle with a deletion-aware version of @xplane/core.',
      );
      return rsp;
    }
    const blockedResources = result.deletion ? [] : (result.blockedResources ?? []);

    log?.info(
      {
        emitted: result.resources.map((r) => r.nodePath),
        blocked: blockedResources.map((b) => b.nodePath),
      },
      'Pipeline completed',
    );

    // Emit requireResource requests for external resources
    for (const ext of result.externalResources) {
      if (ext.selector === 'labels') {
        log?.debug(
          { refKey: ext.refKey, matchLabels: ext.matchLabels, namespace: ext.namespace },
          'Requiring external resource by labels',
        );
        requireResource(rsp, ext.refKey, {
          apiVersion: ext.apiVersion,
          kind: ext.kind,
          matchLabels: { labels: ext.matchLabels },
          ...(ext.namespace ? { namespace: ext.namespace } : {}),
        });
      } else {
        log?.debug(
          { refKey: ext.refKey, matchName: ext.name, namespace: ext.namespace },
          'Requiring external resource by name',
        );
        requireResource(rsp, ext.refKey, {
          apiVersion: ext.apiVersion,
          kind: ext.kind,
          matchName: ext.name,
          ...(ext.namespace ? { namespace: ext.namespace } : {}),
        });
      }
    }

    // Build desired composed resources
    const desired: Record<string, SdkResource> = { ...(getDesiredComposedResources(req) ?? {}) };
    if (result.deletion) {
      for (const name of result.deletion.removeResources) delete desired[name];
      for (const [name, resource] of Object.entries(desired)) {
        const doc = toObject(resource);
        if (doc && isSyntheticUsageDoc(doc)) delete desired[name];
      }
    }
    for (const resource of result.resources) {
      const sdkRes = fromObject(resource.document);
      // Preserved resources are blocked but emitted as their observed state by the pipeline —
      // mark them READY_FALSE so the XR cannot be prematurely considered ready.
      if (resource.preserved) {
        sdkRes.ready = Ready.READY_FALSE;
      } else {
        sdkRes.ready = resource.ready ? Ready.READY_TRUE : Ready.READY_UNSPECIFIED;
      }
      desired[resource.nodePath] = sdkRes;
    }

    // Safety-net: for any blocked resources not already in desired (i.e. newly introduced
    // resources with no observed state yet), there is nothing to preserve — this loop is
    // effectively a no-op after the pipeline's own preservation logic above, but is kept
    // as a defensive fallback in case of unexpected gaps.
    const observedSdk = getObservedComposedResources(req) ?? {};
    for (const blocked of blockedResources) {
      const blockedKey = blocked.nodePath;
      if (desired[blockedKey]) continue; // already handled by the pipeline
      const observedRes = observedSdk[blockedKey];
      if (observedRes) {
        const doc = toObject(observedRes);
        if (doc) {
          const sdkRes = fromObject(doc as Record<string, unknown>);
          sdkRes.ready = Ready.READY_FALSE;
          desired[blockedKey] = sdkRes;
        }
      }
    }
    if (result.deletion) {
      // The SDK setter deep-merges resources, which would resurrect omitted keys.
      const composite = rsp.desired?.composite;
      rsp.desired = {
        composite: composite && { ...composite, resource: { ...composite.resource } },
        resources: desired,
      };
      const {
        conditions: _conditions,
        crossplane: _crossplane,
        ...application
      } = readRecord(input.xr.status) ?? {};
      const status = mergeStatus(application, readRecord(composite?.resource?.status) ?? {});
      if (result.emitXplaneStatus) {
        status.xplane = buildXplaneStatus(result, [], observedSdk, input.xr);
      }
      if (Object.keys(status).length) applyXrStatus(rsp, status);
      return rsp;
    }
    setDesiredComposedResources(rsp, desired);

    // Build the built-in `status.xplane` payload (opt-in). Writing this field
    // requires the XRD's openAPIV3Schema to declare `status.xplane`, so it's
    // off by default and enabled via `this.emitXplaneStatus = true` in the
    // composition constructor.
    const xrStatusWithXplane: Record<string, unknown> = result.emitXplaneStatus
      ? { ...result.xrStatus, xplane: buildXplaneStatus(result, blockedResources, observedSdk) }
      : { ...result.xrStatus };

    // When resources are blocked/pending, force the XR not-ready. Setting the
    // desired composite's `ready` field to READY_FALSE overrides Crossplane's
    // standard readiness detection, which only considers resources present in
    // the desired state and therefore ignores blocked resources (intentionally
    // withheld until their dependencies resolve). Writing a Ready=False
    // *condition* into the XR status does NOT work — Crossplane manages the
    // Ready condition itself and overwrites any function-provided value.
    const waitingCount = result.diagnostics.length + blockedResources.length;
    if (waitingCount > 0) {
      log?.debug({ waitingCount }, 'Forcing XR Ready=False (resources blocked)');
      setCompositeReady(rsp, Ready.READY_FALSE);
    }
    if (Object.keys(xrStatusWithXplane).length > 0) {
      log?.debug({ xrStatus: xrStatusWithXplane }, 'XR status patches');
      applyXrStatus(rsp, xrStatusWithXplane);
    }

    // Report diagnostics as XR conditions
    if (result.diagnostics.length > 0 || blockedResources.length > 0) {
      const diagMessages = result.diagnostics.map((d) => {
        if (d.reason === 'cycle') {
          return `Resource '${d.resource}' has a circular dependency: ${d.cycle?.join(' → ')}`;
        }
        if (d.reason === 'not-found') {
          return d.detail ?? `External resource '${d.resource}' was not found`;
        }
        if (d.reason === 'dependency' && d.waitingOn && d.waitingOn.length > 0) {
          return `Resource '${d.resource}' is waiting for ${d.waitingOn.map((id) => `'${id}'`).join(', ')} to be Ready`;
        }
        const deps = d.pendingPaths
          ?.map((p) => `'${p.waitingOn.resource}' to provide ${p.waitingOn.path}`)
          .join(', ');
        return `Resource '${d.resource}' is waiting for ${deps}`;
      });
      // Fall back to a summary of blocked resources when diagnose surfaced no
      // root causes (e.g. every blocker is downstream of another blocker).
      const messages =
        diagMessages.length > 0
          ? diagMessages
          : blockedResources.map((b) =>
              b.waitingFor && b.waitingFor.length > 0
                ? `Resource '${b.nodePath}' is waiting for ${b.waitingFor.join(', ')}`
                : `Resource '${b.nodePath}' is blocked`,
            );

      const message = messages.join('; ');
      log?.info(
        { diagnostics: result.diagnostics.length, blocked: blockedResources.length, iteration },
        'Resources blocked',
      );

      if (iteration >= MAX_ITERATIONS) {
        fatal(rsp, `Max iterations (${MAX_ITERATIONS}) reached: ${message}`);
      } else {
        normal(rsp, `Waiting for external resources (iteration ${iteration}): ${message}`);
      }
    } else {
      normal(rsp, 'Composition rendered successfully');
    }

    return rsp;
  }
}

/**
 * Extract CompositionInput from a RunFunctionRequest.
 */
function extractInput(req: RunFunctionRequest): CompositionInput {
  // Observed XR
  const observedXR = getObservedCompositeResource(req);
  const xr: Record<string, unknown> = observedXR
    ? ((toObject(observedXR) as Record<string, unknown>) ?? { spec: {}, status: {} })
    : { spec: {}, status: {} };

  // Pipeline context
  const pipelineContext: Record<string, unknown> = {};
  if (req.context) {
    for (const [key, value] of Object.entries(req.context)) {
      pipelineContext[key] = value;
    }
  }

  // Observed required (existing) resources — keep all items for label selectors
  const observedRequired: Record<string, Record<string, unknown>[]> = {};
  for (const [refKey, resolved] of Object.entries(getRequiredResources(req))) {
    // An empty list is a completed lookup, not an outstanding requirement.
    observedRequired[refKey] = resolved.items.map(toObject).filter((doc) => doc !== undefined);
  }

  // Observed composed resources (keyed by full construct path)
  const observedComposed: Record<string, Record<string, unknown>> = {};
  const observedSdk = getObservedComposedResources(req);
  if (observedSdk) {
    for (const [name, res] of Object.entries(observedSdk)) {
      const obj = toObject(res);
      if (obj) observedComposed[`Composition/${name}`] = obj as Record<string, unknown>;
    }
  }

  return { xr, pipelineContext, observedComposed, observedRequired };
}

function mergeStatus(
  observed: CompositionInput['xr'],
  incoming: CompositionInput['xr'],
): CompositionInput['xr'] {
  const status = { ...observed, ...incoming };
  for (const [key, value] of Object.entries(incoming)) {
    const prior = readRecord(observed[key]);
    const next = readRecord(value);
    if (prior && next) status[key] = mergeStatus(prior, next);
  }
  return status;
}

function xrIdentity(xr: Record<string, unknown>): Record<string, string> {
  const meta = (xr.metadata ?? {}) as Record<string, string>;
  return {
    xr: `${xr.apiVersion ?? '?'}/${xr.kind ?? '?'}`,
    xrName: meta.name ?? '?',
    ...(meta.namespace ? { xrNamespace: meta.namespace } : {}),
  };
}

/**
 * Directly set status fields on the desired composite.
 */
function applyXrStatus(rsp: RunFunctionResponse, status: Record<string, unknown>): void {
  if (!rsp.desired) {
    rsp.desired = { composite: undefined, resources: {} };
  }
  if (!rsp.desired.composite) {
    rsp.desired.composite = fromObject({ apiVersion: '', kind: '' });
  }
  if (!rsp.desired.composite.resource) {
    rsp.desired.composite.resource = {};
  }
  rsp.desired.composite.resource.status = status;
}

/**
 * Set the desired composite's readiness signal. `Ready.READY_FALSE` forces the
 * XR not-ready regardless of composed-resource readiness (see
 * FunctionComposer.Compose in Crossplane), which is how blocked resources keep
 * the XR unready even though they are withheld from the desired state.
 */
function setCompositeReady(rsp: RunFunctionResponse, ready: Ready): void {
  if (!rsp.desired) {
    rsp.desired = { composite: undefined, resources: {} };
  }
  if (!rsp.desired.composite) {
    rsp.desired.composite = fromObject({ apiVersion: '', kind: '' });
  }
  rsp.desired.composite.ready = ready;
}

/**
 * Build the built-in `status.xplane` payload: a compact, structured view of
 * what the pipeline emitted and what is still blocked, surfaced directly on
 * the XR for observability.
 */
function buildXplaneStatus(
  result: CompositionResult,
  blockedResources: BlockedResource[],
  observedSdk: Record<string, SdkResource>,
  xr: CompositionInput['xr'] = {},
): XplaneStatus {
  const emittedResources: XplaneStatus['emittedResources'] = [];
  const resources: DesiredResource[] = result.deletion
    ? Object.entries(observedSdk).flatMap(([nodePath, resource]) => {
        const document = toObject(resource);
        return document ? [{ nodePath, document, ready: false }] : [];
      })
    : result.resources;
  for (const r of resources) {
    if (r.preserved) continue;
    const syntheticUsage = isSyntheticUsageDoc(r.document);
    if (!result.usageStatusVisible && syntheticUsage) continue;
    const doc = r.document;
    const apiVersion = typeof doc.apiVersion === 'string' ? doc.apiVersion : '';
    const kind = typeof doc.kind === 'string' ? doc.kind : '';
    const desiredMeta = readMetadata(doc);
    const observedMeta = readObservedMetadata(observedSdk[r.nodePath]);
    const k8sName = r.name ?? pickString(desiredMeta?.name) ?? pickString(observedMeta?.name);
    const namespace =
      r.namespace ?? pickString(desiredMeta?.namespace) ?? pickString(observedMeta?.namespace);
    emittedResources.push({
      apiVersion,
      kind,
      nodePath: r.nodePath,
      ...(result.deletion && syntheticUsage ? { syntheticUsage: true } : {}),
      ...(k8sName ? { name: k8sName } : {}),
      ...(namespace ? { namespace } : {}),
      ready: r.ready === true,
    });
  }

  const blocked = blockedResources.map((b) => ({
    apiVersion: b.apiVersion,
    kind: b.kind,
    nodePath: b.nodePath,
    ...(b.name ? { name: b.name } : {}),
    ...(b.namespace ? { namespace: b.namespace } : {}),
    ...(b.waitingFor && b.waitingFor.length > 0 ? { waitingFor: b.waitingFor } : {}),
  }));

  if (!result.deletion) return { emittedResources, blockedResources: blocked };

  const previous = readRecord(readRecord(xr.status)?.xplane);
  const previousDeleting = readStatusResources(previous?.deletingResources);
  const previousDeleted = readStatusResources(previous?.deletedResources);
  // Only the teardown payload proves these emitted entries were actually observed.
  const previousObserved =
    previous?.deletingResources !== undefined || previous?.deletedResources !== undefined
      ? readStatusResources(previous?.emittedResources)
      : [];
  const deletingPaths = new Set([
    ...result.deletion.removeResources,
    ...previousDeleting.map((r) => r.nodePath),
  ]);
  const deletingResources = emittedResources
    .filter(
      (r) =>
        deletingPaths.has(r.nodePath) ||
        Boolean(readObservedMetadata(observedSdk[r.nodePath])?.deletionTimestamp),
    )
    .map(({ ready: _ready, ...r }) => r);
  const observedPaths = new Set(resources.map((r) => r.nodePath));
  const deleted = new Map<string, ResourceStatus>();
  for (const r of [...previousDeleted, ...previousObserved, ...previousDeleting]) {
    if (observedPaths.has(r.nodePath)) continue;
    if (!result.usageStatusVisible && r.syntheticUsage) continue;
    deleted.set(r.nodePath, r);
  }
  return {
    emittedResources,
    blockedResources: blocked,
    deletingResources,
    deletedResources: [...deleted.values()].sort((a, b) => a.nodePath.localeCompare(b.nodePath)),
  };
}

function readStatusResources(value: unknown): ResourceStatus[] {
  if (value === undefined) return [];
  if (!Array.isArray(value))
    throw new Error('Invalid status.xplane deletion history: expected an array');
  return value.map((entry) => {
    const r = readRecord(entry);
    const nodePath = pickString(r?.nodePath);
    if (!r || typeof r.apiVersion !== 'string' || typeof r.kind !== 'string' || !nodePath) {
      throw new Error('Invalid status.xplane deletion history resource');
    }
    const name = pickString(r.name);
    const namespace = pickString(r.namespace);
    return {
      apiVersion: r.apiVersion,
      kind: r.kind,
      nodePath,
      ...(r.syntheticUsage === true ? { syntheticUsage: true } : {}),
      ...(name ? { name } : {}),
      ...(namespace ? { namespace } : {}),
    };
  });
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readMetadata(doc: Record<string, unknown>): Record<string, unknown> | undefined {
  return doc.metadata && typeof doc.metadata === 'object'
    ? (doc.metadata as Record<string, unknown>)
    : undefined;
}

function readObservedMetadata(res: SdkResource | undefined): Record<string, unknown> | undefined {
  if (!res) return undefined;
  const obj = toObject(res) as Record<string, unknown> | undefined;
  return obj ? readMetadata(obj) : undefined;
}

function pickString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
