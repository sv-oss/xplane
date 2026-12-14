import { PassThrough } from 'node:stream';
import { Terminal } from '@xterm/headless';
import chalk from 'chalk';
import stringWidth from 'string-width';
import { describe, expect, it, vi } from 'vitest';
import { renderCI } from '../render/ci.js';
import { runRenderer, selectRenderer } from '../render/index.js';
import { renderTTY } from '../render/tty.js';
import { AsyncQueue } from '../watcher/queue.js';
import type { XrEvent, XrRef, XrSnapshot } from '../watcher/types.js';
import type { XrWatcher } from '../watcher/xr-watcher.js';

const ref: XrRef = {
  group: 'platform.example.com',
  version: 'v1alpha1',
  plural: 'xprojects',
  kind: 'XProject',
  namespaced: true,
  name: 'foo',
  namespace: 'default',
};

const ESC = String.fromCharCode(0x1b);
const strip = (s: string) => s.replace(new RegExp(`${ESC}\\[[0-9;]*m`, 'g'), '');

function fakeWatcher(events: XrEvent[]): XrWatcher {
  const q = new AsyncQueue<XrEvent>();
  // Push asynchronously so the renderer's setup runs first.
  Promise.resolve().then(() => {
    for (const e of events) q.push(e);
    q.close();
  });
  return {
    ready: new Promise(() => undefined),
    done: Promise.resolve(),
    stop: () => q.close(),
    [Symbol.asyncIterator]: () => q[Symbol.asyncIterator](),
  };
}

function snap(overrides: Partial<XrSnapshot>): XrSnapshot {
  return {
    object: {
      apiVersion: 'platform.example.com/v1alpha1',
      kind: 'XProject',
      metadata: { name: 'foo', namespace: 'default' },
    } as unknown as XrSnapshot['object'],
    ready: false,
    resourceRefs: [],
    ...overrides,
  };
}

