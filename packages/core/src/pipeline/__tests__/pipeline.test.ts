import { Construct } from 'constructs';
import { describe, expect, it } from 'vitest';
import { Composition } from '../../core/composition.js';
import { type CompositionContext, compositionStorage } from '../../core/context.js';
import {
  getDesiredDocument,
  getResourceRef,
  hydrateObserved,
  Resource,
} from '../../core/resource.js';
import {
  createTokenRegistry,
  DependencyGraph,
  EdgeCollector,
  Pending,
  PendingMerge,
  PendingTemplate,
  tokenRegistryStorage,
} from '../../tracking/index.js';
import { diagnose } from '../diagnose.js';
import { emit } from '../emit.js';
import { hydrate } from '../hydrate.js';
import { linkConstructDependencies, runPipeline } from '../index.js';
import { resolve } from '../resolve.js';
import { sequence } from '../sequence.js';
import type { PipelineState } from '../types.js';

function createContext(xr: Record<string, unknown> = { spec: {}, status: {} }): CompositionContext {
  return {
    xr,
    pipelineContext: new Map(),
    requiredResources: new Map(),
    observedComposed: new Map(),
    graph: new DependencyGraph(),
    collector: new EdgeCollector(),
  };
}

function buildState(
  composition: Composition,
  resources: Resource[],
  observedComposed: Map<string, Record<string, unknown>> = new Map(),
  observedRequired: Map<string, Record<string, unknown>[]> = new Map(),
): PipelineState {
  return {
    composition,
    resources,
    graph: composition.graph,
    observedComposed,
    observedRequired,
    classification: new Map(),
    diagnostics: [],
    emitted: [],
    xrStatusPatches: {},
  };
}

describe('Pipeline: hydrate', () => {
  it('hydrates composed resources by construct path', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        r: Resource;
        constructor() {
          super();
          this.r = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
        }
      }
      const comp = new TestComp();
      const observed = new Map<string, Record<string, unknown>>([
        [comp.r.node.path, { status: { atProvider: { vpcId: 'vpc-123' } } }],
      ]);
      const state = buildState(comp, [comp.r], observed);
      hydrate(state);

      // Now observed data should be accessible
      const vpcId = (comp.r as unknown as Record<string, Record<string, Record<string, unknown>>>)
        .status!.atProvider!.vpcId;
      expect(`${vpcId}`).toBe('vpc-123');
    });
  });

  it('hydrates and emits a Default-wrapped resource under its logical name', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class Vpc extends Construct {
        readonly resource: Resource;
        constructor(scope: Construct, id: string) {
          super(scope, id);
          this.resource = new Resource(this, 'Default', { apiVersion: 'ec2/v1', kind: 'VPC' });
        }
      }
      class TestComp extends Composition {
        vpc: Vpc;
        constructor() {
          super();
          this.vpc = new Vpc(this, 'vpc');
        }
      }
      const comp = new TestComp();
      const r = comp.vpc.resource;
      // Observed is keyed by the logical name (Default stripped), not the raw path.
      const observed = new Map<string, Record<string, unknown>>([
        ['Composition/vpc', { status: { atProvider: { vpcId: 'vpc-xyz' } } }],
      ]);
      let state = buildState(comp, [r], observed);
      hydrate(state);
      const vpcId = (r as unknown as Record<string, Record<string, Record<string, unknown>>>)
        .status!.atProvider!.vpcId;
      expect(`${vpcId}`).toBe('vpc-xyz');

      state = sequence(state);
      state = emit(state);
      expect(state.emitted.map((e) => e.name)).toContain('vpc');
      expect(state.emitted.map((e) => e.name)).not.toContain('vpc/Default');
    });
  });

  it('hydrates external resources by refKey', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        r: Resource;
        constructor() {
          super();
          this.r = Resource.fromExistingByName(this, 'v1', 'Secret', 'db-creds', 'default');
        }
      }
      const comp = new TestComp();
      const observed = new Map<string, Record<string, unknown>[]>([
        ['v1/Secret/default/db-creds', [{ data: { password: 'secret123' } }]],
      ]);
      const state = buildState(comp, [comp.r], new Map(), observed);
      hydrate(state);

      const data = (comp.r as unknown as Record<string, Record<string, unknown>>).data!.password;
      expect(`${data}`).toBe('secret123');
    });
  });

  it('hydrates label-selector resources via pickSingle', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        r: Resource;
        constructor() {
          super();
          this.r = Resource.fromExistingByLabels(this, 'v1', 'ConfigMap', { env: 'prod' });
        }
      }
      const comp = new TestComp();
      const refKey = 'v1/ConfigMap?env=prod';
      const observed = new Map<string, Record<string, unknown>[]>([
        [refKey, [{ data: { val: 'hydrated' } }]],
      ]);
      const state = buildState(comp, [comp.r], new Map(), observed);
      hydrate(state);

      const data = (comp.r as unknown as Record<string, Record<string, unknown>>).data!.val;
      expect(`${data}`).toBe('hydrated');
    });
  });

  it('throws in hydrate when 2+ items returned for a label selector', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        r: Resource;
        constructor() {
          super();
          this.r = Resource.fromExistingByLabels(this, 'v1', 'ConfigMap', { env: 'prod' });
        }
      }
      const comp = new TestComp();
      const refKey = 'v1/ConfigMap?env=prod';
      const observed = new Map<string, Record<string, unknown>[]>([
        [refKey, [{ metadata: { name: 'a' } }, { metadata: { name: 'b' } }]],
      ]);
      const state = buildState(comp, [comp.r], new Map(), observed);
      expect(() => hydrate(state)).toThrow(/matched 2 resources/);
    });
  });
});

describe('Pipeline: resolve', () => {
  it('resolves Pending markers when observed data is available', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        vpc: Resource;
        subnet: Resource;
        constructor() {
          super();
          this.vpc = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
          this.subnet = new Resource(this, 'subnet', {
            apiVersion: 'ec2/v1',
            kind: 'Subnet',
            spec: {
              forProvider: {
                vpcId: (this.vpc as unknown as Record<
                  string,
                  Record<string, Record<string, unknown>>
                >)!.status!.atProvider!.vpcId,
              },
            },
          });
        }
      }
      const comp = new TestComp();

      // Verify Pending exists
      const desiredBefore = getDesiredDocument(comp.subnet);
      const specBefore = desiredBefore.spec as Record<string, Record<string, unknown>>;
      expect(Pending.is(specBefore.forProvider!.vpcId)).toBe(true);

      // Hydrate vpc with observed data
      hydrateObserved(comp.vpc, { status: { atProvider: { vpcId: 'vpc-abc' } } });

      const state = buildState(comp, [comp.vpc, comp.subnet]);
      resolve(state);

      // Pending should now be resolved
      const desiredAfter = getDesiredDocument(comp.subnet);
      const specAfter = desiredAfter.spec as Record<string, Record<string, unknown>>;
      expect(specAfter.forProvider!.vpcId).toBe('vpc-abc');
    });
  });

  it('leaves Pending in place when observed data is not available', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        vpc: Resource;
        subnet: Resource;
        constructor() {
          super();
          this.vpc = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
          this.subnet = new Resource(this, 'subnet', {
            apiVersion: 'ec2/v1',
            kind: 'Subnet',
            spec: {
              forProvider: {
                vpcId: (this.vpc as unknown as Record<
                  string,
                  Record<string, Record<string, unknown>>
                >)!.status!.atProvider!.vpcId,
              },
            },
          });
        }
      }
      const comp = new TestComp();
      // Don't hydrate vpc — no observed data

      const state = buildState(comp, [comp.vpc, comp.subnet]);
      resolve(state);

      const desired = getDesiredDocument(comp.subnet);
      const spec = desired.spec as Record<string, Record<string, unknown>>;
      expect(Pending.is(spec.forProvider!.vpcId)).toBe(true);
    });
  });
});

describe('Pipeline: sequence', () => {
  it('classifies resolved resources as emit', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        r: Resource;
        constructor() {
          super();
          this.r = new Resource(this, 'cm', {
            apiVersion: 'v1',
            kind: 'ConfigMap',
            data: { key: 'value' },
          });
        }
      }
      const comp = new TestComp();
      const state = buildState(comp, [comp.r]);
      const result = sequence(state);

      const ref = getResourceRef(comp.r);
      expect(result.classification.get(ref.id)).toBe('emit');
    });
  });

  it('classifies resources with Pending as blocked', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        vpc: Resource;
        subnet: Resource;
        constructor() {
          super();
          this.vpc = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
          this.subnet = new Resource(this, 'subnet', {
            apiVersion: 'ec2/v1',
            kind: 'Subnet',
            spec: {
              forProvider: {
                vpcId: (this.vpc as unknown as Record<
                  string,
                  Record<string, Record<string, unknown>>
                >)!.status!.atProvider!.vpcId,
              },
            },
          });
        }
      }
      const comp = new TestComp();
      const state = buildState(comp, [comp.vpc, comp.subnet]);
      const result = sequence(state);

      const vpcRef = getResourceRef(comp.vpc);
      const subnetRef = getResourceRef(comp.subnet);
      expect(result.classification.get(vpcRef.id)).toBe('emit');
      expect(result.classification.get(subnetRef.id)).toBe('blocked');
    });
  });

  it('classifies external resources as external', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        r: Resource;
        constructor() {
          super();
          this.r = Resource.fromExistingByName(this, 'v1', 'Secret', 'sec');
        }
      }
      const comp = new TestComp();
      const state = buildState(comp, [comp.r]);
      const result = sequence(state);

      const ref = getResourceRef(comp.r);
      expect(result.classification.get(ref.id)).toBe('external');
    });
  });
});

