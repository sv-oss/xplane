import chalk from 'chalk';
import { createLogUpdate } from 'log-update';
import sliceAnsi from 'slice-ansi';
import stringWidth from 'string-width';
import { buildTree, type ResourceTree, type TreeNode } from '../watcher/tree.js';
import type { KubernetesEvent, XrEvent, XrRef, XrSnapshot } from '../watcher/types.js';
import type { XrWatcher } from '../watcher/xr-watcher.js';
import { formatHeader, formatProgress, statusGlyph } from './format.js';

export interface TtyRendererOptions {
  ref: XrRef;
  /** Destination stream. Missing terminal dimensions default to 80 columns and 24 rows. */
  out?: NodeJS.WritableStream & Partial<Pick<NodeJS.WriteStream, 'rows' | 'columns'>>;
  /** Maximum number of recent Kubernetes events shown in the tail. Defaults to 5. */
  eventTailSize?: number;
  /** Allows callers (and tests) to provide a custom `log-update` instance. */
  logger?: { (frame: string): void; clear: () => void; done: () => void };
}

/**
 * Live full-screen renderer using `log-update` to repaint a single frame.
 * Resolves when the watcher ends.
 */
export async function renderTTY(watcher: XrWatcher, opts: TtyRendererOptions): Promise<void> {
  const out = opts.out ?? process.stdout;
  const logger = opts.logger ?? createLogUpdate(out);
  const tailSize = opts.eventTailSize ?? 5;
  const events: KubernetesEvent[] = [];
  let snapshot: XrSnapshot | undefined;
  let lastError: Error | undefined;
  let deleted = false;
  let previousHeight: number | undefined;

  const repaint = () => {
    const frame = deleted
      ? `${chalk.bold(`${opts.ref.kind}/${opts.ref.name}`)} ${chalk.green('Deleted')}`
      : renderFrame(opts.ref, snapshot, events, lastError, out.rows, out.columns);
    const height = frame ? frame.split('\n').length : 0;
    // Incremental patches do not shift unchanged suffix rows when the height changes.
    if (previousHeight !== undefined && previousHeight !== height) logger.clear();
    logger(frame);
    previousHeight = height;
  };
  const onResize = () => {
    logger.clear();
    previousHeight = undefined;
    repaint();
  };
  out.on('resize', onResize);

  try {
    repaint();
    for await (const ev of watcher as AsyncIterable<XrEvent>) {
      if (ev.type === 'snapshot') {
        snapshot = ev.snapshot;
        repaint();
      } else if (ev.type === 'k8s-event') {
        events.push(ev.event);
        if (events.length > tailSize) events.splice(0, events.length - tailSize);
        repaint();
      } else if (ev.type === 'error') {
        lastError = ev.error;
        repaint();
      } else if (ev.type === 'ready') {
        snapshot = ev.snapshot;
        repaint();
      } else if (ev.type === 'deleted') {
        deleted = true;
        repaint();
      } else {
        return;
      }
    }
  } finally {
    out.off('resize', onResize);
    logger.done();
  }
}

