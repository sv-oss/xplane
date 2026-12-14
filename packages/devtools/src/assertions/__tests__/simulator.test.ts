import type { CompositionContext } from '@xplane/core';
import {
  Composition,
  Construct,
  compositionStorage,
  DependencyGraph,
  EdgeCollector,
  Resource,
} from '@xplane/core';
import { describe, expect, it } from 'vitest';
import { Simulator } from '../index.js';

class VPCSubnetComposition extends Composition {
  constructor() {
    super();
    const vpc = new Resource(this, 'vpc', {
      apiVersion: 'ec2.aws.crossplane.io/v1beta1',
      kind: 'VPC',
      metadata: { name: 'my-vpc' },
      spec: { forProvider: { region: 'us-east-1', cidrBlock: '10.0.0.0/16' } },
    });

    const subnet = new Resource(this, 'subnet', {
      apiVersion: 'ec2.aws.crossplane.io/v1beta1',
      kind: 'Subnet',
      metadata: { name: 'my-subnet' },
      spec: { forProvider: { region: 'us-east-1', cidrBlock: '10.0.1.0/24' } },
    });

    // biome-ignore lint/suspicious/noExplicitAny: Resource proxy allows deep chaining at runtime
    (subnet as any).spec.forProvider.vpcId = (vpc as any).status.atProvider.vpcId;
  }
}

/** Subnet wrapped in a construct whose child uses the hidden `Default` id. */
class SubnetUnit extends Construct {
  readonly resource: Resource;
  constructor(scope: Construct, id: string) {
    super(scope, id);
    this.resource = new Resource(this, 'Default', {
      apiVersion: 'ec2.aws.crossplane.io/v1beta1',
      kind: 'Subnet',
      metadata: { name: 'my-subnet' },
      spec: { forProvider: { region: 'us-east-1', cidrBlock: '10.0.1.0/24' } },
    });
  }
}

class WrappedSubnetComposition extends Composition {
  constructor() {
    super();
    const vpc = new Resource(this, 'vpc', {
      apiVersion: 'ec2.aws.crossplane.io/v1beta1',
      kind: 'VPC',
      metadata: { name: 'my-vpc' },
      spec: { forProvider: { region: 'us-east-1', cidrBlock: '10.0.0.0/16' } },
    });
    const subnet = new SubnetUnit(this, 'subnet');
    // biome-ignore lint/suspicious/noExplicitAny: Resource proxy allows deep chaining at runtime
    (subnet.resource as any).spec.forProvider.vpcId = (vpc as any).status.atProvider.vpcId;
  }
}

describe('Simulator.synthesize', () => {
  it('creates a simulator instance', () => {
    const sim = Simulator.synthesize(VPCSubnetComposition);
    expect(sim).toBeInstanceOf(Simulator);
  });
});