describe('Pipeline: diagnose', () => {
  it('produces diagnostic for blocked resources', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        vpc: Resource;
        subnet: Resource;
        constructor() {
          super();
          this.vpc = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
          this.subnet = new Resource(this, 'subnet', {
            apiVersion: 'ec2/v1',
            kind: 'Subnet',
            spec: {
              forProvider: {
                vpcId: (this.vpc as unknown as Record<
                  string,
                  Record<string, Record<string, unknown>>
                >)!.status!.atProvider!.vpcId,
              },
            },
          });
        }
      }
      const comp = new TestComp();
      let state = buildState(comp, [comp.vpc, comp.subnet]);
      state = sequence(state);
      state = diagnose(state);

      expect(state.diagnostics.length).toBeGreaterThan(0);
      const diag = state.diagnostics.find((d) => d.resource.includes('subnet'));
      expect(diag).toBeDefined();
      expect(diag!.reason).toBe('pending');
      expect(diag!.pendingPaths!.length).toBeGreaterThan(0);
    });
  });

  it('produces not-found diagnostic for unhydrated external resources', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        ext: Resource;
        constructor() {
          super();
          this.ext = Resource.fromExistingByName(this, 'test.io/v1', 'Project', 'my-project');
        }
      }
      const comp = new TestComp();
      // Do NOT hydrate the external resource — simulates Crossplane not finding it
      let state = buildState(comp, [comp.ext]);
      state = sequence(state);
      state = diagnose(state);

      const diag = state.diagnostics.find((d) => d.reason === 'not-found');
      expect(diag).toBeDefined();
      expect(diag!.detail).toContain('test.io/v1/Project');
      expect(diag!.detail).toContain('my-project');
      expect(diag!.detail).toContain('not found');
    });
  });

  it('does not emit not-found for externals whose lookup name is unresolved', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        upstream: Resource;
        downstream: Resource;
        constructor() {
          super();
          // Upstream external whose name is fixed
          this.upstream = Resource.fromExistingByName(this, 'test.io/v1', 'Project', 'unknown');
          // Downstream external whose name depends on an unhydrated upstream
          // biome-ignore lint/suspicious/noExplicitAny: read proxy
          const pendingName = (this.upstream as any).status.config.secretName;
          this.downstream = Resource.fromExistingByName(
            this,
            'v1',
            'Secret',
            pendingName,
            'some-ns',
          );
        }
      }
      const comp = new TestComp();
      // Hydrate neither resource — upstream not-found, downstream has unresolved name
      let state = buildState(comp, [comp.upstream, comp.downstream]);
      state = sequence(state);
      state = diagnose(state);

      const notFound = state.diagnostics.filter((d) => d.reason === 'not-found');
      // Only the upstream Project should be reported as not-found.
      // The downstream Secret has a pending lookup name — no diagnostic for it.
      expect(notFound).toHaveLength(1);
      expect(notFound[0]!.detail).toContain('Project');
    });
  });
});

describe('Pipeline: emit', () => {
  it('emits resources classified as emit', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        r: Resource;
        constructor() {
          super();
          this.r = new Resource(this, 'cm', {
            apiVersion: 'v1',
            kind: 'ConfigMap',
            data: { key: 'value' },
          });
        }
      }
      const comp = new TestComp();
      let state = buildState(comp, [comp.r]);
      state = sequence(state);
      state = diagnose(state);
      state = emit(state);

      expect(state.emitted).toHaveLength(1);
      expect(state.emitted[0]!.name).toBe('cm');
      expect(state.emitted[0]!.document).toEqual({
        apiVersion: 'v1',
        kind: 'ConfigMap',
        data: { key: 'value' },
      });
      expect(state.emitted[0]!.autoReady).toBe(true);
    });
  });

  it('does not emit external resources', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        r: Resource;
        constructor() {
          super();
          this.r = Resource.fromExistingByName(this, 'v1', 'Secret', 's');
        }
      }
      const comp = new TestComp();
      let state = buildState(comp, [comp.r]);
      state = sequence(state);
      state = diagnose(state);
      state = emit(state);

      expect(state.emitted).toHaveLength(0);
    });
  });

  it('does not emit blocked resources', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        vpc: Resource;
        subnet: Resource;
        constructor() {
          super();
          this.vpc = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
          this.subnet = new Resource(this, 'subnet', {
            apiVersion: 'ec2/v1',
            kind: 'Subnet',
            spec: {
              forProvider: {
                vpcId: (this.vpc as unknown as Record<
                  string,
                  Record<string, Record<string, unknown>>
                >)!.status!.atProvider!.vpcId,
              },
            },
          });
        }
      }
      const comp = new TestComp();
      let state = buildState(comp, [comp.vpc, comp.subnet]);
      state = sequence(state);
      state = diagnose(state);
      state = emit(state);

      // Only vpc should be emitted, subnet is blocked
      expect(state.emitted).toHaveLength(1);
      expect(state.emitted[0]!.name).toBe('vpc');
    });
  });

  it('emits blocked resource as preserved when it has observed state', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        vpc: Resource;
        subnet: Resource;
        constructor() {
          super();
          this.vpc = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
          this.subnet = new Resource(this, 'subnet', {
            apiVersion: 'ec2/v1',
            kind: 'Subnet',
            spec: {
              forProvider: {
                vpcId: (this.vpc as unknown as Record<
                  string,
                  Record<string, Record<string, unknown>>
                >)!.status!.atProvider!.vpcId,
              },
            },
          });
        }
      }
      const comp = new TestComp();
      const observedSubnet = {
        apiVersion: 'ec2/v1',
        kind: 'Subnet',
        metadata: {
          name: 'subnet-abc',
          uid: 'abc-123',
          resourceVersion: '42',
          creationTimestamp: '2024-01-01T00:00:00Z',
        },
        spec: { forProvider: { vpcId: 'old-vpc' } },
        status: { atProvider: { subnetId: 'subnet-123' } },
      };
      // Hydrate the subnet with previously-observed state
      hydrateObserved(comp.subnet, observedSubnet);
      let state = buildState(comp, [comp.vpc, comp.subnet]);
      state = sequence(state);
      state = diagnose(state);
      state = emit(state);

      // VPC emitted normally, subnet emitted as preserved
      expect(state.emitted).toHaveLength(2);
      const vpc = state.emitted.find((e) => e.name === 'vpc');
      expect(vpc?.preserved).toBeUndefined();
      const subnet = state.emitted.find((e) => e.name === 'subnet');
      expect(subnet).toBeDefined();
      expect(subnet!.preserved).toBe(true);
      // status and server-managed metadata fields must be stripped
      expect(subnet!.document).toEqual({
        apiVersion: 'ec2/v1',
        kind: 'Subnet',
        metadata: { name: 'subnet-abc' },
        spec: { forProvider: { vpcId: 'old-vpc' } },
      });
      expect(subnet!.autoReady).toBe(false);
      expect(subnet!.readyChecks).toHaveLength(0);
    });
  });

  it('does not emit preserved resource when blocked resource has no observed state', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        vpc: Resource;
        subnet: Resource;
        constructor() {
          super();
          this.vpc = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
          this.subnet = new Resource(this, 'subnet', {
            apiVersion: 'ec2/v1',
            kind: 'Subnet',
            spec: {
              forProvider: {
                vpcId: (this.vpc as unknown as Record<
                  string,
                  Record<string, Record<string, unknown>>
                >)!.status!.atProvider!.vpcId,
              },
            },
          });
        }
      }
      const comp = new TestComp();
      // No observed state for subnet — new resource, first reconciliation
      let state = buildState(comp, [comp.vpc, comp.subnet]);
      state = sequence(state);
      state = diagnose(state);
      state = emit(state);

      // Only vpc emitted — subnet has no observed state so cannot be preserved
      expect(state.emitted).toHaveLength(1);
      expect(state.emitted[0]!.name).toBe('vpc');
    });
  });

  it('extracts XR desired status', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        constructor() {
          super();
          (this.xr.status as Record<string, unknown>).ready = true;
          (this.xr.status as Record<string, unknown>).message = 'all good';
          new Resource(this, 'cm', { apiVersion: 'v1', kind: 'ConfigMap' });
        }
      }
      const comp = new TestComp();
      let state = buildState(comp, comp.node.children as Resource[]);
      state = sequence(state);
      state = diagnose(state);
      state = emit(state);

      expect(state.xrStatusPatches).toEqual({ ready: true, message: 'all good' });
    });
  });

  it('resolves ReadProxy values in XR status after hydration', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        constructor() {
          super();
          const zone = new Resource(this, 'zone', {
            apiVersion: 'route53.aws/v1beta1',
            kind: 'Zone',
          });
          const cm = new Resource(this, 'cm', { apiVersion: 'v1', kind: 'ConfigMap' });
          // Assign read proxy values to XR status (before hydration)
          const zoneAny = zone as unknown as { status: { atProvider: { id: unknown } } };
          const cmAny = cm as unknown as { metadata: { name: unknown } };
          (this.xr.status as Record<string, unknown>).config = {
            zoneId: zoneAny.status?.atProvider?.id,
            configMapName: cmAny.metadata?.name,
            staticValue: 'hello',
          };
        }
      }
      const comp = new TestComp();

      // Simulate what the handler does: hydrate with observed data
      const observedComposed = new Map<string, Record<string, unknown>>([
        ['Composition/zone', { status: { atProvider: { id: 'zone-123' } } }],
        ['Composition/cm', { metadata: { name: 'my-cm' } }],
      ]);
      const result = runPipeline({
        composition: comp,
        observedComposed,
        observedRequired: new Map(),
      });

      // ReadProxy values should be resolved from observed data
      expect(result.xrStatusPatches).toEqual({
        config: {
          zoneId: 'zone-123',
          configMapName: 'my-cm',
          staticValue: 'hello',
        },
      });
    });
  });

  it('strips unresolvable ReadProxy values from XR status', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        constructor() {
          super();
          const zone = new Resource(this, 'zone', {
            apiVersion: 'route53.aws/v1beta1',
            kind: 'Zone',
          });
          const zoneAny = zone as unknown as { status: { atProvider: { id: unknown } } };
          (this.xr.status as Record<string, unknown>).config = {
            zoneId: zoneAny.status?.atProvider?.id,
            staticValue: 'hello',
          };
        }
      }
      const comp = new TestComp();

      // No observed data — read proxy values can't be resolved
      const result = runPipeline({
        composition: comp,
        observedComposed: new Map(),
        observedRequired: new Map(),
      });

      // Unresolvable values should be stripped, only static value remains
      expect(result.xrStatusPatches).toEqual({
        config: { staticValue: 'hello' },
      });
    });
  });

  it('inlines concrete primitive proxies in xr.status template literals', () => {
    // Regression: PrimitiveReadProxy.Symbol.toPrimitive returns a registry
    // token under a composition run so template-literal coercion can record
    // dependency edges. The XR status setter must run values back through
    // the token resolver, otherwise tokens like `__pending__tpl_2__` leak
    // into the final XR status output.
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      tokenRegistryStorage.run(createTokenRegistry(), () => {
        class TestComp extends Composition {
          constructor() {
            super();
            const dist = new Resource(this, 'dist', {
              apiVersion: 'cloudfront/v1',
              kind: 'Distribution',
            });
            // Concrete observed data set up before the composition reads it
            hydrateObserved(dist, {
              status: { atProvider: { domainName: 'd123.cloudfront.net' } },
            });
            const distAny = dist as unknown as {
              status: { atProvider: { domainName: unknown } };
            };
            (this.xr.status as Record<string, unknown>).externalUrl =
              `https://app.${distAny.status.atProvider.domainName}/`;
          }
        }
        const comp = new TestComp();
        const result = runPipeline({
          composition: comp,
          observedComposed: new Map(),
          observedRequired: new Map(),
        });

        expect(result.xrStatusPatches).toEqual({
          externalUrl: 'https://app.d123.cloudfront.net/',
        });
      });
    });
  });

  it('resolves PendingTemplate slots in xr.status from observed data at emit time', () => {
    // When the upstream value is unobserved at composition time, the template
    // literal becomes a PendingTemplate. The emit phase must resolve each
    // slot from observed data once hydration runs.
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      tokenRegistryStorage.run(createTokenRegistry(), () => {
        class TestComp extends Composition {
          constructor() {
            super();
            const dist = new Resource(this, 'dist', {
              apiVersion: 'cloudfront/v1',
              kind: 'Distribution',
            });
            const distAny = dist as unknown as {
              status: { atProvider: { domainName: unknown } };
            };
            (this.xr.status as Record<string, unknown>).externalUrl =
              `https://app.${distAny.status.atProvider.domainName}/`;
            // Confirm a PendingTemplate was stored (not a raw string with tokens)
            expect(
              PendingTemplate.is((this.xr.status as Record<string, unknown>).externalUrl),
            ).toBe(true);
          }
        }
        const comp = new TestComp();
        const observedComposed = new Map<string, Record<string, unknown>>([
          ['Composition/dist', { status: { atProvider: { domainName: 'd456.cloudfront.net' } } }],
        ]);
        const result = runPipeline({
          composition: comp,
          observedComposed,
          observedRequired: new Map(),
        });

        expect(result.xrStatusPatches).toEqual({
          externalUrl: 'https://app.d456.cloudfront.net/',
        });
      });
    });
  });

  it('omits xr.status fields when PendingTemplate slots cannot be resolved', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      tokenRegistryStorage.run(createTokenRegistry(), () => {
        class TestComp extends Composition {
          constructor() {
            super();
            const dist = new Resource(this, 'dist', {
              apiVersion: 'cloudfront/v1',
              kind: 'Distribution',
            });
            const distAny = dist as unknown as {
              status: { atProvider: { domainName: unknown } };
            };
            (this.xr.status as Record<string, unknown>).externalUrl =
              `https://app.${distAny.status.atProvider.domainName}/`;
            (this.xr.status as Record<string, unknown>).staticValue = 'kept';
          }
        }
        const comp = new TestComp();
        const result = runPipeline({
          composition: comp,
          observedComposed: new Map(),
          observedRequired: new Map(),
        });

        expect(result.xrStatusPatches).toEqual({ staticValue: 'kept' });
      });
    });
  });
});