function renderFrame(
  ref: XrRef,
  snapshot: XrSnapshot | undefined,
  events: KubernetesEvent[],
  err: Error | undefined,
  rows: number | undefined,
  columns: number | undefined,
): string {
  const lines: string[] = [];
  if (snapshot) {
    lines.push(formatHeader(snapshot, ref));
    const tree = buildTree(snapshot);
    if (snapshot.deleting) {
      const deleting = snapshot.xplane?.deletingResources?.length ?? 0;
      const deleted = snapshot.xplane?.deletedResources?.length ?? 0;
      lines.push(
        `  ${tree.stats.total} resources remaining${deleting || deleted ? ` · ${deleting} deleting · ${deleted} deleted` : ''}`,
      );
    } else if (tree.stats.total > 0) {
      lines.push(
        `  ${formatProgress(tree.stats.ready, tree.stats.total, tree.stats.blocked)}  ${chalk.dim(`(source: ${tree.source})`)}`,
      );
    }
    if (snapshot.readyMessage && !snapshot.deleting) {
      lines.push(chalk.dim(`  ${snapshot.readyMessage}`));
    }
    if (tree.roots.length > 0) {
      lines.push('');
      lines.push(
        chalk.bold(snapshot.deleting ? 'Remaining resources and deletion history' : 'Resources'),
      );
      renderTreeLines(tree, lines);
    }
  } else {
    lines.push(chalk.dim(`waiting for first observation of ${ref.kind}/${ref.name}…`));
  }

  const errLines: string[] = [];
  if (err) {
    errLines.push('');
    errLines.push(chalk.red(`error: ${err.message}`));
  }

  const eventLines: string[] = [];
  if (events.length > 0) {
    eventLines.push('');
    eventLines.push(chalk.bold('Recent events'));
    for (const e of events) eventLines.push(`  ${formatEventLine(e)}`);
  }

  // log-update appends a newline and clips oversized frames from the top.
  const height = Math.max(0, (rows ?? 24) - 1);
  const width = columns ?? 80;
  if (height === 0 || width <= 0) return '';

  const body = lines.flatMap((line) => line.split(/\r?\n/));
  const footer = errLines.flatMap((line) => line.split(/\r?\n/)).slice(-height);
  const bodyRows = height - footer.length;
  if (body.length > bodyRows) {
    const keep = Math.max(0, bodyRows - 1);
    const hidden = body.length - keep;
    body.splice(keep);
    if (bodyRows > 0) body.push(chalk.dim(`  … ${hidden} more lines (enlarge terminal)`));
  }

  const tail = eventLines.flatMap((line) => line.split(/\r?\n/));
  const available = height - body.length - footer.length;
  if (available <= 2) {
    tail.length = 0;
  } else if (tail.length > available) {
    const kept = tail.slice(-(available - 2));
    tail.splice(0, tail.length, '', chalk.bold('Recent events'), ...kept);
  }

  return [...body, ...tail, ...footer]
    .map((line) => (stringWidth(line) > width ? `${sliceAnsi(line, 0, width - 1)}…` : line))
    .join('\n');
}

function renderTreeLines(tree: ResourceTree, out: string[]): void {
  for (const root of tree.roots) renderNode(root, '', true, out);
}

function renderNode(node: TreeNode, prefix: string, isLast: boolean, out: string[]): void {
  const branch = prefix === '' ? '' : isLast ? '└─ ' : '├─ ';
  const state = node.blocked ? 'blocked' : node.ready ? 'ready' : 'pending';
  const meta = node.kind ? chalk.dim(` (${node.kind})`) : '';
  const nameDetail = node.name
    ? chalk.dim(node.namespace ? ` ${node.namespace}/${node.name}` : ` ${node.name}`)
    : '';
  const waiting =
    node.waitingFor && node.waitingFor.length > 0
      ? chalk.dim(`  waiting for ${node.waitingFor.join(', ')}`)
      : '';
  const label = `${node.label}${meta}${nameDetail}`;
  const display = node.deleted
    ? `${chalk.dim(chalk.strikethrough(label))} ${chalk.dim('(deleted)')}`
    : node.deleting
      ? `${chalk.yellow(label)} ${chalk.yellow('(deleting)')}`
      : `${label}${waiting}`;
  const glyph = node.deleted ? chalk.dim('✔') : statusGlyph(state);
  out.push(`${prefix}${branch}${glyph} ${display}`);
  const childPrefix = prefix + (prefix === '' ? '  ' : isLast ? '   ' : '│  ');
  for (let i = 0; i < node.children.length; i++) {
    renderNode(node.children[i] as TreeNode, childPrefix, i === node.children.length - 1, out);
  }
}

function formatEventLine(ev: KubernetesEvent): string {
  const color = ev.type === 'Warning' ? chalk.yellow : chalk.dim;
  const t = ev.lastTimestamp ? new Date(ev.lastTimestamp).toISOString().slice(11, 19) : '';
  const target = ev.involvedKind ? `${ev.involvedKind}/${ev.involvedName ?? '?'} ` : '';
  return color(`${t} ${target}${ev.reason}: ${ev.message}`).trim();
}
