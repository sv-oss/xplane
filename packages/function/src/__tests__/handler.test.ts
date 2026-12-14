import {
  fromObject,
  type Logger,
  type RunFunctionRequest,
  type RunFunctionResponse,
} from '@crossplane-org/function-sdk-typescript';
import {
  Composition,
  type CompositionModule,
  type CompositionResult,
  Resource,
  runComposition,
} from '@xplane/core';
import { describe, expect, it, vi } from 'vitest';
import { CompositionHandler } from '../handler.js';
import type { CompositionLoader } from '../loader/types.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeRequest(overrides: Partial<RunFunctionRequest> = {}): RunFunctionRequest {
  return {
    meta: { tag: 'test', capabilities: [] },
    observed: {
      composite: fromObject({
        apiVersion: 'test.io/v1',
        kind: 'TestXR',
        metadata: { name: 'test-xr' },
        spec: { region: 'us-east-1' },
        status: {},
      }),
      resources: {},
    },
    desired: { composite: undefined, resources: {} },
    input: undefined,
    context: {},
    extraResources: {},
    credentials: {},
    requiredResources: {},
    requiredSchemas: {},
    ...overrides,
  };
}

function makeLoader(mod: CompositionModule): CompositionLoader {
  return {
    name: 'test',
    async load() {
      return mod;
    },
  };
}

function getResultMessage(rsp: RunFunctionResponse): string | undefined {
  return rsp.results?.[0]?.message;
}

function getResultSeverity(rsp: RunFunctionResponse): number | undefined {
  return rsp.results?.[0]?.severity;
}