describe('Pipeline: runPipeline (integration)', () => {
  it('full pipeline: resolved resources are emitted, unresolved are blocked', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        vpc: Resource;
        subnet: Resource;
        constructor() {
          super();
          this.vpc = new Resource(this, 'vpc', {
            apiVersion: 'ec2/v1',
            kind: 'VPC',
            spec: { forProvider: { cidr: '10.0.0.0/16' } },
          });
          this.subnet = new Resource(this, 'subnet', {
            apiVersion: 'ec2/v1',
            kind: 'Subnet',
            spec: {
              forProvider: {
                vpcId: (this.vpc as unknown as Record<
                  string,
                  Record<string, Record<string, unknown>>
                >)!.status!.atProvider!.vpcId,
              },
            },
          });
        }
      }
      const comp = new TestComp();
      const result = runPipeline({
        composition: comp,
        observedComposed: new Map([
          [comp.vpc.node.path, { status: { atProvider: { vpcId: 'vpc-resolved' } } }],
        ]),
        observedRequired: new Map(),
      });

      // VPC is emitted
      expect(result.emitted.find((e) => e.name === 'vpc')).toBeDefined();
      // Subnet is also emitted (vpcId resolved from observed)
      const subnet = result.emitted.find((e) => e.name === 'subnet');
      expect(subnet).toBeDefined();
      expect(
        (subnet!.document.spec as Record<string, Record<string, unknown>>).forProvider!.vpcId,
      ).toBe('vpc-resolved');
      // No diagnostics
      expect(result.diagnostics).toHaveLength(0);
    });
  });

  it('full pipeline: unresolved deps produce diagnostics', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        vpc: Resource;
        subnet: Resource;
        constructor() {
          super();
          this.vpc = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
          this.subnet = new Resource(this, 'subnet', {
            apiVersion: 'ec2/v1',
            kind: 'Subnet',
            spec: {
              forProvider: {
                vpcId: (this.vpc as unknown as Record<
                  string,
                  Record<string, Record<string, unknown>>
                >)!.status!.atProvider!.vpcId,
              },
            },
          });
        }
      }
      const comp = new TestComp();
      const result = runPipeline({
        composition: comp,
        observedComposed: new Map(), // no observed data
        observedRequired: new Map(),
      });

      // VPC emitted (no pending), subnet blocked
      expect(result.emitted.find((e) => e.name === 'vpc')).toBeDefined();
      expect(result.emitted.find((e) => e.name === 'subnet')).toBeUndefined();
      expect(result.diagnostics.length).toBeGreaterThan(0);
    });
  });

  it('full pipeline: preserves blocked resource as observed when previously observed', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        vpc: Resource;
        subnet: Resource;
        constructor() {
          super();
          this.vpc = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
          this.subnet = new Resource(this, 'subnet', {
            apiVersion: 'ec2/v1',
            kind: 'Subnet',
            spec: {
              forProvider: {
                vpcId: (this.vpc as unknown as Record<
                  string,
                  Record<string, Record<string, unknown>>
                >)!.status!.atProvider!.vpcId,
              },
            },
          });
        }
      }
      const comp = new TestComp();
      const observedSubnet = {
        apiVersion: 'ec2/v1',
        kind: 'Subnet',
        metadata: { name: 'subnet-existing', uid: 'uid-123', resourceVersion: '7' },
        spec: { forProvider: { vpcId: 'old-vpc' } },
        status: { atProvider: { subnetId: 'subnet-123' } },
      };
      const result = runPipeline({
        composition: comp,
        observedComposed: new Map([
          // No VPC observed (still pending) — subnet is blocked
          // but subnet itself has been previously observed
          [comp.subnet.node.path, observedSubnet],
        ]),
        observedRequired: new Map(),
      });

      // VPC is emitted (no deps), subnet is preserved (blocked but observed)
      expect(result.emitted.find((e) => e.name === 'vpc')).toBeDefined();
      const preservedSubnet = result.emitted.find((e) => e.name === 'subnet');
      expect(preservedSubnet).toBeDefined();
      expect(preservedSubnet!.preserved).toBe(true);
      // status and server-managed metadata must be stripped from the preserved doc
      expect(preservedSubnet!.document).toEqual({
        apiVersion: 'ec2/v1',
        kind: 'Subnet',
        metadata: { name: 'subnet-existing' },
        spec: { forProvider: { vpcId: 'old-vpc' } },
      });
      // Diagnostics still report subnet as blocked
      expect(result.diagnostics.length).toBeGreaterThan(0);
    });
  });

  it('full pipeline: metadata.name fallback to observed when metadata partially in desired', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        service: Resource;
        domainMapping: Resource;
        constructor() {
          super();
          // Service has metadata with labels but no explicit name (auto-generated by runtime)
          this.service = new Resource(this, 'service', {
            apiVersion: 'serving.knative.dev/v1',
            kind: 'Service',
            metadata: {
              labels: { 'networking.knative.dev/visibility': 'cluster-local' },
            },
            spec: { template: {} },
          });
          // DomainMapping references the service's metadata.name (only in observed)
          this.domainMapping = new Resource(this, 'domain-mapping', {
            apiVersion: 'serving.knative.dev/v1beta1',
            kind: 'DomainMapping',
            spec: {
              ref: {
                kind: 'Service',
                name: (this.service as unknown as Record<string, Record<string, unknown>>).metadata!
                  .name,
                apiVersion: 'serving.knative.dev/v1',
              },
            },
          });
        }
      }
      const comp = new TestComp();

      // Without observed data: domainMapping should be blocked (Pending on service metadata.name)
      const resultBlocked = runPipeline({
        composition: comp,
        observedComposed: new Map(),
        observedRequired: new Map(),
      });
      expect(resultBlocked.emitted.find((e) => e.name === 'service')).toBeDefined();
      expect(resultBlocked.emitted.find((e) => e.name === 'domain-mapping')).toBeUndefined();

      // With observed data: domainMapping should resolve the name
      const resultResolved = runPipeline({
        composition: comp,
        observedComposed: new Map([
          [
            comp.service.node.path,
            {
              metadata: {
                name: 'my-xr-abc123',
                labels: { 'networking.knative.dev/visibility': 'cluster-local' },
              },
            },
          ],
        ]),
        observedRequired: new Map(),
      });
      expect(resultResolved.emitted.find((e) => e.name === 'service')).toBeDefined();
      const dm = resultResolved.emitted.find((e) => e.name === 'domain-mapping');
      expect(dm).toBeDefined();
      const ref = (dm!.document.spec as Record<string, Record<string, unknown>>).ref!;
      expect(ref.name).toBe('my-xr-abc123');
    });
  });
});