describe('Simulator.run', () => {
  it('simulates teardown without readiness or missing-external diagnostics', () => {
    class Deleting extends Composition {
      constructor() {
        super();
        const database = new Resource(this, 'database', { apiVersion: 'v1', kind: 'ConfigMap' });
        const app = new Resource(this, 'app', { apiVersion: 'v1', kind: 'ConfigMap' });
        if (app.getObserved('metadata.deletionTimestamp')) app.node.addDependency(database);
        app.node.addDependency(Resource.fromExistingByName(this, 'v1', 'Secret', 'credentials'));
      }
    }
    const options = { xr: { metadata: { deletionTimestamp: '2026-12-11T00:00:00Z' } } };
    const database = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'database' } };
    const result = Simulator.synthesize(Deleting, options)
      .withObserved([
        database,
        {
          apiVersion: 'v1',
          kind: 'ConfigMap',
          metadata: { name: 'app', deletionTimestamp: '2026-12-11T00:01:00Z' },
        },
      ])
      .run();
    result.emitted.resourceCountIs('v1', 'ConfigMap', 1);
    result.emitted.hasResourceMetadata('v1', 'ConfigMap', { name: 'database' });
    result.blocked.resourceCountIs('v1', 'ConfigMap', 0);
    expect(result.conditions).toEqual([]);
    expect(result.isReady('database')).toBe(false);

    const next = Simulator.synthesize(Deleting, options).withObserved([database]).run();
    next.emitted.resourceCountIs('v1', 'ConfigMap', 0);
    expect(next.conditions).toEqual([]);
  });

  it('blocks resources with unresolved dependencies', () => {
    const result = Simulator.synthesize(VPCSubnetComposition).withObserved([]).run();

    // VPC has no deps — emitted. Subnet depends on VPC — blocked.
    result.emitted.resourceCountIs('ec2.aws.crossplane.io/v1beta1', 'VPC', 1);
    // Blocked resources not in emitted
    result.emitted.resourceCountIs('ec2.aws.crossplane.io/v1beta1', 'Subnet', 0);
  });

  it('marks a Default-wrapped resource as blocked', () => {
    const result = Simulator.synthesize(WrappedSubnetComposition).withObserved([]).run();

    // The wrapped Subnet (logical id `Composition/subnet`) depends on VPC and
    // has no observed data, so it is blocked. Classification is keyed by the
    // logical id, so the simulator must look it up by that id, not node.path.
    result.blocked.resourceCountIs('ec2.aws.crossplane.io/v1beta1', 'Subnet', 1);
    result.emitted.resourceCountIs('ec2.aws.crossplane.io/v1beta1', 'Subnet', 0);
  });

  it('emits resources when dependencies are satisfied', () => {
    const result = Simulator.synthesize(VPCSubnetComposition)
      .withObserved([
        {
          apiVersion: 'ec2.aws.crossplane.io/v1beta1',
          kind: 'VPC',
          metadata: { name: 'vpc' },
          status: { atProvider: { vpcId: 'vpc-123' } },
        },
      ])
      .run();

    result.emitted.resourceCountIs('ec2.aws.crossplane.io/v1beta1', 'VPC', 1);
    result.emitted.resourceCountIs('ec2.aws.crossplane.io/v1beta1', 'Subnet', 1);

    // Verify the resolved value was injected
    result.emitted.hasResourceSpec('ec2.aws.crossplane.io/v1beta1', 'Subnet', {
      forProvider: { vpcId: 'vpc-123' },
    });
  });

  it('injects XR data via synthesize options', () => {
    class XRComposition extends Composition {
      constructor() {
        super();
        new Resource(this, 'vpc', {
          apiVersion: 'ec2.aws.crossplane.io/v1beta1',
          kind: 'VPC',
          spec: {
            forProvider: {
              region: (this.xr as unknown as { spec: { region: string } }).spec.region,
            },
          },
        });
      }
    }

    const result = Simulator.synthesize(XRComposition, {
      xr: { spec: { region: 'eu-west-1' } },
    })
      .withObserved([])
      .run();

    result.emitted.hasResourceSpec('ec2.aws.crossplane.io/v1beta1', 'VPC', {
      forProvider: { region: 'eu-west-1' },
    });
  });
});

describe('Simulator.fromComposition', () => {
  it('accepts a pre-built composition instance', () => {
    const graph = new DependencyGraph();
    const collector = new EdgeCollector();
    const ctx: CompositionContext = {
      xr: { spec: {}, status: {} },
      pipelineContext: new Map(),
      requiredResources: new Map(),
      observedComposed: new Map(),
      graph,
      collector,
    };
    const comp = compositionStorage.run(ctx, () => new VPCSubnetComposition());
    const sim = Simulator.fromComposition(comp);
    const result = sim.withObserved([]).run();

    result.emitted.resourceCountIs('ec2.aws.crossplane.io/v1beta1', 'VPC', 1);
  });
});

describe('Simulator withExisting (label selectors)', () => {
  it('resolves a label-selected resource when provided as a single doc', () => {
    class LabelComp extends Composition {
      constructor() {
        super();
        const cfg = Resource.fromExistingByLabels(this, 'v1', 'ConfigMap', {
          env: 'prod',
          project: 'acme',
        });
        new Resource(this, 'out', {
          apiVersion: 'v1',
          kind: 'ConfigMap',
          // biome-ignore lint/suspicious/noExplicitAny: proxy chaining in test
          data: { key: (cfg as any).data.myKey },
        });
      }
    }
    const result = Simulator.synthesize(LabelComp)
      .withExisting({
        'v1/ConfigMap?env=prod,project=acme': {
          apiVersion: 'v1',
          kind: 'ConfigMap',
          data: { myKey: 'hello-from-label' },
        },
      })
      .withObserved([])
      .run();
    result.emitted.hasResource('v1', 'ConfigMap', { data: { key: 'hello-from-label' } });
  });

  it('normalises a single-doc withExisting value to an array internally', () => {
    class Comp extends Composition {
      constructor() {
        super();
        Resource.fromExistingByName(this, 'v1', 'Secret', 'my-secret');
      }
    }
    // Single-doc format must still work after normalisation
    const result = Simulator.synthesize(Comp)
      .withExisting({
        'v1/Secret/my-secret': {
          apiVersion: 'v1',
          kind: 'Secret',
          data: { pw: 'abc' },
        },
      })
      .withObserved([])
      .run();
    // The external resource is present and its missing-resource condition should be absent
    expect(result.conditions.filter((c) => c.reason === 'MissingRequiredResource')).toHaveLength(0);
  });
});
