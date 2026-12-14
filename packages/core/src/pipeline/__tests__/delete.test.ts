import { Construct } from 'constructs';
import { describe, expect, it } from 'vitest';
import type { CompositionInput } from '../../contract.js';
import { Composition } from '../../core/composition.js';
import { Resource } from '../../core/resource.js';
import { runComposition } from '../../run.js';
import {
  SYNTHETIC_ANNOTATION_KEY,
  SYNTHETIC_USAGE_VALUE,
  USAGE_API_VERSION,
} from '../../usage/options.js';

class Component extends Resource {
  declare status: { id: string };
  declare spec: { parent?: string };
}

function component(scope: Construct, id: string): Component {
  return new Component(scope, id, {
    apiVersion: 'test.io/v1',
    kind: 'Component',
    spec: { parent: 'new-desired-value' },
  });
}

function observed(
  name: string,
  metadata: { namespace?: string; deletionTimestamp?: string } = {},
): CompositionInput['xr'] {
  return {
    apiVersion: 'test.io/v1',
    kind: 'Component',
    metadata: {
      name,
      uid: `uid-${name}`,
      resourceVersion: '123',
      managedFields: [],
      ownerReferences: [],
      ...metadata,
    },
    spec: { parent: 'original-value' },
    status: { id: `${name}-id`, conditions: [{ type: 'Ready', status: 'False' }] },
  };
}

function input(observedComposed: CompositionInput['observedComposed'] = {}): CompositionInput {
  return {
    xr: { metadata: { deletionTimestamp: '2026-12-11T00:00:00Z' }, spec: {}, status: {} },
    observedComposed,
    observedRequired: {},
    pipelineContext: {},
  };
}

class Chain extends Composition {
  constructor() {
    super();
    const network = component(this, 'network');
    const database = component(this, 'database');
    const app = component(this, 'app');
    database.spec.parent = network.status.id;
    app.node.addDependency(database);
    this.xr.status.endpoint = app.status.id;
  }
}

function usage(namespace?: string): CompositionInput['xr'] {
  return {
    apiVersion: USAGE_API_VERSION,
    kind: namespace ? 'Usage' : 'ClusterUsage',
    metadata: {
      name: 'app-uses-database',
      ...(namespace ? { namespace } : {}),
      annotations: { [SYNTHETIC_ANNOTATION_KEY]: SYNTHETIC_USAGE_VALUE },
    },
    spec: {
      by: { apiVersion: 'test.io/v1', kind: 'Component', resourceRef: { name: 'app' } },
      of: { apiVersion: 'test.io/v1', kind: 'Component', resourceRef: { name: 'database' } },
    },
  };
}