describe('Pipeline: resolve (advanced)', () => {
  it('resolves Pending in arrays', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        vpc: Resource;
        sg: Resource;
        constructor() {
          super();
          this.vpc = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
          this.sg = new Resource(this, 'sg', {
            apiVersion: 'ec2/v1',
            kind: 'SecurityGroup',
            spec: {
              forProvider: {
                ingress: [
                  (this.vpc as unknown as Record<string, Record<string, Record<string, unknown>>>)
                    .status!.atProvider!.vpcId,
                ],
              },
            },
          });
        }
      }
      const comp = new TestComp();
      hydrateObserved(comp.vpc, { status: { atProvider: { vpcId: 'vpc-resolved' } } });

      const state = buildState(comp, [comp.vpc, comp.sg]);
      resolve(state);

      const desired = getDesiredDocument(comp.sg);
      const spec = desired.spec as Record<string, Record<string, unknown[]>>;
      expect(spec.forProvider!.ingress![0]).toBe('vpc-resolved');
    });
  });

  it('resolves nested objects within arrays', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        vpc: Resource;
        app: Resource;
        constructor() {
          super();
          this.vpc = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
          this.app = new Resource(this, 'app', {
            apiVersion: 'app/v1',
            kind: 'Deployment',
            spec: {
              envVars: [
                {
                  name: 'VPC_ID',
                  value: (this.vpc as unknown as Record<
                    string,
                    Record<string, Record<string, unknown>>
                  >)!.status!.atProvider!.vpcId,
                },
              ],
            },
          });
        }
      }
      const comp = new TestComp();
      hydrateObserved(comp.vpc, { status: { atProvider: { vpcId: 'vpc-456' } } });

      const state = buildState(comp, [comp.vpc, comp.app]);
      resolve(state);

      const desired = getDesiredDocument(comp.app);
      const spec = desired.spec as Record<string, Array<Record<string, unknown>>>;
      expect(spec.envVars![0]!.value).toBe('vpc-456');
    });
  });

  it('handles bracket notation paths from observed data', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        src: Resource;
        dest: Resource;
        constructor() {
          super();
          this.src = new Resource(this, 'src', { apiVersion: 'v1', kind: 'Source' });
          this.dest = new Resource(this, 'dest', {
            apiVersion: 'v1',
            kind: 'Dest',
            ref: (this.src as unknown as Record<string, Record<string, unknown>>).status!.id,
          });
        }
      }
      const comp = new TestComp();
      hydrateObserved(comp.src, { status: { id: 'resolved-id' } });

      const state = buildState(comp, [comp.src, comp.dest]);
      resolve(state);

      const desired = getDesiredDocument(comp.dest);
      expect(desired.ref).toBe('resolved-id');
    });
  });

  it('getNestedValue returns undefined for non-object intermediate', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        src: Resource;
        dest: Resource;
        constructor() {
          super();
          this.src = new Resource(this, 'src', { apiVersion: 'v1', kind: 'Source' });
          this.dest = new Resource(this, 'dest', {
            apiVersion: 'v1',
            kind: 'Dest',
            ref: (this.src as unknown as Record<string, Record<string, Record<string, unknown>>>)
              .status!.primitive!.nested,
          });
        }
      }
      const comp = new TestComp();
      hydrateObserved(comp.src, { status: { primitive: 'just-a-string' } });

      const state = buildState(comp, [comp.src, comp.dest]);
      resolve(state);

      const desired = getDesiredDocument(comp.dest);
      expect(Pending.is(desired.ref)).toBe(true);
    });
  });
});

