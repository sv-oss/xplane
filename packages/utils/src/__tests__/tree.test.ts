import type { KubernetesObject } from '@kubernetes/client-node';
import { describe, expect, it } from 'vitest';
import { buildTree } from '../watcher/tree.js';
import type { XrSnapshot } from '../watcher/types.js';

const baseObj = { apiVersion: 'v1', kind: 'X', metadata: { name: 'x' } } as KubernetesObject;

function snap(overrides: Partial<XrSnapshot>): XrSnapshot {
  return { object: baseObj, ready: false, resourceRefs: [], ...overrides };
}

describe('buildTree', () => {
  it.each([false, true])(
    'hides fully deleted groups recursively without changing stored history (other resources=%s)',
    (otherResources) => {
      const identity = (nodePath: string) => ({ apiVersion: 'a/v1', kind: 'A', nodePath });
      const snapshot = snap({
        deleting: true,
        xplane: {
          emittedResources: otherResources
            ? [{ ...identity('CMS Database/Instance'), ready: false }]
            : [],
          blockedResources: [],
          deletedResources: [
            identity('CMS FileSystem/AccessPoint'),
            identity('CMS FileSystem/FileSystem'),
            identity('CMS FileSystem/FileSystem/Policy'),
            identity('CMS FileSystem/PersistentVolume/Object'),
          ],
        },
      });
      const before = structuredClone(snapshot.xplane);
      const tree = buildTree(snapshot);
      expect(tree.roots.map((node) => node.path)).toEqual(otherResources ? ['CMS Database'] : []);
      expect(tree.stats.total).toBe(otherResources ? 1 : 0);
      expect(snapshot.xplane).toEqual(before);
    },
  );

  it('keeps a group whose deleted resource still has an observed descendant', () => {
    const identity = (nodePath: string) => ({ apiVersion: 'a/v1', kind: 'A', nodePath });
    const tree = buildTree(
      snap({
        deleting: true,
        xplane: {
          emittedResources: [{ ...identity('Group/Parent/Child'), ready: false }],
          blockedResources: [],
          deletedResources: [identity('Group/Parent')],
        },
      }),
    );
    expect(tree.roots).toHaveLength(1);
    expect(tree.roots[0]?.children[0]).toMatchObject({
      path: 'Group/Parent',
      deleted: true,
      children: [{ path: 'Group/Parent/Child', ready: false }],
    });
  });

  it('keeps deleted entries in a mixed group but removes its fully deleted subgroups', () => {
    const identity = (nodePath: string) => ({ apiVersion: 'a/v1', kind: 'A', nodePath });
    const tree = buildTree(
      snap({
        deleting: true,
        xplane: {
          emittedResources: [{ ...identity('CMS FileSystem/MountTarget0'), ready: false }],
          blockedResources: [],
          deletingResources: [identity('CMS FileSystem/MountTarget0')],
          deletedResources: [
            identity('CMS FileSystem/AccessPoint'),
            identity('CMS FileSystem/PersistentVolume/Object'),
          ],
        },
      }),
    );
    expect(tree.roots).toHaveLength(1);
    expect(tree.roots[0]?.children.map((node) => node.label)).toEqual([
      'AccessPoint',
      'MountTarget0',
    ]);
    expect(tree.roots[0]?.children[0]?.deleted).toBe(true);
    expect(tree.roots[0]?.children[1]?.deleting).toBe(true);
  });

  it('merges deletion history by nodePath without duplicating observed resources or inflating remaining counts', () => {
    const identity = (nodePath: string) => ({ apiVersion: 'a/v1', kind: 'A', nodePath });
    const tree = buildTree(
      snap({
        deleting: true,
        xplane: {
          emittedResources: [
            { ...identity('Network'), ready: true },
            { ...identity('App'), ready: true },
          ],
          blockedResources: [],
          deletingResources: [identity('App'), identity('NotObserved')],
          deletedResources: [
            { ...identity('App/Old'), name: 'old-app', namespace: 'team-a' },
            identity('App/Old'),
            identity('Network'),
          ],
        },
      }),
    );
    expect(tree.stats).toEqual({ total: 2, ready: 0, blocked: 0 });
    expect(tree.roots.map((node) => node.path)).toEqual(['App', 'Network']);
    expect(tree.roots[0]).toMatchObject({ deleting: true, ready: false });
    expect(tree.roots[1]?.deleted).toBeUndefined();
    expect(tree.roots[0]?.children).toHaveLength(1);
    expect(tree.roots[0]?.children[0]).toMatchObject({
      path: 'App/Old',
      deleted: true,
      ready: false,
      name: 'old-app',
      namespace: 'team-a',
    });
  });

  it.each([false, true])(
    'keeps roots and siblings stable across reordered observations (deleting=%s)',
    (deleting) => {
      const emittedResources = [
        { apiVersion: 'a/v1', kind: 'A', nodePath: 'Network/Subnet-b', ready: false },
        { apiVersion: 'a/v1', kind: 'A', nodePath: 'App', ready: false },
        { apiVersion: 'a/v1', kind: 'A', nodePath: 'Network/Subnet-a', ready: false },
      ];
      const blockedResources = [
        { apiVersion: 'a/v1', kind: 'A', nodePath: 'Network/Subnet-d' },
        { apiVersion: 'a/v1', kind: 'A', nodePath: 'Network/Subnet-c' },
      ];
      const first = buildTree(snap({ deleting, xplane: { emittedResources, blockedResources } }));
      const next = buildTree(
        snap({
          deleting,
          xplane: {
            emittedResources: emittedResources.toReversed(),
            blockedResources: blockedResources.toReversed(),
          },
        }),
      );
      expect(next).toEqual(first);
      expect(first.roots.map((node) => node.label)).toEqual(['App', 'Network']);
      expect(first.roots[1]?.children.map((node) => node.label)).toEqual(
        deleting ? ['Subnet-a', 'Subnet-b'] : ['Subnet-a', 'Subnet-b', 'Subnet-c', 'Subnet-d'],
      );
      const remaining = buildTree(
        snap({
          deleting,
          xplane: {
            emittedResources: emittedResources.slice(0, 2),
            blockedResources: [],
          },
        }),
      );
      expect(remaining.roots.map((node) => node.label)).toEqual(['App', 'Network']);
      expect(remaining.roots[1]?.children.map((node) => node.label)).toEqual(['Subnet-b']);
    },
  );

  it('returns empty tree when nothing observed', () => {
    const t = buildTree(snap({}));
    expect(t.source).toBe('empty');
    expect(t.roots).toEqual([]);
    expect(t.stats).toEqual({ total: 0, ready: 0, blocked: 0 });
  });

  it('builds nested tree from status.xplane and merges blocked entries', () => {
    const t = buildTree(
      snap({
        xplane: {
          emittedResources: [
            { apiVersion: 'a/v1', kind: 'A', nodePath: 'CMS Database', ready: true },
            {
              apiVersion: 'a/v1',
              kind: 'B',
              nodePath: 'CMS Database/Security Group',
              ready: false,
            },
            { apiVersion: 'a/v1', kind: 'C', nodePath: 'CMS Service', ready: false },
          ],
          blockedResources: [
            {
              apiVersion: 'a/v1',
              kind: 'B',
              nodePath: 'CMS Database/Security Group',
              waitingFor: ['vpc.id'],
            },
          ],
        },
      }),
    );
    expect(t.source).toBe('xplane');
    expect(t.stats).toEqual({ total: 3, ready: 1, blocked: 1 });
    expect(t.roots).toHaveLength(2);
    const db = t.roots.find((r) => r.label === 'CMS Database');
    expect(db?.ready).toBe(true);
    expect(db?.children).toHaveLength(1);
    const sg = db?.children[0];
    expect(sg?.blocked).toBe(true);
    expect(sg?.waitingFor).toEqual(['vpc.id']);
    expect(sg?.path).toBe('CMS Database/Security Group');
  });

  it('synthesises parent nodes when only a child path is emitted', () => {
    const t = buildTree(
      snap({
        xplane: {
          emittedResources: [],
          blockedResources: [{ apiVersion: 'a/v1', kind: 'X', nodePath: 'Parent/Child' }],
        },
      }),
    );
    expect(t.roots).toHaveLength(1);
    expect(t.roots[0]?.label).toBe('Parent');
    expect(t.roots[0]?.children[0]?.label).toBe('Child');
    expect(t.roots[0]?.children[0]?.blocked).toBe(true);
  });

  it('aggregates readiness for synthesised container parents', () => {
    const t = buildTree(
      snap({
        xplane: {
          emittedResources: [
            { apiVersion: 'a/v1', kind: 'A', nodePath: 'CMS Database/SG', ready: true },
            { apiVersion: 'a/v1', kind: 'B', nodePath: 'CMS Database/Cluster', ready: true },
            { apiVersion: 'a/v1', kind: 'C', nodePath: 'CMS FS/Mount', ready: false },
          ],
          blockedResources: [],
        },
      }),
    );
    const db = t.roots.find((r) => r.label === 'CMS Database');
    expect(db?.ready).toBe(true);
    expect(db?.blocked).toBe(false);
    const fs = t.roots.find((r) => r.label === 'CMS FS');
    expect(fs?.ready).toBe(false);
  });

  it('marks synthesised container as blocked when any descendant is blocked', () => {
    const t = buildTree(
      snap({
        xplane: {
          emittedResources: [
            { apiVersion: 'a/v1', kind: 'A', nodePath: 'Group/Ready', ready: true },
          ],
          blockedResources: [{ apiVersion: 'a/v1', kind: 'B', nodePath: 'Group/Stuck' }],
        },
      }),
    );
    const group = t.roots[0];
    expect(group?.label).toBe('Group');
    expect(group?.ready).toBe(false);
    expect(group?.blocked).toBe(true);
  });

  it('falls back to resourceRefs when status.xplane is absent', () => {
    const t = buildTree(
      snap({
        resourceRefs: [
          { apiVersion: 'aws/v1', kind: 'VPC', name: 'vpc-1' },
          { apiVersion: 'aws/v1', kind: 'Subnet', name: 'sub-1' },
        ],
      }),
    );
    expect(t.source).toBe('resourceRefs');
    expect(t.stats.total).toBe(2);
    expect(t.roots.map((r) => r.label)).toEqual(['sub-1', 'vpc-1']);
  });

  it('keeps resource references stable, including identical names with different resource types', () => {
    const resourceRefs = [
      { apiVersion: 'b/v1', kind: 'B', name: 'same-name' },
      { apiVersion: 'b/v1', kind: 'A', name: 'same-name' },
      { apiVersion: 'a/v1', kind: 'A', name: 'same-name' },
      { apiVersion: 'a/v1', kind: 'A', name: 'another-name' },
    ];
    const first = buildTree(snap({ resourceRefs }));
    const second = buildTree(snap({ resourceRefs: resourceRefs.toReversed() }));
    expect(first).toEqual(second);
    expect(first.roots.map((node) => `${node.path}/${node.kind}/${node.apiVersion}`)).toEqual([
      'another-name/A/a/v1',
      'same-name/A/a/v1',
      'same-name/A/b/v1',
      'same-name/B/b/v1',
    ]);
  });
});
