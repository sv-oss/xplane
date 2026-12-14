import type { KubernetesObject } from '@kubernetes/client-node';
import { describe, expect, it } from 'vitest';
import { buildSnapshot } from '../watcher/readiness.js';

function obj(status: unknown): KubernetesObject {
  return {
    apiVersion: 'platform.example.com/v1alpha1',
    kind: 'XProject',
    metadata: { name: 'foo' },
    status,
  } as unknown as KubernetesObject;
}

describe('buildSnapshot', () => {
  it('parses deletion lifecycle identities while tolerating older and malformed optional payloads', () => {
    const entries = [
      {
        apiVersion: 'a/v1',
        kind: 'A',
        nodePath: 'App',
        name: 'app',
        namespace: 'team-a',
        ready: true,
      },
      { nodePath: 'Network' },
      null,
      'bad',
      { kind: 'MissingPath' },
    ];
    const s = buildSnapshot(
      obj({ xplane: { deletingResources: entries, deletedResources: entries } }),
    );
    const parsed = [
      { apiVersion: 'a/v1', kind: 'A', nodePath: 'App', name: 'app', namespace: 'team-a' },
      { apiVersion: '', kind: '', nodePath: 'Network' },
    ];
    expect(s.xplane?.deletingResources).toEqual(parsed);
    expect(s.xplane?.deletedResources).toEqual(parsed);
    const legacy = buildSnapshot(
      obj({ xplane: { deletingResources: 'bad', deletedResources: null } }),
    );
    expect(legacy.xplane).toEqual({ emittedResources: [], blockedResources: [] });
  });

  it('returns notReady when status is missing', () => {
    const s = buildSnapshot({
      apiVersion: 'v1',
      kind: 'X',
      metadata: { name: 'a' },
    } as KubernetesObject);
    expect(s.ready).toBe(false);
    expect(s.xplane).toBeUndefined();
    expect(s.resourceRefs).toEqual([]);
  });

  it('detects Ready=True with reason/message', () => {
    const s = buildSnapshot(
      obj({
        conditions: [{ type: 'Ready', status: 'True', reason: 'Available', message: 'all good' }],
      }),
    );
    expect(s.ready).toBe(true);
    expect(s.readyReason).toBe('Available');
    expect(s.readyMessage).toBe('all good');
  });

  it.each([
    undefined,
    { emittedResources: [], blockedResources: [] },
    { emittedResources: [{ nodePath: 'VPC', ready: true }], blockedResources: [] },
  ])('never reports a deleting XR as ready with xplane status %j', (xplane) => {
    const object = obj({
      conditions: [{ type: 'Ready', status: 'True', reason: 'Available' }],
      xplane,
    });
    object.metadata = { name: 'foo', deletionTimestamp: new Date() };
    const snapshot = buildSnapshot(object);
    expect(snapshot.deleting).toBe(true);
    expect(snapshot.ready).toBe(false);
    expect(snapshot.readyReason).toBe('Available');
    expect(snapshot.xplane?.emittedResources ?? []).toHaveLength(
      xplane?.emittedResources.length ?? 0,
    );
  });

  it('ignores non-Ready conditions', () => {
    const s = buildSnapshot(obj({ conditions: [{ type: 'Synced', status: 'True' }] }));
    expect(s.ready).toBe(false);
    expect(s.readyReason).toBeUndefined();
  });

  it.each([
    { generation: 2, observedGeneration: 1, ready: false },
    { generation: 2, observedGeneration: 2, ready: true },
    { generation: 2, observedGeneration: 3, ready: false },
    { generation: 2, observedGeneration: 0, ready: false },
    { generation: 2, observedGeneration: undefined, ready: true },
    { generation: undefined, observedGeneration: 2, ready: true },
  ])(
    'compares generation $generation with observedGeneration $observedGeneration',
    ({ generation, observedGeneration, ready }) => {
      const object = obj({
        conditions: [{ type: 'Ready', status: 'True', observedGeneration }],
        xplane: { emittedResources: [{ nodePath: 'VPC', ready: true }], blockedResources: [] },
      });
      object.metadata = { name: 'foo', generation };
      expect(buildSnapshot(object).ready).toBe(ready);
    },
  );

  it.each([
    {
      label: 'blocked resources',
      emittedResources: [{ nodePath: 'VPC', ready: true }],
      blockedResources: [{ nodePath: 'Subnet' }],
    },
    {
      label: 'unready resources',
      emittedResources: [
        { nodePath: 'VPC', ready: true },
        { nodePath: 'Subnet', ready: false },
      ],
      blockedResources: [],
    },
    {
      label: 'resources without a readiness result',
      emittedResources: [{ nodePath: 'VPC' }],
      blockedResources: [],
    },
  ])('rejects stale Ready=True with $label', ({ emittedResources, blockedResources }) => {
    const s = buildSnapshot(
      obj({
        conditions: [{ type: 'Ready', status: 'True', reason: 'Available' }],
        xplane: { emittedResources, blockedResources },
      }),
    );
    expect(s.ready).toBe(false);
    expect(s.readyReason).toBe('Available');
    expect(s.xplane?.emittedResources).toHaveLength(emittedResources.length);
    expect(s.xplane?.blockedResources).toHaveLength(blockedResources.length);
  });

  it.each([{ emittedResources: [] }, { emittedResources: [{ nodePath: 'VPC', ready: true }] }])(
    'accepts Ready=True when all reported resources are ready: $emittedResources',
    ({ emittedResources }) => {
      const s = buildSnapshot(
        obj({
          conditions: [{ type: 'Ready', status: 'True' }],
          xplane: { emittedResources, blockedResources: [] },
        }),
      );
      expect(s.ready).toBe(true);
    },
  );

  it('requires Ready=True even when all reported resources are ready', () => {
    const s = buildSnapshot(
      obj({
        conditions: [{ type: 'Ready', status: 'False' }],
        xplane: {
          emittedResources: [{ nodePath: 'VPC', ready: true }],
          blockedResources: [],
        },
      }),
    );
    expect(s.ready).toBe(false);
  });

  it.each(['reconcile failed', undefined])(
    'preserves error and throttle details when xplane vetoes readiness: %s',
    (message) => {
      const s = buildSnapshot(
        obj({
          conditions: [
            { type: 'Ready', status: 'True' },
            { type: 'Synced', status: 'False', reason: 'ReconcileError', message },
            { type: 'Responsive', status: 'False', reason: 'WatchCircuitOpen' },
          ],
          xplane: { emittedResources: [], blockedResources: [{ nodePath: 'VPC' }] },
        }),
      );
      expect(s.ready).toBe(false);
      expect(s.syncError).toEqual({ reason: 'ReconcileError', message: message ?? '' });
      expect(s.updatesThrottled).toBe(true);
    },
  );

  it('ignores malformed condition entries', () => {
    const s = buildSnapshot(obj({ conditions: [null, 'bad', { type: 'Ready', status: 'False' }] }));
    expect(s.ready).toBe(false);
  });

  it('parses status.xplane emitted and blocked', () => {
    const s = buildSnapshot(
      obj({
        xplane: {
          emittedResources: [
            { apiVersion: 'aws/v1', kind: 'VPC', nodePath: 'VPC', name: 'vpc-1', ready: true },
            {
              apiVersion: 'aws/v1',
              kind: 'SG',
              nodePath: 'CMS Database/Security Group',
              ready: false,
            },
            'malformed',
          ],
          blockedResources: [
            {
              apiVersion: 'aws/v1',
              kind: 'Sub',
              nodePath: 'X',
              name: 'sub-x',
              waitingFor: ['vpc.id', 1, 'vpc.name', 'vpc.id'],
            },
            { apiVersion: 'aws/v1', kind: 'Sub', nodePath: 'Y' },
            { apiVersion: 'aws/v1', kind: 'NoPath' },
            null,
          ],
        },
      }),
    );
    expect(s.xplane?.emittedResources).toHaveLength(2);
    expect(s.xplane?.emittedResources[0]).toEqual({
      apiVersion: 'aws/v1',
      kind: 'VPC',
      nodePath: 'VPC',
      name: 'vpc-1',
      ready: true,
    });
    expect(s.xplane?.blockedResources).toEqual([
      {
        apiVersion: 'aws/v1',
        kind: 'Sub',
        nodePath: 'X',
        name: 'sub-x',
        waitingFor: ['vpc.id', 'vpc.name'],
      },
      { apiVersion: 'aws/v1', kind: 'Sub', nodePath: 'Y' },
    ]);
  });

  it('skips xplane when not an object', () => {
    const s = buildSnapshot(obj({ xplane: 'nope' }));
    expect(s.xplane).toBeUndefined();
  });

  it('parses resourceRefs and drops malformed entries', () => {
    const s = buildSnapshot(
      obj({
        resourceRefs: [
          { apiVersion: 'aws/v1', kind: 'VPC', name: 'vpc-1' },
          { apiVersion: 'aws/v1', kind: 'SG' }, // missing name → dropped
          null,
        ],
      }),
    );
    expect(s.resourceRefs).toEqual([{ apiVersion: 'aws/v1', kind: 'VPC', name: 'vpc-1' }]);
  });

  it('ignores non-array conditions/resourceRefs', () => {
    const s = buildSnapshot(obj({ conditions: 'oops', resourceRefs: 'oops' }));
    expect(s.ready).toBe(false);
    expect(s.resourceRefs).toEqual([]);
  });
});