describe('Pipeline: diagnose (advanced)', () => {
  it('detects cycles and produces cycle diagnostic', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        a: Resource;
        b: Resource;
        constructor() {
          super();
          this.a = new Resource(this, 'a', { apiVersion: 'v1', kind: 'A' });
          this.b = new Resource(this, 'b', { apiVersion: 'v1', kind: 'B' });
        }
      }
      const comp = new TestComp();
      const refA = getResourceRef(comp.a);
      const refB = getResourceRef(comp.b);

      comp.graph.addExplicitDependency(refA, refB);
      comp.graph.addExplicitDependency(refB, refA);

      let state = buildState(comp, [comp.a, comp.b]);
      state = sequence(state);
      state = diagnose(state);

      const cycleDiag = state.diagnostics.find((d) => d.reason === 'cycle');
      expect(cycleDiag).toBeDefined();
      expect(cycleDiag!.cycle!.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('findPendingPaths handles arrays', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        src: Resource;
        dest: Resource;
        constructor() {
          super();
          this.src = new Resource(this, 'src', { apiVersion: 'v1', kind: 'S' });
          this.dest = new Resource(this, 'dest', {
            apiVersion: 'v1',
            kind: 'D',
            items: [(this.src as unknown as Record<string, Record<string, unknown>>).status!.id],
          });
        }
      }
      const comp = new TestComp();
      let state = buildState(comp, [comp.src, comp.dest]);
      state = sequence(state);
      state = diagnose(state);

      const diag = state.diagnostics.find((d) => d.resource.includes('dest'));
      expect(diag).toBeDefined();
      expect(diag!.pendingPaths!.some((p) => p.path.includes('[0]'))).toBe(true);
    });
  });

  describe('emit (edge cases)', () => {
    it('deepClean handles arrays with Pending values', () => {
      const ctx = createContext();
      compositionStorage.run(ctx, () => {
        class TestComp extends Composition {
          r: Resource;
          constructor() {
            super();
            this.r = new Resource(this, 'cm', {
              apiVersion: 'v1',
              kind: 'ConfigMap',
              data: { items: ['a', 'b'] },
            });
          }
        }
        const comp = new TestComp();
        const state = buildState(comp, [comp.r]);
        const sequenced = sequence(state);
        const result = emit(sequenced);
        expect(result.emitted.length).toBe(1);
        expect((result.emitted[0]!.document.data as Record<string, unknown>).items).toEqual([
          'a',
          'b',
        ]);
      });
    });
  });

  describe('resolve (resolveArray and parsePath)', () => {
    it('resolves Pending inside arrays', () => {
      const ctx = createContext();
      compositionStorage.run(ctx, () => {
        class TestComp extends Composition {
          vpc: Resource;
          subnet: Resource;
          constructor() {
            super();
            this.vpc = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
            this.subnet = new Resource(this, 'subnet', {
              apiVersion: 'ec2/v1',
              kind: 'Subnet',
              // biome-ignore lint/suspicious/noExplicitAny: tests
              spec: { vpcIds: [(this.vpc as any).status.vpcId] },
            });
          }
        }
        const comp = new TestComp();
        hydrateObserved(comp.vpc, { status: { vpcId: 'vpc-resolved' } });

        const state = buildState(comp, [comp.vpc, comp.subnet]);
        resolve(state);

        const desired = getDesiredDocument(comp.subnet);
        const spec = desired.spec as Record<string, unknown>;
        expect((spec.vpcIds as unknown[])[0]).toBe('vpc-resolved');
      });
    });

    it('resolves nested object inside arrays', () => {
      const ctx = createContext();
      compositionStorage.run(ctx, () => {
        class TestComp extends Composition {
          vpc: Resource;
          subnet: Resource;
          constructor() {
            super();
            this.vpc = new Resource(this, 'vpc', { apiVersion: 'ec2/v1', kind: 'VPC' });
            this.subnet = new Resource(this, 'subnet', {
              apiVersion: 'ec2/v1',
              kind: 'Subnet',
              // biome-ignore lint/suspicious/noExplicitAny: tests
              spec: { refs: [{ id: (this.vpc as any).status.vpcId }] },
            });
          }
        }
        const comp = new TestComp();
        hydrateObserved(comp.vpc, { status: { vpcId: 'vpc-456' } });

        const state = buildState(comp, [comp.vpc, comp.subnet]);
        resolve(state);

        const desired = getDesiredDocument(comp.subnet);
        const refs = (desired.spec as Record<string, unknown>).refs as Record<string, unknown>[];
        expect(refs[0]!.id).toBe('vpc-456');
      });
    });

    it('resolves paths pointing to array values', () => {
      const ctx = createContext();
      compositionStorage.run(ctx, () => {
        class TestComp extends Composition {
          src: Resource;
          dst: Resource;
          constructor() {
            super();
            this.src = new Resource(this, 'src', { apiVersion: 'v1', kind: 'Src' });
            this.dst = new Resource(this, 'dst', {
              apiVersion: 'v1',
              kind: 'Dst',
            });
            // biome-ignore lint/suspicious/noExplicitAny: tests
            (this.dst as any).spec = { ref: (this.src as any).status.items };
          }
        }
        const comp = new TestComp();
        hydrateObserved(comp.src, { status: { items: ['first', 'second'] } });

        const state = buildState(comp, [comp.src, comp.dst]);
        resolve(state);

        const desired = getDesiredDocument(comp.dst);
        const spec = desired.spec as Record<string, unknown>;
        expect(spec.ref).toEqual(['first', 'second']);
      });
    });

    it('resolves nested arrays recursively', () => {
      const ctx = createContext();
      compositionStorage.run(ctx, () => {
        class TestComp extends Composition {
          src: Resource;
          dst: Resource;
          constructor() {
            super();
            this.src = new Resource(this, 'src', { apiVersion: 'v1', kind: 'Src' });
            this.dst = new Resource(this, 'dst', { apiVersion: 'v1', kind: 'Dst' });
          }
        }
        const comp = new TestComp();
        const srcRef = getResourceRef(comp.src);
        hydrateObserved(comp.src, { status: { id: 'resolved-id' } });

        // Manually place a nested array with Pending in desired
        const desired = getDesiredDocument(comp.dst);
        desired.matrix = [[new Pending(srcRef, 'status.id')]];

        const state = buildState(comp, [comp.src, comp.dst]);
        resolve(state);

        expect((desired.matrix as unknown[][])![0]![0]).toBe('resolved-id');
      });
    });
  });

  describe('collectResources (nested constructs)', () => {
    it('collects resources from nested construct trees via runPipeline', () => {
      const ctx = createContext();
      compositionStorage.run(ctx, () => {
        class Inner extends Construct {
          r: Resource;
          constructor(scope: Construct) {
            super(scope, 'inner');
            this.r = new Resource(this, 'nested', { apiVersion: 'v1', kind: 'Nested' });
          }
        }
        class Outer extends Composition {
          inner: Inner;
          top: Resource;
          constructor() {
            super();
            this.top = new Resource(this, 'top', { apiVersion: 'v1', kind: 'Top' });
            this.inner = new Inner(this);
          }
        }
        const comp = new Outer();
        const state = buildState(comp, [comp.top, comp.inner.r]);
        const sequenced = sequence(state);
        // Both resources should be classified as emit
        expect(sequenced.classification.size).toBe(2);
      });
    });
  });
});