describe('XR deletion', () => {
  it('deletes a mixed implicit/explicit chain only after each dependent disappears', () => {
    const documents = {
      'Composition/network': observed('network'),
      'Composition/database': observed('database'),
      'Composition/app': observed('app'),
    };
    const first = runComposition(Chain, input(documents));
    expect(first.resources.map((r) => r.nodePath).sort()).toEqual(['database', 'network']);
    expect(first.deletion?.removeResources).toEqual(['app']);
    expect(first.resources.every((r) => r.preserved && !r.ready)).toBe(true);
    expect(first.diagnostics).toEqual([]);
    expect(first.blockedResources).toEqual([]);
    expect(first.externalResources).toEqual([]);
    expect(first.xrStatus).toEqual({});

    documents['Composition/app'] = observed('app', { deletionTimestamp: '2026-12-11T00:01:00Z' });
    expect(runComposition(Chain, input(documents)).deletion?.removeResources).toEqual(['app']);

    const second = runComposition(
      Chain,
      input({
        'Composition/network': documents['Composition/network'],
        'Composition/database': documents['Composition/database'],
      }),
    );
    expect(second.resources.map((r) => r.nodePath)).toEqual(['network']);
    expect(second.deletion?.removeResources).toEqual(['database', 'app']);

    const third = runComposition(Chain, input({ 'Composition/network': observed('network') }));
    expect(third.resources).toEqual([]);
    expect(third.deletion?.removeResources).toEqual(['network', 'database', 'app']);
    expect(runComposition(Chain, input()).resources).toEqual([]);
  });

  it('retains the observed document without server metadata or constructor changes', () => {
    const network = observed('network');
    const result = runComposition(
      Chain,
      input({
        'Composition/network': network,
        'Composition/app': observed('app'),
      }),
    );
    expect(result.resources).toHaveLength(1);
    expect(result.resources[0]?.document).toEqual({
      apiVersion: 'test.io/v1',
      kind: 'Component',
      metadata: { name: 'network' },
      spec: { parent: 'original-value' },
    });
    expect(network.metadata).toHaveProperty('uid', 'uid-network');
    expect(network.status).toBeDefined();
  });

  it('advances independent branches while shared dependencies wait for all dependents', () => {
    class Branches extends Composition {
      constructor() {
        super();
        const shared = component(this, 'shared');
        const slow = component(this, 'slow');
        slow.node.addDependency(shared);
        const fast = component(this, 'fast');
        fast.node.addDependency(shared);
        const client = component(this, 'client');
        client.node.addDependency(fast);
        component(this, 'independent');
      }
    }
    const result = runComposition(
      Branches,
      input({
        'Composition/shared': observed('shared'),
        'Composition/slow': observed('slow', { deletionTimestamp: '2026-12-11T00:01:00Z' }),
        'Composition/fast': observed('fast'),
        'Composition/independent': observed('independent'),
      }),
    );
    expect(result.resources.map((r) => r.nodePath)).toEqual(['shared']);
    expect(result.deletion?.removeResources).toEqual(['slow', 'fast', 'client', 'independent']);
  });

  it('does not re-desire externally terminating dependencies or recreate absent ones', () => {
    const result = runComposition(
      Chain,
      input({
        'Composition/network': observed('network', { deletionTimestamp: '2026-12-11T00:01:00Z' }),
        'Composition/app': observed('app'),
      }),
    );
    expect(result.resources).toEqual([]);
    expect(result.deletion?.removeResources).toEqual(['network', 'database', 'app']);
  });

  it('normalizes Default paths and construct dependencies with a missing external lookup', () => {
    class Wrapped extends Composition {
      constructor() {
        super();
        const group = new Construct(this, 'group');
        const network = component(group, 'Default');
        network.spec.parent = network.status.id;
        const consumers = new Construct(this, 'consumers');
        const first = component(consumers, 'first');
        component(consumers, 'second');
        consumers.node.addDependency(group);
        const external = Resource.fromExistingByName(this, 'v1', 'Secret', 'credentials');
        first.node.addDependency(external);
      }
    }
    const result = runComposition(Wrapped, {
      ...input({
        'Composition/group': observed('network'),
        'Composition/consumers/first': observed('app'),
      }),
      observedRequired: { 'v1/Secret/credentials': [] },
    });
    expect(result.resources.map((r) => r.nodePath)).toEqual(['group']);
    expect(result.deletion?.removeResources).toEqual(['consumers/first', 'consumers/second']);
    expect(result.externalResources).toMatchObject([{ refKey: 'v1/Secret/credentials' }]);
    expect(result.diagnostics).toEqual([]);
  });

  it('traverses an external intermediate without treating it as a deletion target', () => {
    class ThroughSecret extends Composition {
      constructor() {
        super();
        const secret = Resource.fromExistingByName(this, 'v1', 'Secret', 'credentials');
        secret.node.addDependency(component(this, 'database'));
        component(this, 'app').node.addDependency(secret);
      }
    }
    const request = input({
      'Composition/database': observed('database'),
      'Composition/app': observed('app'),
    });
    request.observedRequired['v1/Secret/credentials'] = [];
    const result = runComposition(ThroughSecret, request);
    expect(result.resources.map((r) => r.nodePath)).toEqual(['database']);
    expect(result.deletion?.removeResources).toEqual(['app']);
    delete request.observedComposed['Composition/app'];
    expect(runComposition(ThroughSecret, request).resources).toEqual([]);
  });

  it('holds undeclared observations until label selectors resolve, without retaining Usages', () => {
    class Conditional extends Composition {
      constructor() {
        super();
        const source = Resource.fromExistingByLabels(this, 'v1', 'Secret', { env: 'dev' });
        if (source.getObserved('data.enabled')) component(this, 'app');
      }
    }
    const request = input({
      'Composition/app': observed('app'),
      'Composition/__usage/old': usage(),
    });
    const pending = runComposition(Conditional, request);
    expect(pending.externalResources).toMatchObject([
      { selector: 'labels', refKey: 'v1/Secret?env=dev' },
    ]);
    expect(pending.resources.map((r) => r.nodePath)).toEqual(['app']);
    expect(pending.deletion?.removeResources).toEqual(['__usage/old']);
    request.observedRequired['v1/Secret?env=dev'] = [{ data: { enabled: true } }];
    expect(runComposition(Conditional, request).resources).toEqual([]);
  });

  it.each([
    'implicit',
    'explicit',
  ] as const)('fails explicitly for a cycle containing %s edges', (kind) => {
    class Cyclic extends Composition {
      constructor() {
        super();
        const first = component(this, 'first');
        const second = component(this, 'second');
        first.node.addDependency(second);
        if (kind === 'implicit') second.spec.parent = first.status.id;
        else second.node.addDependency(first);
      }
    }
    expect(() => runComposition(Cyclic, input())).toThrow(/Cannot order.*circular dependency/);
  });

  it('fails explicitly when an observed application resource is no longer declared', () => {
    expect(() => runComposition(Chain, input({ 'Composition/old': observed('old') }))).toThrow(
      /observed resource 'Composition\/old' is not declared/,
    );
  });

  it.each([
    {},
    { metadata: 'invalid' },
    { metadata: {} },
    { metadata: { annotations: 'invalid' } },
  ])('does not silently omit an unrecognized observed document (%j)', (doc) => {
    expect(() => runComposition(Chain, input({ 'Composition/unknown': doc }))).toThrow(
      /is not declared/,
    );
  });

  it.each([
    undefined,
    'team-a',
  ])('drains synthetic Usages without waiting on them before deleting by (%s)', (namespace) => {
    const protection = usage(namespace);
    const documents = {
      'Composition/network': observed('network', { namespace }),
      'Composition/database': observed('database', { namespace }),
      'Composition/app': observed('app', { namespace }),
      'Composition/__usage/app-database': protection,
    };
    const first = runComposition(Chain, input(documents));
    expect(first.deletion?.removeResources).toEqual(['app', '__usage/app-database']);
    expect(first.resources.map((r) => r.nodePath).sort()).toEqual(['database', 'network']);

    const waiting = runComposition(
      Chain,
      input({
        'Composition/network': documents['Composition/network'],
        'Composition/database': documents['Composition/database'],
        'Composition/__usage/app-database': {
          ...protection,
          metadata: {
            ...(protection.metadata as object),
            deletionTimestamp: '2026-12-11T00:01:00Z',
          },
        },
      }),
    );
    expect(waiting.resources.map((r) => r.nodePath).sort()).toEqual(['database', 'network']);
    expect(waiting.deletion?.removeResources).toEqual(['app', '__usage/app-database']);

    const drained = runComposition(
      Chain,
      input({
        'Composition/network': documents['Composition/network'],
        'Composition/database': documents['Composition/database'],
      }),
    );
    expect(drained.resources.map((r) => r.nodePath)).toEqual(['network']);
    expect(drained.deletion?.removeResources).toEqual(['database', 'app']);
  });

  it('retains a cluster dependency protected by a namespaced Usage only for implicit namespaces', () => {
    const documents = {
      'Composition/database': observed('database'),
      'Composition/__usage/protection': usage('team-a'),
    };
    expect(runComposition(Chain, input(documents)).resources.map((r) => r.nodePath)).toEqual([
      'database',
    ]);
    documents['Composition/__usage/protection'].spec = {
      of: {
        apiVersion: 'test.io/v1',
        kind: 'Component',
        resourceRef: { name: 'database', namespace: 'team-b' },
      },
    };
    expect(runComposition(Chain, input(documents)).resources).toEqual([]);
  });

  it('handles explicitly namespaced Usage references and external or already-gone targets', () => {
    const protection = usage();
    const result = runComposition(
      Chain,
      input({
        'Composition/network': observed('network'),
        'Composition/database': observed('database', { namespace: 'team-a' }),
        'Composition/__usage/app-database': {
          ...protection,
          spec: {
            of: {
              apiVersion: 'test.io/v1',
              kind: 'Component',
              resourceRef: { name: 'database', namespace: 'team-a' },
            },
          },
        },
        'Composition/__usage/external': {
          ...protection,
          spec: { of: { apiVersion: 'v1', kind: 'Secret', resourceRef: { name: 'external' } } },
        },
      }),
    );
    expect(result.resources.map((r) => r.nodePath).sort()).toEqual(['database', 'network']);
  });

  it.each([
    undefined,
    {},
    { of: {} },
    { of: { apiVersion: 'v1', kind: 'Secret' } },
  ])('rejects malformed synthetic protection references (%j)', (spec) => {
    expect(() =>
      runComposition(
        Chain,
        input({
          'Composition/__usage/broken': { ...usage(), spec },
        }),
      ),
    ).toThrow(/synthetic Usage has an invalid spec.of reference/);
  });

  it.each([
    { ...usage(), apiVersion: 'other.io/v1' },
    { ...usage(), kind: 'Other' },
  ])('does not treat unrelated annotated resources as synthetic Usages (%j)', (doc) => {
    expect(() => runComposition(Chain, input({ 'Composition/other': doc }))).toThrow(
      /is not declared/,
    );
  });
});