function mockLogger(): Logger {
  const childLogger = {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn().mockReturnThis(),
  };
  return {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn().mockReturnValue(childLogger),
  } as unknown as Logger;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('CompositionHandler', () => {
  const emptyResult: CompositionResult = {
    resources: [],
    blockedResources: [],
    externalResources: [],
    xrStatus: {},
    diagnostics: [],
    emitXplaneStatus: false,
    usageStatusVisible: true,
  };

  it.each([
    false,
    true,
  ])('runs reverse-order teardown through successive SDK observations (emitXplaneStatus=%s)', async (emitXplaneStatus) => {
    class Ordered extends Composition {
      constructor() {
        super();
        this.emitXplaneStatus = emitXplaneStatus;
        const database = new Resource(this, 'database', { apiVersion: 'v1', kind: 'ConfigMap' });
        const app = new Resource(this, 'app', { apiVersion: 'v1', kind: 'ConfigMap' });
        app.node.addDependency(database);
        new Resource(this, 'never-created', { apiVersion: 'v1', kind: 'ConfigMap' });
      }
    }
    const handler = new CompositionHandler(
      makeLoader({ run: (input) => runComposition(Ordered, input) }),
    );
    const document = (name: string, deleting = false) =>
      fromObject({
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: {
          name: `actual-${name}`,
          namespace: 'team-a',
          ...(deleting ? { deletionTimestamp: '2026-12-11T00:01:00Z' } : {}),
        },
        data: { value: 'retain' },
      });
    let xr = fromObject({
      apiVersion: 'test.io/v1',
      kind: 'TestXR',
      metadata: { name: 'test-xr', deletionTimestamp: '2026-12-11T00:00:00Z' },
      spec: {},
    });
    const identity = (nodePath: string) => ({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      nodePath,
      name: `actual-${nodePath}`,
      namespace: 'team-a',
    });
    const incoming = {
      database: document('database'),
      app: document('app'),
      'never-created': document('never-created'),
      unrelated: document('unrelated'),
    };
    for (const terminating of [false, true]) {
      const req = makeRequest({
        observed: {
          composite: xr,
          resources: { database: document('database'), app: document('app', terminating) },
        },
        desired: { composite: undefined, resources: incoming },
      });
      const rsp = await handler.RunFunction(req, mockLogger());
      expect(Object.keys(rsp.desired?.resources ?? {}).sort()).toEqual(['database', 'unrelated']);
      expect(getResultSeverity(rsp)).not.toBe(1);
      expect(req.desired?.resources.app).toBeDefined();
      expect(rsp.desired?.composite?.resource?.status).toEqual(
        emitXplaneStatus
          ? {
              xplane: {
                emittedResources: [
                  {
                    apiVersion: 'v1',
                    kind: 'ConfigMap',
                    nodePath: 'database',
                    name: 'actual-database',
                    namespace: 'team-a',
                    ready: false,
                  },
                  {
                    apiVersion: 'v1',
                    kind: 'ConfigMap',
                    nodePath: 'app',
                    name: 'actual-app',
                    namespace: 'team-a',
                    ready: false,
                  },
                ],
                blockedResources: [],
                deletingResources: [identity('app')],
                deletedResources: [],
              },
            }
          : undefined,
      );
      if (emitXplaneStatus) {
        xr = fromObject({ ...xr.resource, status: rsp.desired?.composite?.resource?.status });
      }
    }
    const databaseLast = await handler.RunFunction(
      makeRequest({
        observed: { composite: xr, resources: { database: document('database') } },
        desired: { composite: undefined, resources: incoming },
      }),
    );
    expect(Object.keys(databaseLast.desired?.resources ?? {})).toEqual(['unrelated']);
    expect(databaseLast.desired?.composite?.resource?.status).toEqual(
      emitXplaneStatus
        ? {
            xplane: {
              emittedResources: [
                {
                  apiVersion: 'v1',
                  kind: 'ConfigMap',
                  nodePath: 'database',
                  name: 'actual-database',
                  namespace: 'team-a',
                  ready: false,
                },
              ],
              blockedResources: [],
              deletingResources: [identity('database')],
              deletedResources: [identity('app')],
            },
          }
        : undefined,
    );
    if (emitXplaneStatus) {
      xr = fromObject({
        ...xr.resource,
        status: databaseLast.desired?.composite?.resource?.status,
      });
    }

    const complete = await handler.RunFunction(
      makeRequest({
        observed: { composite: xr, resources: {} },
      }),
    );
    expect(complete.desired?.resources).toEqual({});
    expect(getResultSeverity(complete)).not.toBe(1);
    expect(complete.desired?.composite?.resource?.status).toEqual(
      emitXplaneStatus
        ? {
            xplane: {
              emittedResources: [],
              blockedResources: [],
              deletingResources: [],
              deletedResources: [identity('app'), identity('database')],
            },
          }
        : undefined,
    );
  });

  it('rejects a legacy live bundle before it can recreate a resource', async () => {
    const handler = new CompositionHandler(
      makeLoader({
        run: () => ({
          ...emptyResult,
          resources: [{ nodePath: 'app', document: { kind: 'ConfigMap' }, ready: true }],
        }),
      }),
    );
    const rsp = await handler.RunFunction(
      makeRequest({
        observed: {
          composite: fromObject({ metadata: { deletionTimestamp: 'now' } }),
          resources: {},
        },
      }),
    );
    expect(getResultSeverity(rsp)).toBe(1);
    expect(getResultMessage(rsp)).toMatch(/Rebuild.*@xplane\/core/);
    expect(rsp.desired?.resources).toEqual({});
  });

  it('requests inputs before scheduling and distinguishes a confirmed miss from a pending lookup', async () => {
    class Conditional extends Composition {
      constructor() {
        super();
        const secret = Resource.fromExistingByName(this, 'v1', 'Secret', 'config');
        const db = new Resource(this, 'db', { apiVersion: 'v1', kind: 'ConfigMap' });
        const app = new Resource(this, 'app', { apiVersion: 'v1', kind: 'ConfigMap' });
        if (secret.getObserved('data.protect')) app.node.addDependency(db);
      }
    }
    const handler = new CompositionHandler(
      makeLoader({ run: (input) => runComposition(Conditional, input) }),
    );
    const observed = {
      composite: fromObject({ metadata: { deletionTimestamp: 'now' } }),
      resources: { app: fromObject({ kind: 'ConfigMap' }), db: fromObject({ kind: 'ConfigMap' }) },
    };
    const key = 'v1/Secret/config';
    const first = await handler.RunFunction(makeRequest({ observed }));
    expect(first.requirements?.resources[key]).toBeDefined();
    expect(Object.keys(first.desired?.resources ?? {}).sort()).toEqual(['app', 'db']);
    const found = await handler.RunFunction(
      makeRequest({
        observed,
        requiredResources: { [key]: { items: [fromObject({ data: { protect: 'yes' } })] } },
      }),
    );
    expect(Object.keys(found.desired?.resources ?? {})).toEqual(['db']);
    const missing = await handler.RunFunction(
      makeRequest({ observed, requiredResources: { [key]: { items: [] } } }),
    );
    expect(missing.desired?.resources).toEqual({});
    expect(missing.results).toEqual([]);
  });

  it.each([
    true,
    false,
  ])('retains application and pipeline status without constructor patches (reporting=%s)', async (emitXplaneStatus) => {
    const handler = new CompositionHandler(
      makeLoader({
        run: () => ({
          ...emptyResult,
          emitXplaneStatus,
          deletion: { removeResources: [] },
          xrStatus: { unwanted: true },
        }),
      }),
    );
    const composite = fromObject({
      status: { app: { state: 'updated', list: [2] }, pipeline: true },
    });
    const rsp = await handler.RunFunction(
      makeRequest({
        observed: {
          composite: fromObject({
            status: {
              conditions: [],
              crossplane: {},
              endpoint: 'original',
              app: { state: 'old', list: [1, 2], keep: true },
            },
          }),
          resources: {},
        },
        desired: { composite, resources: {} },
      }),
    );
    expect(rsp.desired?.composite?.resource?.status).toEqual({
      endpoint: 'original',
      app: { state: 'updated', list: [2], keep: true },
      pipeline: true,
      ...(emitXplaneStatus
        ? {
            xplane: {
              emittedResources: [],
              blockedResources: [],
              deletingResources: [],
              deletedResources: [],
            },
          }
        : {}),
    });
    expect(composite.resource?.status).toEqual({
      app: { state: 'updated', list: [2] },
      pipeline: true,
    });
  });

  it('drains incoming synthetic Usages but keeps authored Usages and their history under __usage', async () => {
    const handler = new CompositionHandler(
      makeLoader({
        run: () => ({
          ...emptyResult,
          emitXplaneStatus: true,
          usageStatusVisible: false,
          deletion: { removeResources: [] },
        }),
      }),
    );
    const identity = { apiVersion: 'protection.crossplane.io/v1beta1', kind: 'Usage' };
    const authored = fromObject(identity);
    const synthetic = fromObject({
      ...identity,
      metadata: { annotations: { 'xplane.crossplane.io/synthetic': 'usage' } },
    });
    const first = await handler.RunFunction(
      makeRequest({
        observed: { composite: undefined, resources: { '__usage/authored': authored } },
        desired: { composite: undefined, resources: { generated: synthetic, authored } },
      }),
    );
    expect(first.desired?.resources).toEqual({ authored });
    const next = await handler.RunFunction(
      makeRequest({ observed: { composite: first.desired?.composite, resources: {} } }),
    );
    expect(next.desired?.composite?.resource?.status).toMatchObject({
      xplane: { deletedResources: [{ ...identity, nodePath: '__usage/authored' }] },
    });
  });

  it('does not resurrect deletion candidates through blocked-resource preservation or iteration errors', async () => {
    const handler = new CompositionHandler(
      makeLoader({
        run: () => ({
          ...emptyResult,
          deletion: { removeResources: ['app'] },
          blockedResources: [{ nodePath: 'app', apiVersion: 'v1', kind: 'ConfigMap' }],
          diagnostics: [{ resource: 'app', reason: 'dependency', waitingOn: ['database'] }],
          xrStatus: { message: 'creation status must not be written' },
          emitXplaneStatus: true,
        }),
      }),
    );
    const rsp = await handler.RunFunction(
      makeRequest({
        context: { 'xplane.function.iteration': 20 },
        observed: {
          composite: undefined,
          resources: { app: fromObject({ apiVersion: 'v1', kind: 'ConfigMap' }) },
        },
        desired: undefined,
      }),
    );
    expect(rsp.desired?.resources).toEqual({});
    expect(rsp.desired?.composite?.resource?.status).toEqual({
      xplane: {
        emittedResources: [{ apiVersion: 'v1', kind: 'ConfigMap', nodePath: 'app', ready: false }],
        blockedResources: [],
        deletingResources: [{ apiVersion: 'v1', kind: 'ConfigMap', nodePath: 'app' }],
        deletedResources: [],
      },
    });
    expect(rsp.desired?.composite?.ready).not.toBe(2);
    expect(getResultSeverity(rsp)).not.toBe(1);
    expect(rsp.results).toEqual([]);
  });

  it.each([
    false,
    true,
  ])('respects Usage status visibility during teardown and skips empty observations (visible=%s)', async (usageStatusVisible) => {
    const handler = new CompositionHandler(
      makeLoader({
        run: () => ({
          ...emptyResult,
          deletion: { removeResources: ['__usage/app-database'] },
          emitXplaneStatus: true,
          usageStatusVisible,
        }),
      }),
    );
    const rsp = await handler.RunFunction(
      makeRequest({
        observed: {
          composite: undefined,
          resources: {
            '__usage/app-database': fromObject({
              apiVersion: 'protection.crossplane.io/v1beta1',
              kind: 'ClusterUsage',
              metadata: {
                name: 'app-uses-database',
                deletionTimestamp: '2026-12-11T00:01:00Z',
                annotations: { 'xplane.crossplane.io/synthetic': 'usage' },
              },
            }),
            empty: { ...fromObject({}), resource: undefined },
          },
        },
      }),
    );
    expect(rsp.desired?.resources).toEqual({});
    expect(rsp.desired?.composite?.resource?.status).toEqual({
      xplane: {
        emittedResources: usageStatusVisible
          ? [
              {
                apiVersion: 'protection.crossplane.io/v1beta1',
                kind: 'ClusterUsage',
                nodePath: '__usage/app-database',
                syntheticUsage: true,
                name: 'app-uses-database',
                ready: false,
              },
            ]
          : [],
        blockedResources: [],
        deletingResources: usageStatusVisible
          ? [
              {
                apiVersion: 'protection.crossplane.io/v1beta1',
                kind: 'ClusterUsage',
                nodePath: '__usage/app-database',
                syntheticUsage: true,
                name: 'app-uses-database',
              },
            ]
          : [],
        deletedResources: [],
      },
    });
  });

  it('does not classify unobserved live desired resources as deleted', async () => {
    const handler = new CompositionHandler(
      makeLoader({
        run: () => ({
          ...emptyResult,
          emitXplaneStatus: true,
          deletion: { removeResources: ['never-created'] },
        }),
      }),
    );
    const rsp = await handler.RunFunction(
      makeRequest({
        observed: {
          composite: fromObject({
            status: {
              xplane: {
                emittedResources: [
                  { apiVersion: 'v1', kind: 'ConfigMap', nodePath: 'never-created', ready: false },
                ],
                blockedResources: [],
              },
            },
          }),
          resources: {},
        },
      }),
    );
    expect(rsp.desired?.composite?.resource?.status).toEqual({
      xplane: {
        emittedResources: [],
        blockedResources: [],
        deletingResources: [],
        deletedResources: [],
      },
    });
  });

  it.each([
    false,
    true,
  ])('retains deletion history across retries and respects synthetic Usage visibility (visible=%s)', async (usageStatusVisible) => {
    const resource = (nodePath: string) => ({
      apiVersion: nodePath === '__usage/old' ? 'protection.crossplane.io/v1beta1' : 'v1',
      kind: nodePath === '__usage/old' ? 'ClusterUsage' : 'ConfigMap',
      ...(nodePath === '__usage/old' ? { syntheticUsage: true } : {}),
      nodePath,
    });
    const handler = new CompositionHandler(
      makeLoader({
        run: () => ({
          ...emptyResult,
          emitXplaneStatus: true,
          usageStatusVisible,
          deletion: { removeResources: [] },
        }),
      }),
    );
    const rsp = await handler.RunFunction(
      makeRequest({
        observed: {
          composite: fromObject({
            status: {
              xplane: {
                emittedResources: [resource('reappeared'), resource('gone')],
                deletingResources: [resource('in-progress'), resource('gone')],
                deletedResources: [
                  resource('gone'),
                  resource('__usage/old'),
                  resource('__usage/user-config'),
                  resource('reappeared'),
                ],
              },
            },
          }),
          resources: {
            reappeared: fromObject({ apiVersion: 'v1', kind: 'ConfigMap' }),
            'in-progress': fromObject({ apiVersion: 'v1', kind: 'ConfigMap' }),
            terminating: fromObject({
              apiVersion: 'v1',
              kind: 'ConfigMap',
              metadata: { deletionTimestamp: '2026-12-11T00:01:00Z' },
            }),
          },
        },
      }),
    );
    const status = rsp.desired?.composite?.resource?.status;
    expect(status).toMatchObject({
      xplane: {
        deletingResources: [resource('in-progress'), resource('terminating')],
        deletedResources: usageStatusVisible
          ? [resource('__usage/old'), resource('__usage/user-config'), resource('gone')]
          : [resource('__usage/user-config'), resource('gone')],
      },
    });
    expect(getResultSeverity(rsp)).not.toBe(1);
  });

  it.each([
    null,
    [null],
    [{ apiVersion: 42, kind: 'A', nodePath: 'a' }],
    [{ apiVersion: 'v1', kind: 42, nodePath: 'a' }],
    [{ apiVersion: 'v1', kind: 'A' }],
  ])('surfaces malformed deletion history instead of silently discarding it: %j', async (deletingResources) => {
    const handler = new CompositionHandler(
      makeLoader({
        run: () => ({ ...emptyResult, emitXplaneStatus: true, deletion: { removeResources: [] } }),
      }),
    );
    const logger = mockLogger();
    const rsp = await handler.RunFunction(
      makeRequest({
        observed: {
          composite: fromObject({ status: { xplane: { deletingResources } } }),
          resources: {},
        },
      }),
      logger,
    );
    expect(getResultSeverity(rsp)).toBe(1);
    expect(getResultMessage(rsp)).toContain('Invalid status.xplane deletion history');
    expect(logger.error).toHaveBeenCalled();
  });

  it('reports an invalid reconstructed deletion graph as fatal', async () => {
    const handler = new CompositionHandler(
      makeLoader({
        run: (input) => runComposition(class extends Composition {}, input),
      }),
    );
    const rsp = await handler.RunFunction(
      makeRequest({
        observed: {
          composite: fromObject({ metadata: { deletionTimestamp: '2026-12-11T00:00:00Z' } }),
          resources: { missing: fromObject({ apiVersion: 'v1', kind: 'ConfigMap' }) },
        },
      }),
      mockLogger(),
    );
    expect(getResultSeverity(rsp)).toBe(1);
    expect(getResultMessage(rsp)).toContain('is not declared');
  });

  it('returns a successful response for an empty composition', async () => {
    const handler = new CompositionHandler(makeLoader({ run: () => emptyResult }));
    const rsp = await handler.RunFunction(makeRequest());
    expect(getResultMessage(rsp)).toBe('Composition rendered successfully');
    expect(getResultSeverity(rsp)).not.toBe(1); // not FATAL
  });

  it('emits desired resources from the result', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        resources: [
          {
            nodePath: 'my-cm',
            document: {
              apiVersion: 'v1',
              kind: 'ConfigMap',
              metadata: { name: 'test' },
              data: { key: 'val' },
            },
            ready: true,
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    expect(rsp.desired?.resources?.['my-cm']).toBeDefined();
    expect(rsp.desired?.resources?.['my-cm']?.ready).toBe(1); // READY_TRUE
  });

  it('reports diagnostics as normal result when not at max iterations', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        diagnostics: [
          {
            resource: 'subnet',
            reason: 'pending' as const,
            pendingPaths: [
              {
                path: 'spec.forProvider.vpcId',
                waitingOn: { resource: 'vpc', path: 'status.atProvider.vpcId' },
              },
            ],
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    expect(getResultMessage(rsp)).toContain('Waiting for external resources');
  });

  it('reports fatal when loader fails', async () => {
    const loader: CompositionLoader = {
      name: 'broken',
      async load() {
        throw new Error('bad code');
      },
    };
    const handler = new CompositionHandler(loader);
    const rsp = await handler.RunFunction(makeRequest());
    expect(getResultMessage(rsp)).toContain('Failed to load composition');
    expect(getResultSeverity(rsp)).toBe(1); // FATAL
  });

  it('reports fatal when module.run throws', async () => {
    const mod: CompositionModule = {
      run: () => {
        throw new Error('boom');
      },
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    expect(getResultMessage(rsp)).toContain('Composition failed: boom');
    expect(getResultSeverity(rsp)).toBe(1); // FATAL
  });

  it('logs stack traces when module.run throws', async () => {
    const mod: CompositionModule = {
      run: () => {
        throw new Error('boom');
      },
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const logger = mockLogger();
    await handler.RunFunction(makeRequest(), logger);
    const childError = (logger.child as unknown as ReturnType<typeof vi.fn>).mock.results[0]?.value
      .error as ReturnType<typeof vi.fn>;
    expect(childError).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'Composition run threw',
    );
  });

  it('logs stack traces when loader throws', async () => {
    const loader: CompositionLoader = {
      name: 'broken',
      async load() {
        throw new Error('bad code');
      },
    };
    const handler = new CompositionHandler(loader);
    const logger = mockLogger();
    await handler.RunFunction(makeRequest(), logger);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'Failed to load composition',
    );
  });

  it('catches unexpected errors and returns a fatal response with stack trace logging', async () => {
    // Simulate an error thrown after module.run returns — by returning a
    // result with a non-iterable `resources` field so the desired-resources
    // loop blows up inside the handler.
    const badResult = {
      resources: undefined,
      blockedResources: [],
      externalResources: [],
      xrStatus: {},
      diagnostics: [],
      emitXplaneStatus: false,
    } as unknown as CompositionResult;
    const handler = new CompositionHandler(makeLoader({ run: () => badResult }));
    const logger = mockLogger();
    const rsp = await handler.RunFunction(makeRequest(), logger);
    expect(getResultMessage(rsp)).toContain('Internal error:');
    expect(getResultSeverity(rsp)).toBe(1); // FATAL
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'Composition handler failed',
    );
  });

  it('passes XR spec from request into composition input', async () => {
    let capturedInput: unknown;
    const mod: CompositionModule = {
      run: (input) => {
        capturedInput = input;
        return emptyResult;
      },
    };
    const handler = new CompositionHandler(makeLoader(mod));
    await handler.RunFunction(makeRequest());
    expect((capturedInput as { xr: Record<string, unknown> }).xr.spec).toEqual({
      region: 'us-east-1',
    });
  });

  it('applies XR status patches to desired composite', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        xrStatus: { conditions: [{ type: 'Ready', status: 'True' }] },
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    expect(rsp.desired?.composite?.resource?.status).toMatchObject({
      conditions: [{ type: 'Ready', status: 'True' }],
    });
  });

  it('emits requireResource for external resources', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        externalResources: [
          {
            selector: 'name',
            refKey: 'vpc-ref',
            apiVersion: 'ec2.aws/v1',
            kind: 'VPC',
            name: 'my-vpc',
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    expect(rsp.requirements?.resources['vpc-ref']).toEqual({
      apiVersion: 'ec2.aws/v1',
      kind: 'VPC',
      matchName: 'my-vpc',
    });
  });

  it('emits requireResource with namespace when provided', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        externalResources: [
          {
            selector: 'name',
            refKey: 'secret-ref',
            apiVersion: 'v1',
            kind: 'Secret',
            name: 'my-secret',
            namespace: 'prod',
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    expect(rsp.requirements?.resources['secret-ref']).toEqual({
      apiVersion: 'v1',
      kind: 'Secret',
      matchName: 'my-secret',
      namespace: 'prod',
    });
  });

  it('emits requireResource with matchLabels for label selectors', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        externalResources: [
          {
            selector: 'labels',
            refKey: 'v1/ConfigMap?env=prod',
            apiVersion: 'v1',
            kind: 'ConfigMap',
            matchLabels: { env: 'prod' },
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    expect(rsp.requirements?.resources['v1/ConfigMap?env=prod']).toEqual({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      matchLabels: { labels: { env: 'prod' } },
    });
  });

  it('formats cycle diagnostic messages', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        diagnostics: [
          {
            resource: 'a',
            reason: 'cycle' as const,
            cycle: ['a', 'b', 'a'],
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    expect(getResultMessage(rsp)).toContain('circular dependency');
    expect(getResultMessage(rsp)).toContain('a → b → a');
  });

  it('formats not-found diagnostic messages', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        diagnostics: [
          {
            resource: 'my-secret',
            reason: 'not-found' as const,
            detail: 'Secret not found in cluster',
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    expect(getResultMessage(rsp)).toContain('Secret not found in cluster');
  });

  it('formats not-found diagnostic without detail', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        diagnostics: [
          {
            resource: 'my-secret',
            reason: 'not-found' as const,
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    expect(getResultMessage(rsp)).toContain("External resource 'my-secret' was not found");
  });

  it('reports fatal after max iterations', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        diagnostics: [
          {
            resource: 'subnet',
            reason: 'pending' as const,
            pendingPaths: [
              {
                path: 'spec.forProvider.vpcId',
                waitingOn: { resource: 'vpc', path: 'status.atProvider.vpcId' },
              },
            ],
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    // Simulate iteration 5 via context key (iteration becomes value + 1)
    const req = makeRequest();
    (req as unknown as { context: Record<string, unknown> }).context = {
      'xplane.function.iteration': 4,
    };
    const rsp = await handler.RunFunction(req);
    // Should be fatal since iteration >= MAX_ITERATIONS
    expect(getResultMessage(rsp)).toContain('Max iterations');
    expect(getResultSeverity(rsp)).toBe(1); // FATAL
  });

  it('extracts pipeline context from request', async () => {
    let capturedInput: unknown;
    const mod: CompositionModule = {
      run: (input) => {
        capturedInput = input;
        return emptyResult;
      },
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const req = makeRequest();
    (req as unknown as { context: Record<string, unknown> }).context = {
      environment: 'prod',
      region: 'us-east-1',
    };
    await handler.RunFunction(req);
    const input = capturedInput as { pipelineContext: Record<string, unknown> };
    expect(input.pipelineContext.environment).toBe('prod');
    expect(input.pipelineContext.region).toBe('us-east-1');
  });

  it('extracts observed composed resources', async () => {
    let capturedInput: unknown;
    const mod: CompositionModule = {
      run: (input) => {
        capturedInput = input;
        return emptyResult;
      },
    };
    const handler = new CompositionHandler(makeLoader(mod));
    await handler.RunFunction(
      makeRequest({
        observed: {
          composite: fromObject({
            apiVersion: 'test.io/v1',
            kind: 'TestXR',
            metadata: { name: 'xr' },
            spec: {},
            status: {},
          }),
          resources: {
            vpc: fromObject({
              apiVersion: 'ec2.aws/v1',
              kind: 'VPC',
              metadata: { name: 'vpc-123' },
              status: { atProvider: { vpcId: 'vpc-abc' } },
            }),
          },
        },
      }),
    );
    const input = capturedInput as { observedComposed: Record<string, Record<string, unknown>> };
    expect(input.observedComposed['Composition/vpc']).toBeDefined();
    expect(input.observedComposed['Composition/vpc']!.status).toEqual({
      atProvider: { vpcId: 'vpc-abc' },
    });
  });

  it('marks resources as not ready when ready is false', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        resources: [
          {
            nodePath: 'my-cm',
            document: { apiVersion: 'v1', kind: 'ConfigMap' },
            ready: false,
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    expect(rsp.desired?.resources?.['my-cm']?.ready).toBe(0); // READY_UNSPECIFIED
  });

  it('handles request with no observed composite', async () => {
    let capturedInput: unknown;
    const mod: CompositionModule = {
      run: (input) => {
        capturedInput = input;
        return emptyResult;
      },
    };
    const handler = new CompositionHandler(makeLoader(mod));
    await handler.RunFunction(
      makeRequest({
        observed: { composite: undefined, resources: {} },
      }),
    );
    const input = capturedInput as { xr: Record<string, unknown> };
    expect(input.xr).toEqual({ spec: {}, status: {} });
  });

  it('extracts observed required resources from request', async () => {
    let capturedInput: unknown;
    const mod: CompositionModule = {
      run: (input) => {
        capturedInput = input;
        return emptyResult;
      },
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const req = makeRequest();
    req.requiredResources = {
      'secret-ref': {
        items: [
          fromObject({
            apiVersion: 'v1',
            kind: 'Secret',
            metadata: { name: 'db-creds', namespace: 'default' },
            data: { password: 'abc123' },
          }),
        ],
      },
    };
    await handler.RunFunction(req);
    const input = capturedInput as { observedRequired: Record<string, Record<string, unknown>[]> };
    expect(input.observedRequired['secret-ref']).toBeDefined();
    expect(input.observedRequired['secret-ref']![0]!.data).toEqual({ password: 'abc123' });
  });

  it('handles XR with namespace in identity logging', async () => {
    const logger = mockLogger();
    const handler = new CompositionHandler(makeLoader({ run: () => emptyResult }));
    const rsp = await handler.RunFunction(
      makeRequest({
        observed: {
          composite: fromObject({
            apiVersion: 'test.io/v1',
            kind: 'TestXR',
            metadata: { name: 'ns-xr', namespace: 'my-ns' },
            spec: {},
            status: {},
          }),
          resources: {},
        },
      }),
      logger,
    );
    expect(getResultMessage(rsp)).toBe('Composition rendered successfully');
  });

  it('logs pipeline completion when logger is provided', async () => {
    const logger = mockLogger();
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        resources: [
          {
            nodePath: 'test-res',
            document: { apiVersion: 'v1', kind: 'ConfigMap' },
            ready: true,
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    await handler.RunFunction(makeRequest(), logger);
    const childLogger = (logger.child as ReturnType<typeof vi.fn>).mock.results[0]?.value;
    expect(childLogger.info).toHaveBeenCalled();
  });

  it('logs diagnostic details with logger', async () => {
    const logger = mockLogger();
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        diagnostics: [
          {
            resource: 'subnet',
            reason: 'pending' as const,
            pendingPaths: [
              {
                path: 'spec.forProvider.vpcId',
                waitingOn: { resource: 'vpc', path: 'status.atProvider.vpcId' },
              },
            ],
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest(), logger);
    expect(getResultMessage(rsp)).toContain('Waiting for external resources');
  });

  it('logs external resource debug info', async () => {
    const logger = mockLogger();
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        externalResources: [
          {
            selector: 'name',
            refKey: 'vpc-ref',
            apiVersion: 'ec2.aws/v1',
            kind: 'VPC',
            name: 'my-vpc',
            namespace: 'default',
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    await handler.RunFunction(makeRequest(), logger);
    const childLogger = (logger.child as ReturnType<typeof vi.fn>).mock.results[0]?.value;
    expect(childLogger.debug).toHaveBeenCalled();
  });

  it('logs XR status patches when present', async () => {
    const logger = mockLogger();
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        xrStatus: { ready: true },
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    await handler.RunFunction(makeRequest(), logger);
    const childLogger = (logger.child as ReturnType<typeof vi.fn>).mock.results[0]?.value;
    expect(childLogger.debug).toHaveBeenCalledWith(
      expect.objectContaining({ xrStatus: { ready: true } }),
      'XR status patches',
    );
  });

  it('preserves observed blocked resources in desired with READY_FALSE', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        blockedResources: [
          { nodePath: 'subnet', apiVersion: 'ec2.aws/v1', kind: 'Subnet', name: 'my-subnet' },
        ],
        diagnostics: [
          {
            resource: 'subnet',
            reason: 'pending' as const,
            pendingPaths: [
              {
                path: 'spec.forProvider.vpcId',
                waitingOn: { resource: 'vpc', path: 'status.atProvider.vpcId' },
              },
            ],
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(
      makeRequest({
        observed: {
          composite: fromObject({
            apiVersion: 'test.io/v1',
            kind: 'TestXR',
            metadata: { name: 'test-xr' },
            spec: {},
            status: {},
          }),
          resources: {
            subnet: fromObject({
              apiVersion: 'ec2.aws/v1',
              kind: 'Subnet',
              metadata: { name: 'my-subnet' },
              spec: { forProvider: { vpcId: 'old-vpc' } },
            }),
          },
        },
      }),
    );
    // Blocked resource preserved in desired with READY_FALSE (2)
    expect(rsp.desired?.resources?.subnet).toBeDefined();
    expect(rsp.desired?.resources?.subnet?.ready).toBe(2); // READY_FALSE
  });

  it('does not add blocked resource to desired when not previously observed', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        blockedResources: [{ nodePath: 'new-subnet', apiVersion: 'ec2.aws/v1', kind: 'Subnet' }],
        diagnostics: [
          {
            resource: 'new-subnet',
            reason: 'pending' as const,
            pendingPaths: [
              {
                path: 'spec.forProvider.vpcId',
                waitingOn: { resource: 'vpc', path: 'status.atProvider.vpcId' },
              },
            ],
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest()); // no observed resources
    expect(rsp.desired?.resources?.['new-subnet']).toBeUndefined();
  });

  it('marks preserved resource as READY_FALSE when pipeline emits it as preserved', async () => {
    const observedDocument = {
      apiVersion: 'ec2.aws/v1',
      kind: 'Subnet',
      metadata: { name: 'my-subnet' },
      spec: { forProvider: { vpcId: 'old-vpc' } },
    };
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        resources: [
          {
            nodePath: 'subnet',
            document: observedDocument,
            ready: false,
            preserved: true,
          },
        ],
        blockedResources: [
          { nodePath: 'subnet', apiVersion: 'ec2.aws/v1', kind: 'Subnet', name: 'my-subnet' },
        ],
        diagnostics: [
          {
            resource: 'subnet',
            reason: 'pending' as const,
            pendingPaths: [
              {
                path: 'spec.forProvider.vpcId',
                waitingOn: { resource: 'vpc', path: 'status.atProvider.vpcId' },
              },
            ],
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    // Preserved resource must be in desired with READY_FALSE
    expect(rsp.desired?.resources?.subnet).toBeDefined();
    expect(rsp.desired?.resources?.subnet?.ready).toBe(2); // READY_FALSE
  });

  it('forces the XR composite to READY_FALSE when there are diagnostics', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        diagnostics: [
          {
            resource: 'subnet',
            reason: 'pending' as const,
            pendingPaths: [
              {
                path: 'spec.forProvider.vpcId',
                waitingOn: { resource: 'vpc', path: 'status.atProvider.vpcId' },
              },
            ],
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    // The composite readiness signal (not a status condition) is what keeps the
    // XR unready — Crossplane manages the Ready condition itself.
    expect(rsp.desired?.composite?.ready).toBe(2); // READY_FALSE
  });

  it('forces the XR composite to READY_FALSE when there are blocked resources', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        blockedResources: [{ nodePath: 'subnet', apiVersion: 'ec2.aws/v1', kind: 'Subnet' }],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    expect(rsp.desired?.composite?.ready).toBe(2); // READY_FALSE
  });

  it('preserves existing xrStatus fields while forcing READY_FALSE', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        emitXplaneStatus: true,
        xrStatus: { conditions: [{ type: 'Synced', status: 'True' }], lastAppliedAt: 'now' },
        diagnostics: [
          {
            resource: 'subnet',
            reason: 'pending' as const,
            pendingPaths: [
              {
                path: 'spec.forProvider.vpcId',
                waitingOn: { resource: 'vpc', path: 'status.atProvider.vpcId' },
              },
            ],
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    expect(rsp.desired?.composite?.ready).toBe(2); // READY_FALSE
    const status = rsp.desired?.composite?.resource?.status as Record<string, unknown> | undefined;
    expect(status?.lastAppliedAt).toBe('now');
    const conditions = status?.conditions as { type: string; status: string }[] | undefined;
    // The status is applied verbatim; we no longer inject a (useless) Ready condition.
    expect(conditions?.find((c) => c.type === 'Synced')?.status).toBe('True');
    expect(conditions?.find((c) => c.type === 'Ready')).toBeUndefined();
  });

  it('does not force READY_FALSE when there are no diagnostics or blocked resources', async () => {
    const mod: CompositionModule = {
      run: () => emptyResult,
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    // emitXplaneStatus is false by default, so no status is set at all.
    expect(rsp.desired?.composite?.resource?.status).toBeUndefined();
    // Composite readiness is left unspecified so Crossplane uses standard detection.
    expect(rsp.desired?.composite?.ready).not.toBe(2);
  });

  it('populates status.xplane.emittedResources from emitted desired resources', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        emitXplaneStatus: true,
        resources: [
          {
            nodePath: 'cm',
            document: {
              apiVersion: 'v1',
              kind: 'ConfigMap',
              metadata: { name: 'my-cm', namespace: 'default' },
            },
            ready: true,
          },
          {
            nodePath: 'svc',
            document: {
              apiVersion: 'v1',
              kind: 'Service',
              metadata: { name: 'my-svc' },
            },
            ready: false,
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    const xplane = (rsp.desired?.composite?.resource?.status as Record<string, unknown>)
      ?.xplane as { emittedResources: unknown[]; blockedResources: unknown[] };
    expect(xplane.emittedResources).toEqual([
      {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        nodePath: 'cm',
        name: 'my-cm',
        namespace: 'default',
        ready: true,
      },
      { apiVersion: 'v1', kind: 'Service', nodePath: 'svc', name: 'my-svc', ready: false },
    ]);
    expect(xplane.blockedResources).toEqual([]);
  });

  it('populates status.xplane.blockedResources with waitingFor for blocked resources', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        emitXplaneStatus: true,
        blockedResources: [
          {
            nodePath: 'subnet',
            apiVersion: 'ec2.aws/v1',
            kind: 'Subnet',
            name: 'my-subnet',
            waitingFor: ['vpc.status.atProvider.vpcId'],
          },
        ],
        diagnostics: [
          {
            resource: 'subnet',
            reason: 'pending' as const,
            pendingPaths: [
              {
                path: 'spec.forProvider.vpcId',
                waitingOn: { resource: 'vpc', path: 'status.atProvider.vpcId' },
              },
            ],
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    const xplane = (rsp.desired?.composite?.resource?.status as Record<string, unknown>)
      ?.xplane as { emittedResources: unknown[]; blockedResources: unknown[] };
    expect(xplane.blockedResources).toEqual([
      {
        apiVersion: 'ec2.aws/v1',
        kind: 'Subnet',
        nodePath: 'subnet',
        name: 'my-subnet',
        waitingFor: ['vpc.status.atProvider.vpcId'],
      },
    ]);
  });

  it('excludes preserved resources from status.xplane.emittedResources', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        emitXplaneStatus: true,
        resources: [
          {
            nodePath: 'vpc',
            document: {
              apiVersion: 'ec2.aws/v1',
              kind: 'VPC',
              metadata: { name: 'my-vpc' },
            },
            ready: true,
          },
          {
            nodePath: 'subnet',
            document: {
              apiVersion: 'ec2.aws/v1',
              kind: 'Subnet',
              metadata: { name: 'my-subnet' },
            },
            ready: false,
            preserved: true,
          },
        ],
        blockedResources: [
          {
            nodePath: 'subnet',
            apiVersion: 'ec2.aws/v1',
            kind: 'Subnet',
            name: 'my-subnet',
          },
        ],
        diagnostics: [
          {
            resource: 'subnet',
            reason: 'pending' as const,
            pendingPaths: [
              {
                path: 'spec.forProvider.vpcId',
                waitingOn: { resource: 'vpc', path: 'status.atProvider.vpcId' },
              },
            ],
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    const xplane = (rsp.desired?.composite?.resource?.status as Record<string, unknown>)
      ?.xplane as { emittedResources: { name: string }[]; blockedResources: unknown[] };
    expect(xplane.emittedResources.map((r) => r.name)).toEqual(['my-vpc']);
    expect(xplane.blockedResources).toHaveLength(1);
  });

  it('omits name from emitted entries when the document lacks metadata.name', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        emitXplaneStatus: true,
        resources: [
          {
            nodePath: 'orphan',
            document: { apiVersion: 'v1', kind: 'ConfigMap' },
            ready: true,
          },
        ],
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    const xplane = (rsp.desired?.composite?.resource?.status as Record<string, unknown>)
      ?.xplane as { emittedResources: Array<{ nodePath: string; name?: string }> };
    expect(xplane.emittedResources[0]!.nodePath).toBe('orphan');
    expect(xplane.emittedResources[0]!.name).toBeUndefined();
  });

  it('omits status.xplane when emitXplaneStatus is false (default)', async () => {
    const mod: CompositionModule = {
      run: () => ({
        ...emptyResult,
        resources: [
          {
            nodePath: 'cm',
            document: {
              apiVersion: 'v1',
              kind: 'ConfigMap',
              metadata: { name: 'my-cm' },
            },
            ready: true,
          },
        ],
        xrStatus: { ready: true },
      }),
    };
    const handler = new CompositionHandler(makeLoader(mod));
    const rsp = await handler.RunFunction(makeRequest());
    const status = rsp.desired?.composite?.resource?.status as Record<string, unknown> | undefined;
    expect(status).toEqual({ ready: true });
    expect(status?.xplane).toBeUndefined();
  });
});