describe('Pipeline: PendingTemplate (template literal support)', () => {
  it('blocks a resource with a PendingTemplate in its desired state', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () =>
      tokenRegistryStorage.run(createTokenRegistry(), () => {
        class TestComp extends Composition {
          svc: Resource;
          dm: Resource;
          constructor() {
            super();
            this.svc = new Resource(this, 'svc', {
              apiVersion: 'serving.knative.dev/v1',
              kind: 'Service',
            });
            const svcAny = this.svc as unknown as { metadata: { name: unknown } };
            this.dm = new Resource(this, 'dm', {
              apiVersion: 'serving.knative.dev/v1beta1',
              kind: 'DomainMapping',
              metadata: { name: `${svcAny.metadata.name}.example.com` },
            });
          }
        }
        const comp = new TestComp();
        const state = buildState(comp, [comp.svc, comp.dm]);
        const result = sequence(state);

        const dmRef = getResourceRef(comp.dm);
        expect(result.classification.get(dmRef.id)).toBe('blocked');
      }),
    );
  });

  it('reports each PendingTemplate slot as a pending path in diagnostics', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () =>
      tokenRegistryStorage.run(createTokenRegistry(), () => {
        class TestComp extends Composition {
          svc: Resource;
          dm: Resource;
          constructor() {
            super();
            this.svc = new Resource(this, 'svc', {
              apiVersion: 'serving.knative.dev/v1',
              kind: 'Service',
            });
            const svcAny = this.svc as unknown as { metadata: { name: unknown } };
            this.dm = new Resource(this, 'dm', {
              apiVersion: 'serving.knative.dev/v1beta1',
              kind: 'DomainMapping',
              metadata: { name: `${svcAny.metadata.name}.example.com` },
            });
          }
        }
        const comp = new TestComp();
        const state = diagnose(sequence(buildState(comp, [comp.svc, comp.dm])));

        const diag = state.diagnostics.find((d) => d.resource === getResourceRef(comp.dm).id);
        expect(diag?.reason).toBe('pending');
        expect(diag?.pendingPaths).toEqual([
          {
            path: 'metadata.name',
            waitingOn: { resource: getResourceRef(comp.svc).id, path: 'metadata.name' },
          },
        ]);
      }),
    );
  });

  describe('PendingTemplate diagnostics with dependents', () => {
    const build = () => {
      const ctx = createContext();
      return compositionStorage.run(ctx, () =>
        tokenRegistryStorage.run(createTokenRegistry(), () => {
          class TestComp extends Composition {
            a: Resource;
            b: Resource;
            c: Resource;
            constructor() {
              super();
              this.a = new Resource(this, 'a', { apiVersion: 'v1', kind: 'ConfigMap' });
              this.b = new Resource(this, 'b', { apiVersion: 'v1', kind: 'ConfigMap' });
              const a = this.a as unknown as { status: { x: unknown; y: unknown } };
              const b = this.b as unknown as { metadata: { name: unknown } };
              (this.b as unknown as { data: unknown }).data = {
                joined: `${a.status.x}-${a.status.y}`,
              };
              this.c = new Resource(this, 'c', { apiVersion: 'v1', kind: 'ConfigMap' });
              (this.c as unknown as { data: unknown }).data = { fromB: b.metadata.name };
            }
          }
          return new TestComp();
        }),
      );
    };

    it('reports only the root cause as a diagnostic but keeps waiting paths for every blocked resource', () => {
      const comp = build();
      const diagnosed = diagnose(sequence(buildState(comp, [comp.a, comp.b, comp.c])));
      const bId = getResourceRef(comp.b).id;
      const cId = getResourceRef(comp.c).id;

      // C only waits on the blocked B, so the root-cause list omits it...
      expect(diagnosed.diagnostics.some((d) => d.resource === cId)).toBe(false);
      expect(diagnosed.diagnostics.some((d) => d.resource === bId)).toBe(true);
      // ...but its waiting paths are still available for the status.
      expect(diagnosed.pendingPathsByResource?.get(cId)).toEqual([
        { path: 'data.fromB', waitingOn: { resource: bId, path: 'metadata.name' } },
      ]);
    });

    it('keeps waiting paths for a template whose slots all wait on a not-found external', () => {
      const ctx = createContext();
      const comp = compositionStorage.run(ctx, () =>
        tokenRegistryStorage.run(createTokenRegistry(), () => {
          class TestComp extends Composition {
            ext = Resource.fromExistingByName(this, 'test.io/v1', 'Project', 'missing');
            b = new Resource(this, 'b', { apiVersion: 'v1', kind: 'ConfigMap' });
            constructor() {
              super();
              const ext = this.ext as unknown as { status: { url: unknown } };
              (this.b as unknown as { data: unknown }).data = { url: `https://${ext.status.url}` };
            }
          }
          return new TestComp();
        }),
      );
      const diagnosed = diagnose(sequence(buildState(comp, [comp.ext, comp.b])));
      const bId = getResourceRef(comp.b).id;

      expect(diagnosed.diagnostics.some((d) => d.reason === 'not-found')).toBe(true);
      expect(diagnosed.diagnostics.some((d) => d.resource === bId)).toBe(false);
      expect(diagnosed.pendingPathsByResource?.get(bId)).toEqual([
        {
          path: 'data.url',
          waitingOn: { resource: getResourceRef(comp.ext).id, path: 'status.url' },
        },
      ]);
    });

    it('reports a cycle when pending values wait on each other', () => {
      const ctx = createContext();
      const comp = compositionStorage.run(ctx, () =>
        tokenRegistryStorage.run(createTokenRegistry(), () => {
          class TestComp extends Composition {
            a = new Resource(this, 'a', { apiVersion: 'v1', kind: 'ConfigMap' });
            b = new Resource(this, 'b', { apiVersion: 'v1', kind: 'ConfigMap' });
            constructor() {
              super();
              const a = this.a as unknown as { status: { x: unknown } };
              const b = this.b as unknown as { status: { y: unknown } };
              (this.a as unknown as { data: unknown }).data = { url: `https://${b.status.y}` };
              (this.b as unknown as { data: unknown }).data = { ref: a.status.x };
            }
          }
          return new TestComp();
        }),
      );
      const diagnosed = diagnose(sequence(buildState(comp, [comp.a, comp.b])));
      const aId = getResourceRef(comp.a).id;
      const bId = getResourceRef(comp.b).id;

      const cycle = diagnosed.diagnostics.filter((d) => d.reason === 'cycle');
      expect(cycle).toHaveLength(1);
      expect(cycle[0]!.cycle).toEqual([aId, bId, aId]);
    });

    it('reports only the slots of a partially resolved template that are still unobserved', () => {
      const comp = build();
      hydrateObserved(comp.a, { status: { x: 'ready' } });
      const diagnosed = diagnose(sequence(buildState(comp, [comp.a, comp.b, comp.c])));
      const bDiag = diagnosed.diagnostics.find((d) => d.resource === getResourceRef(comp.b).id);
      expect(bDiag?.pendingPaths).toEqual([
        {
          path: 'data.joined',
          waitingOn: { resource: getResourceRef(comp.a).id, path: 'status.y' },
        },
      ]);
    });
  });

  describe('Resource.isRequirementResolved', () => {
    const refKey = 'test.io/v1/Project/my-project';
    const build = (requiredResources: Map<string, Record<string, unknown>[]>) => {
      const ctx = { ...createContext(), requiredResources };
      class TestComp extends Composition {
        ext = Resource.fromExistingByName(this, 'test.io/v1', 'Project', 'my-project');
        own = new Resource(this, 'own', { apiVersion: 'v1', kind: 'ConfigMap' });
      }
      const comp = compositionStorage.run(ctx, () => new TestComp());
      // Evaluated after the construction scope has exited, as readiness checks are.
      return [comp.ext.isRequirementResolved(), comp.own.isRequirementResolved()];
    };

    it('is false before Crossplane has answered the lookup', () => {
      expect(build(new Map())[0]).toBe(false);
    });

    it('is true when the lookup was answered with no matches', () => {
      expect(build(new Map([[refKey, []]]))[0]).toBe(true);
    });

    it('is true when the lookup was answered with a match', () => {
      expect(build(new Map([[refKey, [{ metadata: { name: 'my-project' } }]]]))[0]).toBe(true);
    });

    it('is true after hydration answers a lookup that was not in the construction context', () => {
      const ctx = createContext();
      class TestComp extends Composition {
        ext = Resource.fromExistingByName(this, 'test.io/v1', 'Project', 'my-project');
      }
      const comp = compositionStorage.run(ctx, () => new TestComp());
      expect(comp.ext.isRequirementResolved()).toBe(false);
      hydrate(buildState(comp, [comp.ext], new Map(), new Map([[refKey, []]])));
      expect(comp.ext.isRequirementResolved()).toBe(true);
    });

    it('is false for non-external resources', () => {
      expect(build(new Map([[refKey, []]]))[1]).toBe(false);
    });
  });

  it('resolves a PendingTemplate when observed data is available', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () =>
      tokenRegistryStorage.run(createTokenRegistry(), () => {
        class TestComp extends Composition {
          svc: Resource;
          dm: Resource;
          constructor() {
            super();
            this.svc = new Resource(this, 'svc', {
              apiVersion: 'serving.knative.dev/v1',
              kind: 'Service',
            });
            const svcAny = this.svc as unknown as { metadata: { name: unknown } };
            this.dm = new Resource(this, 'dm', {
              apiVersion: 'serving.knative.dev/v1beta1',
              kind: 'DomainMapping',
              metadata: { name: `${svcAny.metadata.name}.example.com` },
            });
          }
        }
        const comp = new TestComp();
        hydrateObserved(comp.svc, { metadata: { name: 'my-svc-abc' } });

        const state = buildState(comp, [comp.svc, comp.dm]);
        resolve(state);

        const desired = getDesiredDocument(comp.dm);
        const meta = desired.metadata as Record<string, unknown>;
        expect(meta.name).toBe('my-svc-abc.example.com');
      }),
    );
  });

  it('resolves a PendingTemplate in an array', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () =>
      tokenRegistryStorage.run(createTokenRegistry(), () => {
        class TestComp extends Composition {
          svc: Resource;
          r: Resource;
          constructor() {
            super();
            this.svc = new Resource(this, 'svc', { apiVersion: 'v1', kind: 'Svc' });
            const svcAny = this.svc as unknown as { metadata: { name: unknown } };
            this.r = new Resource(this, 'r', {
              apiVersion: 'v1',
              kind: 'R',
              hosts: [`${svcAny.metadata.name}.cluster.local`],
            });
          }
        }
        const comp = new TestComp();
        hydrateObserved(comp.svc, { metadata: { name: 'my-service' } });

        const state = buildState(comp, [comp.svc, comp.r]);
        resolve(state);

        const desired = getDesiredDocument(comp.r);
        expect((desired.hosts as string[])[0]).toBe('my-service.cluster.local');
      }),
    );
  });

  it('leaves PendingTemplate in place when source resource is not found', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () =>
      tokenRegistryStorage.run(createTokenRegistry(), () => {
        class TestComp extends Composition {
          svc: Resource;
          dm: Resource;
          constructor() {
            super();
            this.svc = new Resource(this, 'svc', {
              apiVersion: 'serving.knative.dev/v1',
              kind: 'Service',
            });
            const svcAny = this.svc as unknown as { metadata: { name: unknown } };
            this.dm = new Resource(this, 'dm', {
              apiVersion: 'serving.knative.dev/v1beta1',
              kind: 'DomainMapping',
              metadata: { name: `${svcAny.metadata.name}.example.com` },
            });
          }
        }
        const comp = new TestComp();
        // No observed data — PendingTemplate should remain in desired

        const state = buildState(comp, [comp.svc, comp.dm]);
        resolve(state);

        const desired = getDesiredDocument(comp.dm);
        const meta = desired.metadata as Record<string, unknown>;
        expect(PendingTemplate.is(meta.name)).toBe(true);
      }),
    );
  });

  it('full pipeline: template literal resolves end-to-end', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () =>
      tokenRegistryStorage.run(createTokenRegistry(), () => {
        class TestComp extends Composition {
          svc: Resource;
          dm: Resource;
          constructor() {
            super();
            this.svc = new Resource(this, 'svc', {
              apiVersion: 'serving.knative.dev/v1',
              kind: 'Service',
            });
            const svcAny = this.svc as unknown as { metadata: { name: unknown } };
            this.dm = new Resource(this, 'dm', {
              apiVersion: 'serving.knative.dev/v1beta1',
              kind: 'DomainMapping',
              metadata: { name: `${svcAny.metadata.name}.example.com` },
              spec: { ref: { name: svcAny.metadata.name, kind: 'Service' } },
            });
          }
        }
        const comp = new TestComp();
        const result = runPipeline({
          composition: comp,
          observedComposed: new Map([[comp.svc.node.path, { metadata: { name: 'my-svc-xyz' } }]]),
          observedRequired: new Map(),
        });

        expect(result.emitted.find((e) => e.name === 'svc')).toBeDefined();
        const dm = result.emitted.find((e) => e.name === 'dm');
        expect(dm).toBeDefined();
        expect((dm!.document.metadata as Record<string, unknown>).name).toBe(
          'my-svc-xyz.example.com',
        );
        expect((dm!.document.spec as Record<string, Record<string, unknown>>).ref!.name).toBe(
          'my-svc-xyz',
        );
        expect(result.diagnostics).toHaveLength(0);
      }),
    );
  });

  it('emit throws if a PendingTemplate somehow reaches the emit phase', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        r: Resource;
        constructor() {
          super();
          this.r = new Resource(this, 'cm', { apiVersion: 'v1', kind: 'ConfigMap' });
        }
      }
      const comp = new TestComp();
      // Manually inject a PendingTemplate into the desired document
      const desired = getDesiredDocument(comp.r);
      desired.name = new PendingTemplate(['a-', '-b'], [{ source: { id: 'other' }, path: 'x' }]);

      // Classify it as 'emit' directly to bypass the sequence guard
      const state = buildState(comp, [comp.r]);
      state.classification.set(getResourceRef(comp.r).id, 'emit');

      expect(() => emit(state)).toThrow('PendingTemplate reached emit phase');
    });
  });
});

