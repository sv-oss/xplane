import { PassThrough } from 'node:stream';
import type { KubeConfig, KubernetesObject } from '@kubernetes/client-node';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runWatchCommand } from '../cli/watch.js';
import { listXrCollection } from '../client/lists.js';
import type { ListResult } from '../client/watch.js';

interface CapturedCall {
  path: string;
  fieldSelector?: string;
  signal: AbortSignal;
  onEvent: (phase: string, obj: KubernetesObject) => void;
  onError?: (err: Error) => void;
  list: () => Promise<ListResult>;
}

const calls: CapturedCall[] = [];
const callResolvers: Array<() => void> = [];

vi.mock('../client/lists.js', () => ({
  listXrCollection: vi.fn(),
  listXrEvents: vi.fn(),
}));

vi.mock('../client/watch.js', () => ({
  listAndWatch: vi.fn(
    (
      _kc: KubeConfig,
      opts: {
        path: string;
        fieldSelector?: string;
        signal: AbortSignal;
        onEvent: (phase: string, obj: KubernetesObject) => void;
        onError?: (err: Error) => void;
        list: () => Promise<ListResult>;
      },
    ) =>
      new Promise<void>((resolve) => {
        const captured: CapturedCall = {
          path: opts.path,
          signal: opts.signal,
          onEvent: opts.onEvent,
          list: opts.list,
        };
        if (opts.fieldSelector !== undefined) captured.fieldSelector = opts.fieldSelector;
        if (opts.onError !== undefined) captured.onError = opts.onError;
        calls.push(captured);
        callResolvers.push(resolve);
        if (opts.signal.aborted) {
          resolve();
          return;
        }
        opts.signal.addEventListener('abort', () => resolve(), { once: true });
      }),
  ),
}));

const { createXrWatcher, XrDeletedError } = await import('../watcher/xr-watcher.js');
const { awaitReady } = await import('../watcher/await-ready.js');

import type { XrEvent, XrRef } from '../watcher/types.js';

const namespacedRef: XrRef = {
  group: 'platform.example.com',
  version: 'v1alpha1',
  plural: 'xprojects',
  kind: 'XProject',
  namespaced: true,
  name: 'foo',
  namespace: 'default',
};

const clusterRef: XrRef = { ...namespacedRef, namespaced: false };
delete (clusterRef as { namespace?: string }).namespace;

function makeXr(opts: {
  ready?: boolean;
  uid?: string;
  xplane?: unknown;
  generation?: number;
  observedGeneration?: number;
  deleting?: boolean;
}): KubernetesObject {
  return {
    apiVersion: 'platform.example.com/v1alpha1',
    kind: 'XProject',
    metadata: {
      name: 'foo',
      namespace: 'default',
      uid: opts.uid ?? 'uid-1',
      resourceVersion: '10',
      generation: opts.generation,
      ...(opts.deleting ? { deletionTimestamp: new Date() } : {}),
    },
    status: {
      conditions: opts.ready
        ? [
            {
              type: 'Ready',
              status: 'True',
              reason: 'Available',
              observedGeneration: opts.observedGeneration,
            },
          ]
        : [],
      ...(opts.xplane !== undefined ? { xplane: opts.xplane } : {}),
    },
  } as unknown as KubernetesObject;
}

beforeEach(() => {
  calls.length = 0;
  callResolvers.length = 0;
  vi.mocked(listXrCollection).mockReset();
});