async function drain(stream: PassThrough): Promise<string> {
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

describe('renderCI', () => {
  it('displays deletion lifecycle updates, including history restored on reconnect', async () => {
    const out = new PassThrough();
    const drained = drain(out);
    const identity = (nodePath: string) => ({ apiVersion: 'a/v1', kind: 'A', nodePath });
    const stage = (deletingResources: string[], deletedResources: string[]): XrSnapshot =>
      snap({
        deleting: true,
        xplane: {
          emittedResources: [{ ...identity('Network'), ready: false }],
          blockedResources: [],
          deletingResources: deletingResources.map(identity),
          deletedResources: deletedResources.map(identity),
        },
      });
    await renderCI(
      fakeWatcher([
        { type: 'snapshot', snapshot: stage([], ['App']) },
        { type: 'snapshot', snapshot: stage(['Network'], ['App']) },
        { type: 'snapshot', snapshot: stage(['Network'], ['App']) },
        { type: 'snapshot', snapshot: stage(['Network'], ['App', 'Other']) },
        { type: 'snapshot', snapshot: stage(['Replaced'], ['App', 'Other']) },
        { type: 'end' },
      ]),
      { ref, out, heartbeatMs: 0, noColor: true },
    );
    out.end();
    const text = await drained;
    expect(text).toContain('Network (deleting)');
    expect(text).toContain('App (deleted)');
    expect(text).toContain('Other (deleted)');
    expect(text).toContain('1 deleting · 2 deleted');
    expect(text.match(/1 deleting · 1 deleted/g)).toHaveLength(1);
  });

  it('shows remaining resources, reports disappearance, and finishes with Deleted', async () => {
    const out = new PassThrough();
    const drained = drain(out);
    const deleting = snap({
      deleting: true,
      readyReason: 'Available',
      xplane: {
        emittedResources: [
          { apiVersion: 'a/v1', kind: 'A', nodePath: 'Network/VPC', ready: true },
          { apiVersion: 'a/v1', kind: 'B', nodePath: 'Network/Subnet', ready: false },
        ],
        blockedResources: [{ apiVersion: 'a/v1', kind: 'C', nodePath: 'NotEmitted' }],
      },
    });
    const remaining = snap({
      deleting: true,
      xplane: {
        emittedResources: [
          { apiVersion: 'a/v1', kind: 'A', nodePath: 'Network/VPC', ready: false },
        ],
        blockedResources: [],
      },
    });
    await renderCI(
      fakeWatcher([
        { type: 'snapshot', snapshot: deleting },
        { type: 'snapshot', snapshot: deleting },
        { type: 'snapshot', snapshot: remaining },
        {
          type: 'snapshot',
          snapshot: snap({
            deleting: true,
            xplane: { emittedResources: [], blockedResources: [] },
          }),
        },
        { type: 'deleted' },
        { type: 'end' },
      ]),
      { ref, out, heartbeatMs: 0, noColor: true },
    );
    out.end();
    const text = await drained;
    expect(text).toContain('Deleting');
    expect(text.match(/2 resources remaining/g)).toHaveLength(1);
    expect(text).toContain('1 resources remaining');
    expect(text).toContain('0 resources remaining');
    expect(text).toContain('remaining:\n   ⏳ Network/VPC\n   ⏳ Network/Subnet');
    expect(text).toContain('Network/Subnet deleted');
    expect(text).toContain('Network/VPC deleted');
    expect(text).toContain('XProject/foo Deleted');
    expect(text).not.toMatch(/Available|ready|blocked|NotEmitted|%/);
  });

  it('lists remaining resource references when xplane status is unavailable', async () => {
    const out = new PassThrough();
    const drained = drain(out);
    await renderCI(
      fakeWatcher([
        {
          type: 'snapshot',
          snapshot: snap({
            deleting: true,
            resourceRefs: [{ apiVersion: 'a/v1', kind: 'A', name: 'vpc-1' }],
          }),
        },
        { type: 'end' },
      ]),
      { ref, out, heartbeatMs: 0, noColor: true },
    );
    out.end();
    const text = await drained;
    expect(text).toContain('Deleting');
    expect(text).toContain('1 resources remaining');
    expect(text).toContain('remaining:\n   ⏳ vpc-1');
  });

  it.each([false, true])(
    'keeps heartbeat snapshots lifecycle-aware (deleting=%s)',
    async (deleting) => {
      vi.useFakeTimers();
      try {
        const out = new PassThrough();
        const drained = drain(out);
        const queue = new AsyncQueue<XrEvent>();
        const watcher: XrWatcher = {
          ready: new Promise(() => undefined),
          done: Promise.resolve(),
          stop: () => queue.close(),
          [Symbol.asyncIterator]: () => queue[Symbol.asyncIterator](),
        };
        const rendered = renderCI(watcher, {
          ref,
          out,
          heartbeatMs: 10,
          snapshotEveryHeartbeats: 2,
          noColor: true,
        });
        queue.push({
          type: 'snapshot',
          snapshot: snap({
            deleting,
            xplane: {
              emittedResources: [{ apiVersion: 'a/v1', kind: 'A', nodePath: 'VPC', ready: false }],
              blockedResources: [{ apiVersion: 'a/v1', kind: 'B', nodePath: 'Subnet' }],
            },
          }),
        });
        await vi.advanceTimersByTimeAsync(20);
        queue.push({ type: 'end' });
        queue.close();
        await rendered;
        out.end();
        const text = await drained;
        expect(text.match(/\(no change\)/g)).toHaveLength(2);
        expect(text).toContain(deleting ? '1 resources remaining' : '1 unready');
        expect(text).toContain(deleting ? 'remaining:\n   ⏳ VPC' : 'unready:\n   ⏳ VPC');
        if (deleting) expect(text).not.toMatch(/ready|blocked|%/);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('logs reason changes, progress and blocked entries line-by-line', async () => {
    const out = new PassThrough();
    const drained = drain(out);
    const events: XrEvent[] = [
      {
        type: 'snapshot',
        snapshot: snap({
          readyReason: 'Waiting',
          xplane: {
            emittedResources: [
              { apiVersion: 'a/v1', kind: 'A', nodePath: 'A', ready: true },
              { apiVersion: 'a/v1', kind: 'B', nodePath: 'B', ready: false },
            ],
            blockedResources: [
              { apiVersion: 'a/v1', kind: 'B', nodePath: 'B', waitingFor: ['vpc.id'] },
            ],
          },
        }),
      },
      // Identical snapshot → no new line
      {
        type: 'snapshot',
        snapshot: snap({
          readyReason: 'Waiting',
          xplane: {
            emittedResources: [
              { apiVersion: 'a/v1', kind: 'A', nodePath: 'A', ready: true },
              { apiVersion: 'a/v1', kind: 'B', nodePath: 'B', ready: false },
            ],
            blockedResources: [
              { apiVersion: 'a/v1', kind: 'B', nodePath: 'B', waitingFor: ['vpc.id'] },
            ],
          },
        }),
      },
      {
        type: 'k8s-event',
        event: { type: 'Normal', reason: 'Created', message: 'ok', count: 1 },
      },
      {
        type: 'snapshot',
        snapshot: snap({ ready: true }),
      },
      { type: 'ready', snapshot: snap({ ready: true }) },
      { type: 'error', error: new Error('transient') },
      { type: 'end' },
    ];
    await renderCI(fakeWatcher(events), { ref, out, heartbeatMs: 0, showEvents: true });
    out.end();
    const text = strip(await drained);
    expect(text).toMatch(/watching XProject\/foo -n default/);
    expect(text).toMatch(/Waiting/);
    expect(text).toMatch(/2 ready|1 blocked|1\/2 ready/);
    expect(text).toMatch(/Created: ok/);
    expect(text).toMatch(/is Ready/);
    expect(text).toMatch(/error: transient/);
    // The two identical snapshots should produce only one progress line.
    const lines = text.split('\n').filter((l) => l.includes('1/2 ready'));
    expect(lines.length).toBeLessThanOrEqual(1);
  });

  it('uses resourceRefs total when status.xplane is absent', async () => {
    const out = new PassThrough();
    const drained = drain(out);
    const events: XrEvent[] = [
      {
        type: 'snapshot',
        snapshot: snap({
          resourceRefs: [
            { apiVersion: 'a/v1', kind: 'X', name: 'r-1' },
            { apiVersion: 'a/v1', kind: 'X', name: 'r-2' },
          ],
        }),
      },
      { type: 'end' },
    ];
    await renderCI(fakeWatcher(events), { ref, out });
    out.end();
    const text = strip(await drained);
    expect(text).toMatch(/0 ready/);
    expect(text).toMatch(/2 unready/);
  });
});

describe('renderTTY', () => {
  it.each(['remove-first', 'remove-middle', 'grow'])(
    'keeps the actual terminal compact when frame height changes: %s',
    async (change) => {
      const identity = (nodePath: string) => ({ apiVersion: 'a/v1', kind: 'A', nodePath });
      const first = ['Alpha/One', 'Alpha/Two'];
      const middle = ['Middle/One', 'Middle/Nested/Two'];
      const last = ['Zulu/One'];
      const initialPaths = change === 'grow' ? [...first, ...last] : [...first, ...middle, ...last];
      const finalPaths =
        change === 'remove-first'
          ? [...middle, ...last]
          : change === 'remove-middle'
            ? [...first, ...last]
            : [...first, ...middle, ...last];
      const stage = (paths: string[], deleted: string[]) =>
        snap({
          deleting: true,
          xplane: {
            emittedResources: paths.map((path) => ({ ...identity(path), ready: false })),
            blockedResources: [],
            deletedResources: deleted.map(identity),
          },
        });
      const initial = stage(initialPaths, []);
      const final = stage(
        finalPaths,
        initialPaths.filter((path) => !finalPaths.includes(path)),
      );
      const out = Object.assign(new PassThrough(), { rows: 40, columns: 100 });
      const drained = drain(out);
      await renderTTY(
        fakeWatcher([
          { type: 'snapshot', snapshot: initial },
          { type: 'snapshot', snapshot: final },
          { type: 'end' },
        ]),
        { ref, out },
      );
      out.end();
      const output = await drained;

      const frames: string[] = [];
      const logger = Object.assign((frame: string) => frames.push(frame), {
        clear: vi.fn(),
        done: vi.fn(),
      });
      await renderTTY(fakeWatcher([{ type: 'snapshot', snapshot: final }, { type: 'end' }]), {
        ref,
        out,
        logger,
      });
      const terminal = new Terminal({
        rows: 40,
        cols: 100,
        convertEol: true,
        allowProposedApi: true,
      });
      try {
        await new Promise<void>((resolve) => terminal.write(output, resolve));
        const actual = Array.from(
          { length: terminal.rows },
          (_, i) => terminal.buffer.active.getLine(i)?.translateToString(true) ?? '',
        )
          .join('\n')
          .trimEnd();
        expect(actual).toBe(strip(frames.at(-1) ?? '').trimEnd());
      } finally {
        terminal.dispose();
      }
    },
  );

  it('removes a group from the display when its last resource disappears', async () => {
    const identity = (nodePath: string) => ({ apiVersion: 'a/v1', kind: 'A', nodePath });
    const database = { ...identity('CMS Database/Instance'), ready: false };
    const mountTarget = identity('CMS FileSystem/MountTarget0');
    const deleted = [
      identity('CMS FileSystem/AccessPoint'),
      identity('CMS FileSystem/PersistentVolume/Object'),
    ];
    const frames: string[] = [];
    const logger = Object.assign((frame: string) => frames.push(strip(frame)), {
      clear: vi.fn(),
      done: vi.fn(),
    });
    await renderTTY(
      fakeWatcher([
        {
          type: 'snapshot',
          snapshot: snap({
            deleting: true,
            xplane: {
              emittedResources: [database, { ...mountTarget, ready: false }],
              blockedResources: [],
              deletingResources: [mountTarget],
              deletedResources: deleted,
            },
          }),
        },
        {
          type: 'snapshot',
          snapshot: snap({
            deleting: true,
            xplane: {
              emittedResources: [database],
              blockedResources: [],
              deletingResources: [],
              deletedResources: [...deleted, mountTarget],
            },
          }),
        },
        { type: 'end' },
      ]),
      { ref, logger },
    );
    expect(frames[1]).toContain('CMS FileSystem');
    expect(frames[1]).toContain('AccessPoint (A) (deleted)');
    expect(frames[1]).toContain('MountTarget0 (A) (deleting)');
    expect(frames[1]).not.toContain('PersistentVolume');
    const last = frames.at(-1) ?? '';
    expect(last).toContain('CMS Database');
    expect(last).toContain('1 resources remaining');
    expect(last).not.toMatch(/CMS FileSystem|AccessPoint|MountTarget0|PersistentVolume/);
  });

  it('distinguishes deleting resources and keeps deleted resources struck through after reconnect', async () => {
    const oldLevel = chalk.level;
    chalk.level = 1;
    try {
      const frames: string[] = [];
      const identity = (nodePath: string) => ({ apiVersion: 'a/v1', kind: 'A', nodePath });
      const logger = Object.assign((frame: string) => frames.push(frame), {
        clear: vi.fn(),
        done: vi.fn(),
      });
      await renderTTY(
        fakeWatcher([
          {
            type: 'snapshot',
            snapshot: snap({
              deleting: true,
              xplane: {
                emittedResources: [{ ...identity('Network'), ready: false }],
                blockedResources: [],
                deletingResources: [identity('Network')],
                deletedResources: [identity('App')],
              },
            }),
          },
          {
            type: 'snapshot',
            snapshot: snap({
              deleting: true,
              xplane: {
                emittedResources: [],
                blockedResources: [],
                deletingResources: [],
                deletedResources: [identity('App'), identity('Network')],
              },
            }),
          },
          { type: 'end' },
        ]),
        { ref, logger },
      );
      const progress = strip(frames[1] ?? '');
      expect(progress).toContain('1 resources remaining · 1 deleting · 1 deleted');
      expect(progress).toContain('Network (A) (deleting)');
      expect(progress).toContain('App (A) (deleted)');
      expect(frames[1]).toContain(`${ESC}[9m`);
      const complete = strip(frames.at(-1) ?? '');
      expect(complete).toContain('0 resources remaining · 0 deleting · 2 deleted');
      expect(complete).toContain('Network (A) (deleted)');
      expect(complete).toContain('App (A) (deleted)');
      expect(complete).toContain('Deleting');
    } finally {
      chalk.level = oldLevel;
    }
  });

  it('preserves the header through real log-update rendering of an oversized tree', async () => {
    const out = Object.assign(new PassThrough(), { rows: 8, columns: 80 });
    const drained = drain(out);
    await renderTTY(
      fakeWatcher([
        {
          type: 'snapshot',
          snapshot: snap({
            deleting: true,
            resourceRefs: Array.from({ length: 30 }, (_, i) => ({
              apiVersion: 'a/v1',
              kind: 'A',
              name: `resource-${String(i).padStart(2, '0')}`,
            })),
          }),
        },
        { type: 'end' },
      ]),
      { ref, out },
    );
    out.end();
    const text = strip(await drained);
    expect(text).toContain('XProject/foo');
    expect(text).toContain('Deleting');
    expect(text).toContain('30 resources remaining');
    expect(text).toContain('more lines');
    expect(text).not.toContain('resource-29');
  });

  it.each([false, true])(
    'restores terminal state when iteration ends or fails (failure=%s)',
    async (failure) => {
      const out = Object.assign(new PassThrough(), { rows: 8, columns: 24 });
      const logger = Object.assign(vi.fn(), { clear: vi.fn(), done: vi.fn() });
      const watcher: XrWatcher = {
        ready: new Promise(() => undefined),
        done: Promise.resolve(),
        stop: () => undefined,
        async *[Symbol.asyncIterator](): AsyncGenerator<XrEvent> {
          yield { type: 'snapshot', snapshot: snap({}) };
          if (failure) throw new Error('watch failed');
        },
      };
      const rendered = renderTTY(watcher, { ref, out, logger });
      if (failure) await expect(rendered).rejects.toThrow('watch failed');
      else await rendered;
      expect(logger.done).toHaveBeenCalledOnce();
      expect(out.listenerCount('resize')).toBe(0);
    },
  );

  it('repaints within resized dimensions and removes the resize listener on completion', async () => {
    const queue = new AsyncQueue<XrEvent>();
    const watcher: XrWatcher = {
      ready: new Promise(() => undefined),
      done: Promise.resolve(),
      stop: () => queue.close(),
      [Symbol.asyncIterator]: () => queue[Symbol.asyncIterator](),
    };
    const frames: string[] = [];
    const logger = Object.assign((frame: string) => frames.push(strip(frame)), {
      clear: vi.fn(),
      done: vi.fn(),
    });
    const out = Object.assign(new PassThrough(), { rows: 8, columns: 24 });
    const rendered = renderTTY(watcher, { ref, out, logger });
    queue.push({
      type: 'snapshot',
      snapshot: snap({
        deleting: true,
        resourceRefs: Array.from({ length: 20 }, (_, i) => ({
          apiVersion: 'a/v1',
          kind: 'A',
          name: `resource-${String(i).padStart(2, '0')}`,
        })),
      }),
    });
    await new Promise((resolve) => setImmediate(resolve));
    const small = frames.at(-1) ?? '';
    expect(small.split('\n').length).toBeLessThanOrEqual(7);
    const clearsBeforeResize = logger.clear.mock.calls.length;
    out.rows = 20;
    out.columns = 80;
    out.emit('resize');
    const large = frames.at(-1) ?? '';
    expect(large.split('\n').length).toBeGreaterThan(small.split('\n').length);
    expect(large.split('\n').length).toBeLessThanOrEqual(19);
    expect(large).toContain('XProject/foo');
    expect(logger.clear).toHaveBeenCalledTimes(clearsBeforeResize + 1);
    queue.push({ type: 'end' });
    queue.close();
    await rendered;
    expect(logger.done).toHaveBeenCalledOnce();
    expect(out.listenerCount('resize')).toBe(0);
  });

  it.each([
    { rows: 9, columns: 20 },
    { rows: 12, columns: 80 },
    { rows: 2, columns: 1 },
    { rows: 1, columns: 80 },
    { rows: 5, columns: 0 },
  ])(
    'keeps large, wide trees inside a $columns-column, $rows-row terminal',
    async ({ rows, columns }) => {
      const frames: string[] = [];
      const logger = Object.assign((frame: string) => frames.push(frame), {
        clear: () => undefined,
        done: vi.fn(),
      });
      const out = Object.assign(new PassThrough(), { rows, columns });
      await renderTTY(
        fakeWatcher([
          {
            type: 'snapshot',
            snapshot: snap({
              deleting: true,
              xplane: {
                emittedResources: Array.from({ length: 30 }, (_, index) => ({
                  apiVersion: 'a/v1',
                  kind: 'Resource',
                  nodePath: `Group/${String(index).padStart(2, '0')}-漢字-👩‍💻-${'long-name'.repeat(10)}`,
                  ready: false,
                })),
                blockedResources: [],
              },
            }),
          },
          { type: 'end' },
        ]),
        { ref, out, logger },
      );
      const frame = frames.at(-1) ?? '';
      const lines = frame ? frame.split('\n') : [];
      expect(lines.length).toBeLessThanOrEqual(rows - 1);
      for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(columns);
      if (rows > 2 && columns > 0) {
        expect(strip(lines[0] ?? '')).toContain('XProject/foo');
        expect(strip(frame)).toContain('more lines');
        expect(strip(frame)).toContain('30 resources');
      }
    },
  );

  it('fits multiline events, status and errors without displacing the header', async () => {
    const frames: string[] = [];
    const logger = Object.assign((frame: string) => frames.push(strip(frame)), {
      clear: () => undefined,
      done: vi.fn(),
    });
    const out = Object.assign(new PassThrough(), { rows: 12, columns: 80 });
    await renderTTY(
      fakeWatcher([
        {
          type: 'snapshot',
          snapshot: snap({
            readyMessage: Array.from({ length: 15 }, (_, i) => `status line ${i}`).join('\n'),
          }),
        },
        {
          type: 'k8s-event',
          event: { type: 'Warning', reason: 'Slow', message: 'line 1\nline 2\nline 3', count: 1 },
        },
        { type: 'error', error: new Error('request failed\nplease retry') },
        { type: 'end' },
      ]),
      { ref, out, logger },
    );
    for (const frame of frames) {
      expect(frame.split('\n').length).toBeLessThanOrEqual(11);
      expect(frame).toContain('XProject/foo');
    }
    expect(frames.at(-1)).toContain('error: request failed\nplease retry');
  });

  it('keeps the newest events within the remaining terminal rows', async () => {
    const frames: string[] = [];
    const logger = Object.assign((frame: string) => frames.push(strip(frame)), {
      clear: () => undefined,
      done: vi.fn(),
    });
    const out = Object.assign(new PassThrough(), { rows: 8, columns: 80 });
    await renderTTY(
      fakeWatcher([
        { type: 'snapshot', snapshot: snap({}) },
        ...Array.from(
          { length: 5 },
          (_, i): XrEvent => ({
            type: 'k8s-event',
            event: { type: 'Normal', reason: `R${i}`, message: `message ${i}`, count: 1 },
          }),
        ),
        { type: 'end' },
      ]),
      { ref, out, logger },
    );
    const frame = frames.at(-1) ?? '';
    expect(frame.split('\n')).toHaveLength(7);
    expect(frame).toContain('XProject/foo');
    expect(frame).toContain('Recent events');
    expect(frame).toContain('R4: message 4');
    expect(frame).not.toContain('R0: message 0');
  });

  it('prioritizes the error footer when only one terminal row is available', async () => {
    const frames: string[] = [];
    const logger = Object.assign((frame: string) => frames.push(strip(frame)), {
      clear: () => undefined,
      done: vi.fn(),
    });
    const out = Object.assign(new PassThrough(), { rows: 2, columns: 80 });
    await renderTTY(
      fakeWatcher([{ type: 'error', error: new Error('request failed') }, { type: 'end' }]),
      { ref, out, logger },
    );
    expect(frames.at(-1)).toBe('error: request failed');
  });

  it('shows the remaining tree, hides stale readiness, and clears resources after deletion', async () => {
    const frames: string[] = [];
    const logger = Object.assign((frame: string) => frames.push(strip(frame)), {
      clear: () => undefined,
      done: vi.fn(),
    });
    await renderTTY(
      fakeWatcher([
        {
          type: 'snapshot',
          snapshot: snap({
            deleting: true,
            ready: true,
            readyReason: 'Available',
            readyMessage: 'Everything is ready',
            xplane: {
              emittedResources: [
                {
                  apiVersion: 'a/v1',
                  kind: 'VPC',
                  nodePath: 'Network/VPC',
                  name: 'vpc-1',
                  namespace: 'default',
                  ready: true,
                },
              ],
              blockedResources: [
                { apiVersion: 'a/v1', kind: 'B', nodePath: 'NotEmitted', waitingFor: ['VPC'] },
              ],
            },
          }),
        },
        {
          type: 'snapshot',
          snapshot: snap({
            deleting: true,
            xplane: { emittedResources: [], blockedResources: [] },
          }),
        },
        { type: 'deleted' },
        { type: 'end' },
      ]),
      { ref, logger },
    );
    expect(frames[1]).toContain('Deleting');
    expect(frames[1]).toContain('1 resources remaining');
    expect(frames[1]).toContain('Remaining resources');
    expect(frames[1]).toContain('⏳ VPC (VPC) default/vpc-1');
    expect(frames[1]).not.toMatch(/Ready|Available|Everything|ready|NotEmitted|waiting for/);
    expect(frames[2]).toContain('0 resources remaining');
    expect(frames[2]).not.toContain('vpc-1');
    expect(frames.at(-1)).toBe('XProject/foo Deleted');
    expect(logger.done).toHaveBeenCalledOnce();
  });

  it('renders header, tree, progress and event tail; clears on end', async () => {
    const frames: string[] = [];
    const logger = Object.assign(
      (frame: string) => {
        frames.push(frame);
      },
      { clear: () => undefined, done: () => undefined },
    );
    const events: XrEvent[] = [
      {
        type: 'snapshot',
        snapshot: snap({
          ready: false,
          readyReason: 'Waiting',
          readyMessage: 'reconciling',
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
      },
      {
        type: 'k8s-event',
        event: {
          type: 'Warning',
          reason: 'Slow',
          message: 'still going',
          count: 2,
          lastTimestamp: '2024-01-01T00:00:00Z',
          involvedKind: 'XProject',
          involvedName: 'foo',
        },
      },
      { type: 'error', error: new Error('blip') },
      { type: 'ready', snapshot: snap({ ready: true, readyReason: 'Available' }) },
      { type: 'end' },
    ];
    await renderTTY(fakeWatcher(events), { ref, eventTailSize: 5, logger });
    const last = strip(frames[frames.length - 1] ?? '');
    expect(last).toMatch(/XProject\/foo/);
    expect(frames.some((f) => /Resources/.test(strip(f)))).toBe(true);
    expect(frames.some((f) => /Recent events/.test(strip(f)))).toBe(true);
    expect(
      frames.some(
        (f) => /CMS Database\/Security Group/.test(strip(f)) || /Security Group/.test(strip(f)),
      ),
    ).toBe(true);
    expect(frames.some((f) => /error: blip/.test(strip(f)))).toBe(true);
  });

  it('shows a placeholder while waiting for the first snapshot', async () => {
    const frames: string[] = [];
    const logger = Object.assign(
      (frame: string) => {
        frames.push(frame);
      },
      { clear: () => undefined, done: () => undefined },
    );
    await renderTTY(fakeWatcher([{ type: 'end' }]), { ref, logger });
    expect(strip(frames[0] ?? '')).toMatch(/waiting for first observation/);
  });

  it('trims the events tail to eventTailSize', async () => {
    const frames: string[] = [];
    const logger = Object.assign(
      (frame: string) => {
        frames.push(frame);
      },
      { clear: () => undefined, done: () => undefined },
    );
    const events: XrEvent[] = Array.from({ length: 5 }, (_, i) => ({
      type: 'k8s-event' as const,
      event: { type: 'Normal', reason: `R${i}`, message: `m${i}`, count: 1 },
    }));
    events.push({ type: 'end' });
    await renderTTY(fakeWatcher(events), { ref, eventTailSize: 2, logger });
    const last = strip(frames[frames.length - 1] ?? '');
    expect(last).toMatch(/R3/);
    expect(last).toMatch(/R4/);
    expect(last).not.toMatch(/R0/);
  });
});

describe('selectRenderer / runRenderer', () => {
  it('picks tty when stream.isTTY is true', () => {
    expect(selectRenderer({ isTTY: true } as NodeJS.WriteStream)).toBe('tty');
    expect(selectRenderer({} as NodeJS.WritableStream)).toBe('ci');
  });

  it('runRenderer respects an explicit mode', async () => {
    const out = new PassThrough();
    const drained = drain(out);
    await runRenderer(fakeWatcher([{ type: 'end' }]), {
      ref,
      mode: 'ci',
      out: out as unknown as NodeJS.WriteStream,
    });
    out.end();
    expect(await drained).toMatch(/watching/);
  });

  it('runRenderer auto-selects based on stream.isTTY', async () => {
    const out = new PassThrough();
    const drained = drain(out);
    await runRenderer(fakeWatcher([{ type: 'end' }]), {
      ref,
      out: out as unknown as NodeJS.WriteStream,
    });
    out.end();
    expect(await drained).toMatch(/watching/);
  });

  it('runRenderer with mode=tty and eventTailSize uses the TTY renderer', async () => {
    const out = new PassThrough();
    (out as unknown as { isTTY: boolean }).isTTY = true;
    const events: XrEvent[] = [
      { type: 'snapshot', snapshot: snap({ ready: true }) },
      { type: 'end' },
    ];
    // Drain in the background to avoid backpressure issues.
    out.on('data', () => undefined);
    await runRenderer(fakeWatcher(events), {
      ref,
      mode: 'tty',
      eventTailSize: 3,
      out: out as unknown as NodeJS.WriteStream,
    });
    out.end();
  });

  it('runRenderer forwards noColor to the CI renderer', async () => {
    const out = new PassThrough();
    const drained = drain(out);
    await runRenderer(fakeWatcher([{ type: 'end' }]), {
      ref,
      mode: 'ci',
      noColor: true,
      out,
    });
    out.end();
    const text = await drained;
    // The "watching …" header must still appear, but with no ANSI escapes.
    expect(text).toMatch(/watching XProject\/foo/);
    expect(text).not.toMatch(new RegExp(`${ESC}\\[`));
  });
});

describe('renderCI noColor', () => {
  it('strips ANSI escapes from every emitted line', async () => {
    const out = new PassThrough();
    const drained = drain(out);
    const events: XrEvent[] = [
      { type: 'snapshot', snapshot: snap({ readyReason: 'Waiting' }) },
      { type: 'ready', snapshot: snap({ ready: true }) },
      { type: 'end' },
    ];
    await renderCI(fakeWatcher(events), { ref, out, heartbeatMs: 0, noColor: true });
    out.end();
    const text = await drained;
    expect(text).toMatch(/watching XProject\/foo/);
    expect(text).toMatch(/is Ready/);
    expect(text).not.toMatch(new RegExp(`${ESC}\\[`));
  });
});