describe('Pipeline: explicit construct dependencies (node.addDependency)', () => {
  function readyConfigMap(name: string): Record<string, unknown> {
    return {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name },
      status: {
        conditions: [
          { type: 'Ready', status: 'True' },
          { type: 'Synced', status: 'True' },
        ],
      },
    };
  }

  it('blocks dependent Resource until target is Ready', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        a: Resource;
        b: Resource;
        constructor() {
          super();
          this.a = new Resource(this, 'a', { apiVersion: 'v1', kind: 'ConfigMap' });
          this.b = new Resource(this, 'b', { apiVersion: 'v1', kind: 'ConfigMap' });
          this.b.node.addDependency(this.a);
        }
      }
      const comp = new TestComp();
      linkConstructDependencies(comp);

      // Target not yet observed → dependent must be blocked
      let state = buildState(comp, [comp.a, comp.b]);
      state = sequence(state);
      expect(state.classification.get(getResourceRef(comp.a).id)).toBe('emit');
      expect(state.classification.get(getResourceRef(comp.b).id)).toBe('blocked');
      expect(state.dependencyBlocks?.get(getResourceRef(comp.b).id)).toEqual([
        getResourceRef(comp.a).id,
      ]);

      // Once target is observed AND Ready, dependent unblocks
      const observed = new Map<string, Record<string, unknown>>([
        [getResourceRef(comp.a).id, readyConfigMap('a')],
      ]);
      let state2 = buildState(comp, [comp.a, comp.b], observed);
      state2 = sequence(state2);
      expect(state2.classification.get(getResourceRef(comp.b).id)).toBe('emit');
    });
  });

  it('stays blocked when target is observed but not Ready', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        a: Resource;
        b: Resource;
        constructor() {
          super();
          this.a = new Resource(this, 'a', { apiVersion: 'v1', kind: 'ConfigMap' });
          this.b = new Resource(this, 'b', { apiVersion: 'v1', kind: 'ConfigMap' });
          this.b.node.addDependency(this.a);
        }
      }
      const comp = new TestComp();
      linkConstructDependencies(comp);

      const observed = new Map<string, Record<string, unknown>>([
        [
          getResourceRef(comp.a).id,
          {
            apiVersion: 'v1',
            kind: 'ConfigMap',
            metadata: { name: 'a' },
            status: { conditions: [{ type: 'Ready', status: 'False' }] },
          },
        ],
      ]);
      let state = buildState(comp, [comp.a, comp.b], observed);
      state = sequence(state);
      expect(state.classification.get(getResourceRef(comp.b).id)).toBe('blocked');
    });
  });

  it('fans out parent-level addDependency to all leaf Resources', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class Group extends Construct {
        r: Resource;
        constructor(scope: Construct, id: string) {
          super(scope, id);
          this.r = new Resource(this, 'cm', { apiVersion: 'v1', kind: 'ConfigMap' });
        }
      }
      class TestComp extends Composition {
        db: Group;
        svc: Group;
        constructor() {
          super();
          this.db = new Group(this, 'db');
          this.svc = new Group(this, 'svc');
          this.svc.node.addDependency(this.db);
        }
      }
      const comp = new TestComp();
      linkConstructDependencies(comp);

      let state = buildState(comp, [comp.db.r, comp.svc.r]);
      state = sequence(state);
      expect(state.classification.get(getResourceRef(comp.svc.r).id)).toBe('blocked');
      expect(state.dependencyBlocks?.get(getResourceRef(comp.svc.r).id)).toEqual([
        getResourceRef(comp.db.r).id,
      ]);

      const observed = new Map<string, Record<string, unknown>>([
        [getResourceRef(comp.db.r).id, readyConfigMap('db')],
      ]);
      let state2 = buildState(comp, [comp.db.r, comp.svc.r], observed);
      state2 = sequence(state2);
      expect(state2.classification.get(getResourceRef(comp.svc.r).id)).toBe('emit');
    });
  });

  it('blocks on external dependency target that has not been observed', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        ext: Resource;
        r: Resource;
        constructor() {
          super();
          this.ext = Resource.fromExistingByName(this, 'v1', 'Secret', 'creds');
          this.r = new Resource(this, 'r', { apiVersion: 'v1', kind: 'ConfigMap' });
          this.r.node.addDependency(this.ext);
        }
      }
      const comp = new TestComp();
      linkConstructDependencies(comp);

      let state = buildState(comp, [comp.ext, comp.r]);
      state = sequence(state);
      expect(state.classification.get(getResourceRef(comp.r).id)).toBe('blocked');
    });
  });

  it('emits a `dependency` diagnostic for blocked dependents', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        a: Resource;
        b: Resource;
        constructor() {
          super();
          this.a = new Resource(this, 'a', { apiVersion: 'v1', kind: 'ConfigMap' });
          this.b = new Resource(this, 'b', { apiVersion: 'v1', kind: 'ConfigMap' });
          this.b.node.addDependency(this.a);
        }
      }
      const comp = new TestComp();
      linkConstructDependencies(comp);

      let state = buildState(comp, [comp.a, comp.b]);
      state = sequence(state);
      state = diagnose(state);

      const diag = state.diagnostics.find((d) => d.reason === 'dependency');
      expect(diag).toBeDefined();
      expect(diag!.resource).toBe(getResourceRef(comp.b).id);
      expect(diag!.waitingOn).toEqual([getResourceRef(comp.a).id]);
    });
  });

  it('does nothing when constructs have no addDependency calls', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        r: Resource;
        constructor() {
          super();
          this.r = new Resource(this, 'cm', { apiVersion: 'v1', kind: 'ConfigMap' });
        }
      }
      const comp = new TestComp();
      linkConstructDependencies(comp);
      expect(comp.graph.getDependencies(getResourceRef(comp.r).id).size).toBe(0);
    });
  });
});