describe('createXrWatcher', () => {
  it('builds the namespaced resource path and applies the name field selector', async () => {
    const w = createXrWatcher({ kubeConfig: {} as KubeConfig, ref: namespacedRef });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe('/apis/platform.example.com/v1alpha1/namespaces/default/xprojects');
    expect(calls[0]?.fieldSelector).toBe('metadata.name=foo');
    w.stop();
    await w.done;
  });

  it('builds a cluster-scoped path when namespaced is false', async () => {
    const w = createXrWatcher({ kubeConfig: {} as KubeConfig, ref: clusterRef });
    expect(calls[0]?.path).toBe('/apis/platform.example.com/v1alpha1/xprojects');
    w.stop();
    await w.done;
  });

  it('builds a core API path when group is empty', async () => {
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: { ...clusterRef, group: '', version: 'v1', plural: 'configmaps', kind: 'ConfigMap' },
    });
    expect(calls[0]?.path).toBe('/api/v1/configmaps');
    w.stop();
    await w.done;
  });

  it('throws when namespaced ref is missing a namespace', () => {
    expect(() =>
      createXrWatcher({
        kubeConfig: {} as KubeConfig,
        ref: { ...namespacedRef, namespace: undefined },
      }),
    ).toThrow(/Namespace is required/);
  });

  it('emits snapshot then ready then end', async () => {
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      disableEvents: true,
    });
    const events: XrEvent[] = [];
    const collect = (async () => {
      for await (const ev of w as AsyncIterable<XrEvent>) events.push(ev);
    })();
    calls[0]?.onEvent('ADDED', makeXr({ ready: true }));
    await new Promise((r) => setImmediate(r));
    w.stop();
    await collect;
    expect(events.map((e) => e.type)).toEqual(['snapshot', 'ready', 'end']);
  });

  it('only emits ready once even if subsequent snapshots are still ready', async () => {
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      disableEvents: true,
    });
    const events: XrEvent[] = [];
    const collect = (async () => {
      for await (const ev of w as AsyncIterable<XrEvent>) events.push(ev);
    })();
    calls[0]?.onEvent('ADDED', makeXr({ ready: true }));
    calls[0]?.onEvent('MODIFIED', makeXr({ ready: true }));
    await new Promise((r) => setImmediate(r));
    w.stop();
    await collect;
    expect(events.filter((e) => e.type === 'ready')).toHaveLength(1);
  });

  it('keeps waiting through replayed Ready=True until the reported resources are ready', async () => {
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      disableEvents: true,
    });
    const events: XrEvent[] = [];
    const collect = (async () => {
      for await (const event of w) events.push(event);
    })();
    const resolved = vi.fn();
    const waiting = awaitReady(w).then((snapshot) => {
      resolved(snapshot);
      return snapshot;
    });

    calls[0]?.onEvent('ADDED', makeXr({ ready: false }));
    calls[0]?.onEvent('MODIFIED', makeXr({ ready: true, generation: 2, observedGeneration: 1 }));
    calls[0]?.onEvent(
      'MODIFIED',
      makeXr({
        ready: true,
        generation: 2,
        observedGeneration: 2,
        xplane: {
          emittedResources: [{ nodePath: 'VPC', ready: true }],
          blockedResources: [{ nodePath: 'Subnet' }],
        },
      }),
    );
    calls[0]?.onEvent(
      'MODIFIED',
      makeXr({
        ready: true,
        generation: 2,
        observedGeneration: 2,
        xplane: {
          emittedResources: [{ nodePath: 'Subnet', ready: false }],
          blockedResources: [],
        },
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(resolved).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === 'ready')).toHaveLength(0);

    const readyXr = makeXr({
      ready: true,
      generation: 2,
      observedGeneration: 2,
      xplane: {
        emittedResources: [{ nodePath: 'Subnet', ready: true }],
        blockedResources: [],
      },
    });
    calls[0]?.onEvent('MODIFIED', readyXr);
    expect((await waiting).object).toBe(readyXr);
    w.stop();
    await w.done;
    await collect;
    expect(events.filter((event) => event.type === 'ready')).toHaveLength(1);
    expect(
      events.filter((event) => event.type === 'snapshot').map((event) => event.snapshot.ready),
    ).toEqual([false, false, false, false, true]);
  });

  it('starts the events watch once the first uid is observed', async () => {
    const w = createXrWatcher({ kubeConfig: {} as KubeConfig, ref: namespacedRef });
    calls[0]?.onEvent('ADDED', makeXr({ ready: false, uid: 'uid-99' }));
    expect(calls).toHaveLength(2);
    expect(calls[1]?.path).toBe('/api/v1/namespaces/default/events');
    expect(calls[1]?.fieldSelector).toBe('involvedObject.uid=uid-99');
    w.stop();
    await w.done;
  });

  it('does not start the events watch when disableEvents is true', async () => {
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      disableEvents: true,
    });
    calls[0]?.onEvent('ADDED', makeXr({ ready: false }));
    expect(calls).toHaveLength(1);
    w.stop();
    await w.done;
  });

  it('does not start the events watch when the resource is cluster-scoped', async () => {
    const w = createXrWatcher({ kubeConfig: {} as KubeConfig, ref: clusterRef });
    calls[0]?.onEvent('ADDED', makeXr({ ready: false }));
    expect(calls).toHaveLength(1);
    w.stop();
    await w.done;
  });

  it('forwards k8s events and de-dupes by uid', async () => {
    const w = createXrWatcher({ kubeConfig: {} as KubeConfig, ref: namespacedRef });
    const events: XrEvent[] = [];
    const collect = (async () => {
      for await (const ev of w as AsyncIterable<XrEvent>) events.push(ev);
    })();
    calls[0]?.onEvent('ADDED', makeXr({ ready: false }));
    const eventObj = {
      apiVersion: 'v1',
      kind: 'Event',
      metadata: { uid: 'evt-1' },
      type: 'Normal',
      reason: 'Created',
      message: 'all set',
      involvedObject: { kind: 'XProject', name: 'foo' },
    } as unknown as KubernetesObject;
    calls[1]?.onEvent('ADDED', eventObj);
    calls[1]?.onEvent('ADDED', eventObj); // duplicate uid
    calls[1]?.onEvent('DELETED', eventObj); // ignored phase
    calls[1]?.onEvent('ADDED', {
      apiVersion: 'v1',
      kind: 'Event',
      metadata: {},
    } as unknown as KubernetesObject); // no message/reason → dropped
    await new Promise((r) => setImmediate(r));
    w.stop();
    await collect;
    expect(events.filter((e) => e.type === 'k8s-event')).toHaveLength(1);
  });

  it('emits error and aborts when the XR is deleted', async () => {
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      disableEvents: true,
    });
    const events: XrEvent[] = [];
    const collect = (async () => {
      for await (const ev of w as AsyncIterable<XrEvent>) events.push(ev);
    })();
    calls[0]?.onEvent('DELETED', makeXr({}));
    await w.done;
    await collect;
    const errEvt = events.find((e) => e.type === 'error');
    expect(errEvt?.type).toBe('error');
  });

  it.each(['DELETED', 'relist'])(
    'completes observed deletion on %s without becoming ready',
    async (completion) => {
      const w = createXrWatcher({
        kubeConfig: {} as KubeConfig,
        ref: namespacedRef,
        disableEvents: true,
      });
      const events: XrEvent[] = [];
      const collect = (async () => {
        for await (const event of w) events.push(event);
      })();
      const rejected = expect(awaitReady(w)).rejects.toBeInstanceOf(XrDeletedError);
      const object = makeXr({
        ready: true,
        deleting: true,
        xplane: { emittedResources: [], blockedResources: [] },
      });
      vi.mocked(listXrCollection).mockResolvedValueOnce({
        items: [object],
        resourceVersion: '10',
      });
      await calls[0]?.list();
      calls[0]?.onEvent('ADDED', object);
      await new Promise((resolve) => setImmediate(resolve));
      expect(events.map((event) => event.type)).toEqual(['snapshot']);
      expect(events[0]).toMatchObject({ snapshot: { deleting: true, ready: false } });
      expect(calls[0]?.signal.aborted).toBe(false);

      if (completion === 'DELETED') {
        calls[0]?.onEvent('DELETED', makeXr({}));
      } else {
        vi.mocked(listXrCollection).mockResolvedValueOnce({ items: [], resourceVersion: '11' });
        await calls[0]?.list();
      }
      await rejected;
      await w.done;
      await collect;
      expect(events.map((event) => event.type)).toEqual(['snapshot', 'deleted', 'end']);
      expect(calls[0]?.signal.aborted).toBe(true);
    },
  );

  it('recognizes deletion from the final watch event even without a prior snapshot', async () => {
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      disableEvents: true,
    });
    const rejected = expect(w.ready).rejects.toBeInstanceOf(XrDeletedError);
    calls[0]?.onEvent('DELETED', makeXr({ deleting: true }));
    await rejected;
    await w.done;
    const events: XrEvent[] = [];
    for await (const event of w) events.push(event);
    expect(events.map((event) => event.type)).toEqual(['deleted', 'end']);
  });

  it('keeps an initially missing XR as an error rather than successful deletion', async () => {
    const w = createXrWatcher({ kubeConfig: {} as KubeConfig, ref: namespacedRef });
    vi.mocked(listXrCollection).mockResolvedValueOnce({ items: [], resourceVersion: '10' });
    await calls[0]?.list();
    await expect(w.ready).rejects.toThrow('not found');
    await w.done;
    const events: XrEvent[] = [];
    for await (const event of w) events.push(event);
    expect(events.map((event) => event.type)).toEqual(['error', 'end']);
  });

  it('streams a live-to-deleting transition through the CLI and exits successfully only after disappearance', async () => {
    const out = new PassThrough();
    const chunks: string[] = [];
    out.setEncoding('utf8');
    out.on('data', (chunk: string) => chunks.push(chunk));
    const result = runWatchCommand(
      {
        target: 'xprojects/foo',
        namespace: 'default',
        mode: 'ci',
        heartbeat: '0',
        noColor: true,
        disableEvents: true,
      },
      {
        loadKubeConfig: () => ({}) as KubeConfig,
        resolveResource: async () => namespacedRef,
        out,
      },
    );
    const completed = vi.fn();
    void result.then(completed);
    await new Promise((resolve) => setImmediate(resolve));
    calls[0]?.onEvent('ADDED', makeXr({}));
    calls[0]?.onEvent(
      'MODIFIED',
      makeXr({
        ready: true,
        deleting: true,
        xplane: {
          emittedResources: [{ nodePath: 'Network/VPC', ready: true }],
          blockedResources: [],
        },
      }),
    );
    calls[0]?.onEvent(
      'MODIFIED',
      makeXr({
        ready: true,
        deleting: true,
        xplane: { emittedResources: [], blockedResources: [] },
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(completed).not.toHaveBeenCalled();
    expect(chunks.join('')).toContain('0 resources remaining');
    calls[0]?.onEvent('DELETED', makeXr({ deleting: true }));
    expect(await result).toEqual({ code: 0 });
    const text = chunks.join('');
    expect(text).toContain('Deleting');
    expect(text).toContain('Network/VPC');
    expect(text).toContain('XProject/foo Deleted');
    expect(text).not.toMatch(/is Ready|error:/);
    out.end();
  });

  it('forwards errors raised by listAndWatch', async () => {
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      disableEvents: true,
    });
    const events: XrEvent[] = [];
    const collect = (async () => {
      for await (const ev of w as AsyncIterable<XrEvent>) events.push(ev);
    })();
    calls[0]?.onError?.(new Error('boom'));
    await new Promise((r) => setImmediate(r));
    w.stop();
    await collect;
    expect(events.some((e) => e.type === 'error' && /boom/.test(e.error.message))).toBe(true);
  });

  it('ignores BOOKMARK and ERROR phases', async () => {
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      disableEvents: true,
    });
    calls[0]?.onEvent('BOOKMARK', makeXr({}));
    calls[0]?.onEvent('ERROR', makeXr({}));
    w.stop();
    await w.done;
  });

  it('honours an externally provided AbortSignal', async () => {
    const ctrl = new AbortController();
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      signal: ctrl.signal,
    });
    ctrl.abort();
    await w.done;
  });

  it('aborts immediately when the supplied signal is already aborted', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      signal: ctrl.signal,
    });
    await w.done;
  });
});

describe('awaitReady', () => {
  it('resolves with the ready snapshot', async () => {
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      disableEvents: true,
    });
    setImmediate(() => calls[0]?.onEvent('ADDED', makeXr({ ready: true })));
    const snap = await awaitReady(w);
    expect(snap.ready).toBe(true);
    w.stop();
    await w.done;
  });

  it('continues waiting after a reconnectable watcher error', async () => {
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      disableEvents: true,
    });
    calls[0]?.onError?.(new Error('watch request timed out'));
    setImmediate(() => calls[0]?.onEvent('ADDED', makeXr({ ready: true })));
    const snap = await awaitReady(w);
    expect(snap.ready).toBe(true);
    w.stop();
    await w.done;
  });

  it('rejects when the watcher ends before ready', async () => {
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      disableEvents: true,
    });
    setImmediate(() => w.stop());
    await expect(awaitReady(w)).rejects.toThrow(/ended before/);
  });

  it('rejects on timeout', async () => {
    const w = createXrWatcher({
      kubeConfig: {} as KubeConfig,
      ref: namespacedRef,
      disableEvents: true,
    });
    await expect(awaitReady(w, { timeoutMs: 10 })).rejects.toThrow(/Timed out/);
    w.stop();
    await w.done;
  });
});