describe('Pipeline: PendingMerge (clone-and-override)', () => {
  class MergeComp extends Composition {
    b: Resource;
    a: Resource;
    constructor() {
      super();
      this.b = new Resource(this, 'b', { apiVersion: 'v1', kind: 'B' });
      this.a = new Resource(this, 'a', { apiVersion: 'v1', kind: 'A' });
      // biome-ignore lint/suspicious/noExplicitAny: deep proxy chaining in tests
      const bAny = this.b as any;
      // biome-ignore lint/suspicious/noExplicitAny: deep proxy chaining in tests
      const aAny = this.a as any;
      // Reference b's spec.foo, then override several fields on top of it.
      aAny.spec.foo = bAny.spec.foo;
      aAny.spec.foo.bar = 'override';
      // Reading the now-PendingMerge node again and writing more overrides,
      // including a nested object that deep-merges with the base.
      aAny.spec.foo.baz = 'second';
      aAny.spec.foo.nested.deep = 'n';
    }
  }

  it('stores a PendingMerge when a child is written into a referenced node', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      const comp = new MergeComp();
      const foo = (getDesiredDocument(comp.a).spec as Record<string, unknown>).foo;
      expect(PendingMerge.is(foo)).toBe(true);
    });
  });

  it('a third resource reading an overridden node references the overriding resource', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class ChainComp extends Composition {
        a: Resource;
        b: Resource;
        c: Resource;
        constructor() {
          super();
          this.a = new Resource(this, 'a', { apiVersion: 'v1', kind: 'A' });
          this.b = new Resource(this, 'b', { apiVersion: 'v1', kind: 'B' });
          this.c = new Resource(this, 'c', { apiVersion: 'v1', kind: 'C' });
          // biome-ignore lint/suspicious/noExplicitAny: deep proxy chaining in tests
          const aAny = this.a as any;
          // biome-ignore lint/suspicious/noExplicitAny: deep proxy chaining in tests
          const bAny = this.b as any;
          // biome-ignore lint/suspicious/noExplicitAny: deep proxy chaining in tests
          const cAny = this.c as any;
          // b references a.spec.foo and overrides a child field.
          bAny.spec.foo = aAny.spec.foo;
          bAny.spec.foo.bar = 'override';
          // c reads b's overridden node, and separately reads the override field.
          cAny.spec.fromB = bAny.spec.foo;
          cAny.spec.justBar = bAny.spec.foo.bar;
        }
      }
      const comp = new ChainComp();
      const cSpec = getDesiredDocument(comp.c).spec as Record<string, unknown>;

      // Reading the concrete override field inlines its value directly.
      expect(cSpec.justBar).toBe('override');

      // Reading the whole node references B (the overriding resource), so C sees
      // B's merged value once observed — NOT A's base (which would drop the override).
      expect(Pending.is(cSpec.fromB)).toBe(true);
      expect((cSpec.fromB as Pending).source.id).toBe(getResourceRef(comp.b).id);
      expect((cSpec.fromB as Pending).path).toBe('spec.foo');

      // End-to-end: once A is observed, B's node merges; once B is observed with
      // that merged value, C resolves to it (base + override).
      hydrateObserved(comp.a, { spec: { foo: { bar: 'base', keepMe: 1 } } });
      resolve(buildState(comp, [comp.a, comp.b, comp.c]));
      expect((getDesiredDocument(comp.b).spec as Record<string, unknown>).foo).toEqual({
        bar: 'override',
        keepMe: 1,
      });

      hydrateObserved(comp.b, { spec: { foo: { bar: 'override', keepMe: 1 } } });
      resolve(buildState(comp, [comp.a, comp.b, comp.c]));
      expect((getDesiredDocument(comp.c).spec as Record<string, unknown>).fromB).toEqual({
        bar: 'override',
        keepMe: 1,
      });
    });
  });

  it('collapses a pure alias chain (no overrides) so C depends directly on A', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class AliasChainComp extends Composition {
        a: Resource;
        b: Resource;
        c: Resource;
        constructor() {
          super();
          this.a = new Resource(this, 'a', { apiVersion: 'v1', kind: 'A' });
          this.b = new Resource(this, 'b', { apiVersion: 'v1', kind: 'B' });
          this.c = new Resource(this, 'c', { apiVersion: 'v1', kind: 'C' });
          // biome-ignore lint/suspicious/noExplicitAny: deep proxy chaining in tests
          const aAny = this.a as any;
          // biome-ignore lint/suspicious/noExplicitAny: deep proxy chaining in tests
          const bAny = this.b as any;
          // biome-ignore lint/suspicious/noExplicitAny: deep proxy chaining in tests
          const cAny = this.c as any;
          // Pure alias chain, no overrides anywhere.
          bAny.spec.foo = aAny.spec.foo;
          cAny.spec.foo = bAny.spec.foo;
        }
      }
      const comp = new AliasChainComp();

      const bFoo = (getDesiredDocument(comp.b).spec as Record<string, unknown>).foo;
      const cFoo = (getDesiredDocument(comp.c).spec as Record<string, unknown>).foo;

      // B references A directly.
      expect((bFoo as Pending).source.id).toBe(getResourceRef(comp.a).id);
      // C also references A directly (the alias chain is collapsed — NOT via B).
      expect((cFoo as Pending).source.id).toBe(getResourceRef(comp.a).id);
      expect((cFoo as Pending).path).toBe('spec.foo');

      // An A→C dependency edge is recorded (unlike the raw-copy behavior, which
      // only carried the marker without an explicit edge).
      expect(
        comp.collector.edges.some(
          (e) => e.from.id === getResourceRef(comp.a).id && e.to.id === getResourceRef(comp.c).id,
        ),
      ).toBe(true);

      // Resolving A once satisfies the entire chain: C resolves without B observed.
      hydrateObserved(comp.a, { spec: { foo: { region: 'us-east-1' } } });
      resolve(buildState(comp, [comp.a, comp.b, comp.c]));
      expect((getDesiredDocument(comp.c).spec as Record<string, unknown>).foo).toEqual({
        region: 'us-east-1',
      });
    });
  });

  it('captures references at assignment time: an override added after C reads does not reach C', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class OrderComp extends Composition {
        a: Resource;
        b: Resource;
        c: Resource;
        constructor() {
          super();
          this.a = new Resource(this, 'a', { apiVersion: 'v1', kind: 'A' });
          this.b = new Resource(this, 'b', { apiVersion: 'v1', kind: 'B' });
          this.c = new Resource(this, 'c', { apiVersion: 'v1', kind: 'C' });
          // biome-ignore lint/suspicious/noExplicitAny: deep proxy chaining in tests
          const aAny = this.a as any;
          // biome-ignore lint/suspicious/noExplicitAny: deep proxy chaining in tests
          const bAny = this.b as any;
          // biome-ignore lint/suspicious/noExplicitAny: deep proxy chaining in tests
          const cAny = this.c as any;
          bAny.spec.foo = aAny.spec.foo; // B aliases A
          cAny.spec.foo = bAny.spec.foo; // C snapshots B (a pure alias of A)
          bAny.spec.foo.bar = 'baz'; // B adds an override AFTER C captured it
        }
      }
      const comp = new OrderComp();

      // B's node became a PendingMerge over A with the local override.
      const bFoo = (getDesiredDocument(comp.b).spec as Record<string, unknown>).foo;
      expect(PendingMerge.is(bFoo)).toBe(true);
      expect((bFoo as PendingMerge).source.id).toBe(getResourceRef(comp.a).id);

      // C captured a plain alias to A *before* the override — it is unaffected.
      const cFoo = (getDesiredDocument(comp.c).spec as Record<string, unknown>).foo;
      expect(Pending.is(cFoo)).toBe(true);
      expect((cFoo as Pending).source.id).toBe(getResourceRef(comp.a).id);

      // On resolve, B gets base + override; C gets only A's base (no `bar`).
      hydrateObserved(comp.a, { spec: { foo: { region: 'eu-west-1' } } });
      resolve(buildState(comp, [comp.a, comp.b, comp.c]));
      expect((getDesiredDocument(comp.b).spec as Record<string, unknown>).foo).toEqual({
        region: 'eu-west-1',
        bar: 'baz',
      });
      expect((getDesiredDocument(comp.c).spec as Record<string, unknown>).foo).toEqual({
        region: 'eu-west-1',
      });
    });
  });

  it('merges local overrides onto a resolved object base (overrides win)', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      const comp = new MergeComp();
      hydrateObserved(comp.b, {
        spec: { foo: { bar: 'base', baz: 'keep', nested: { a: 1 } } },
      });
      const state = buildState(comp, [comp.b, comp.a]);
      resolve(state);
      const foo = (getDesiredDocument(comp.a).spec as Record<string, unknown>).foo;
      expect(foo).toEqual({ bar: 'override', baz: 'second', nested: { a: 1, deep: 'n' } });
    });
  });

  it('throws at resolve time when the base resolves to a primitive', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      const comp = new MergeComp();
      hydrateObserved(comp.b, { spec: { foo: 'scalar' } });
      const state = buildState(comp, [comp.b, comp.a]);
      expect(() => resolve(state)).toThrow(/Cannot merge fields into 'spec\.foo'/);
    });
  });

  it('leaves the PendingMerge in place and blocks the resource when the base is unobserved', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      const comp = new MergeComp();
      const state = buildState(comp, [comp.b, comp.a]);
      resolve(state);

      // Base never observed → node stays a PendingMerge.
      const foo = (getDesiredDocument(comp.a).spec as Record<string, unknown>).foo;
      expect(PendingMerge.is(foo)).toBe(true);

      const sequenced = sequence(state);
      expect(sequenced.classification.get(getResourceRef(comp.a).id)).toBe('blocked');

      const diagnosed = diagnose(sequenced);
      const pending = diagnosed.diagnostics.find(
        (d) => d.resource === getResourceRef(comp.a).id && d.reason === 'pending',
      );
      expect(pending?.pendingPaths?.[0]?.waitingOn).toEqual({
        resource: getResourceRef(comp.b).id,
        path: 'spec.foo',
      });
    });
  });

  it('does not report an already-observed override reference as a wait when the base is unobserved', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class SelfRefComp extends Composition {
        b = new Resource(this, 'b', { apiVersion: 'v1', kind: 'B' });
        a = new Resource(this, 'a', { apiVersion: 'v1', kind: 'A' });
        constructor() {
          super();
          // biome-ignore lint/suspicious/noExplicitAny: deep proxy chaining in tests
          const bAny = this.b as any;
          // biome-ignore lint/suspicious/noExplicitAny: deep proxy chaining in tests
          const aAny = this.a as any;
          aAny.spec.foo = bAny.spec.foo;
          // An override that reads a's own (already observed) status.
          aAny.spec.foo.owner = aAny.status.id;
        }
      }
      const comp = new SelfRefComp();
      hydrateObserved(comp.a, { status: { id: 'abc' } });
      const state = buildState(comp, [comp.b, comp.a]);
      resolve(state);

      const diagnosed = diagnose(sequence(state));
      const aId = getResourceRef(comp.a).id;
      expect(diagnosed.diagnostics.some((d) => d.reason === 'cycle')).toBe(false);
      expect(diagnosed.pendingPathsByResource?.get(aId)?.map((p) => p.waitingOn)).toEqual([
        { resource: getResourceRef(comp.b).id, path: 'spec.foo' },
      ]);
    });
  });

  it('resolves a PendingMerge nested inside an array', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        b: Resource;
        a: Resource;
        constructor() {
          super();
          this.b = new Resource(this, 'b', { apiVersion: 'v1', kind: 'B' });
          this.a = new Resource(this, 'a', { apiVersion: 'v1', kind: 'A' });
        }
      }
      const comp = new TestComp();
      // Inject a PendingMerge inside an array in a's desired document.
      getDesiredDocument(comp.a).items = [
        new PendingMerge(getResourceRef(comp.b), 'spec.foo', { bar: 'override' }),
      ];
      hydrateObserved(comp.b, { spec: { foo: { bar: 'base', baz: 'keep' } } });

      const state = buildState(comp, [comp.b, comp.a]);
      resolve(state);
      expect(getDesiredDocument(comp.a).items).toEqual([{ bar: 'override', baz: 'keep' }]);
    });
  });

  it('emit throws if a PendingMerge somehow reaches the emit phase', () => {
    const ctx = createContext();
    compositionStorage.run(ctx, () => {
      class TestComp extends Composition {
        r: Resource;
        constructor() {
          super();
          this.r = new Resource(this, 'cm', { apiVersion: 'v1', kind: 'ConfigMap' });
        }
      }
      const comp = new TestComp();
      const desired = getDesiredDocument(comp.r);
      desired.spec = new PendingMerge({ id: 'other' }, 'spec.foo', { bar: 'x' });

      const state = buildState(comp, [comp.r]);
      state.classification.set(getResourceRef(comp.r).id, 'emit');

      expect(() => emit(state)).toThrow('PendingMerge reached emit phase');
    });
  });
});
