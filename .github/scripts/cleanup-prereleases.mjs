import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { expiredOciDigests, planNpm, planOci, prNumber } from './prerelease-retention.mjs';

const exec = promisify(execFile);

const repository = 'sv-oss/xplane';
const image = 'ghcr.io/sv-oss/function-xplane';
const packageApi = '/orgs/sv-oss/packages/container/function-xplane/versions';
const dryRun = process.env.DRY_RUN;
const registry = process.env.CLEANUP_REGISTRY;
const retentionInput = process.env.RETENTION_DAYS ?? '';
const retentionDays = retentionInput === '' ? null : Number(retentionInput);
if (
  retentionDays !== null &&
  (!/^(0|[1-9]\d*)$/.test(retentionInput) || !Number.isSafeInteger(retentionDays))
) {
  throw new Error('RETENTION_DAYS must be blank or a non-negative integer');
}
if (!['true', 'false'].includes(dryRun)) throw new Error('DRY_RUN must be true or false');
if (!['npm', 'oci'].includes(registry)) throw new Error('CLEANUP_REGISTRY must be npm or oci');
if (process.env.GITHUB_REPOSITORY !== repository) throw new Error('Unexpected cleanup repository');

function command(program, args) {
  return execFileSync(program, args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
  });
}

function github(path) {
  return JSON.parse(command('gh', ['api', path]));
}

function pullRequests(numbers) {
  if (retentionDays === 0) return new Map();
  return new Map(
    [...new Set(numbers.filter(Boolean))].map((number) => [
      number,
      github(`/repos/${repository}/pulls/${number}`),
    ]),
  );
}

function apply(description, program, args) {
  console.log(`- ${dryRun === 'true' ? 'DRY RUN' : 'Applying'}: ${description}`);
  if (dryRun === 'false') {
    command(program, args);
    console.log(`- Completed: ${description}`);
  }
}

console.log(
  `## ${registry.toUpperCase()} prerelease cleanup (${dryRun === 'true' ? 'dry run' : 'apply'})`,
);
console.log(
  retentionDays === null
    ? 'Using the default retention policy.'
    : retentionDays === 0
      ? 'Forced cleanup: all PR previews are eligible, including open PRs.'
      : `Retention override: ${retentionDays} days.`,
);
const now = Date.now();
if (registry === 'npm') {
  const packages = [];
  for (const name of ['core', 'codegen', 'devtools', 'function', 'utils']) {
    const response = await fetch(`https://registry.npmjs.org/@xplane%2F${name}`, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`npm metadata for @xplane/${name}: HTTP ${response.status}`);
    const metadata = await response.json();
    if (metadata.name !== `@xplane/${name}`) {
      throw new Error(`Unexpected npm package in cleanup inventory for @xplane/${name}`);
    }
    packages.push(metadata);
  }
  const prs = pullRequests(
    packages.flatMap((metadata) => Object.values(metadata['dist-tags']).map(prNumber)),
  );
  const actions = planNpm(packages, prs, now, retentionDays);
  for (const action of actions) {
    apply(`Remove ${action.package} tag ${action.tag}`, 'npm', [
      'dist-tag',
      'rm',
      action.package,
      action.tag,
    ]);
  }
  console.log(
    `\n${actions.length} npm cleanup actions ${dryRun === 'true' ? 'planned' : 'completed'}.`,
  );
} else {
  const pages = JSON.parse(
    command('gh', ['api', '--paginate', '--slurp', `${packageApi}?per_page=100`]),
  );
  const images = pages.flat().map((version) => ({
    id: version.id,
    digest: version.name,
    tags: version.metadata.container.tags,
    createdAt: version.created_at,
  }));
  const prs = pullRequests(
    images.flatMap((version) => version.tags.map((tag) => prNumber(tag.slice(1)))),
  );
  const manifests = new Map();
  const expired = expiredOciDigests(images, prs, now, retentionDays);
  const pending = expired.size ? images.map((version) => version.digest) : [];
  console.log(
    expired.size
      ? `Found ${expired.size} expired indexes; inspecting ${images.length} package versions.`
      : 'No expired OCI builds; skipping manifest inspection.',
  );

  async function inspectManifest(digest) {
    if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error(`Unexpected OCI digest: ${digest}`);
    const { stdout } = await exec(
      'docker',
      ['buildx', 'imagetools', 'inspect', '--raw', `${image}@${digest}`],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30_000 },
    );
    const manifest = JSON.parse(stdout);
    if (manifest.schemaVersion !== 2) throw new Error(`Unsupported OCI manifest for ${digest}`);
    const isIndex = [
      'application/vnd.oci.image.index.v1+json',
      'application/vnd.docker.distribution.manifest.list.v2+json',
    ].includes(manifest.mediaType);
    const isImage = [
      'application/vnd.oci.image.manifest.v1+json',
      'application/vnd.docker.distribution.manifest.v2+json',
    ].includes(manifest.mediaType);
    if (
      (isIndex && !Array.isArray(manifest.manifests)) ||
      (isImage && (!manifest.config?.digest || !Array.isArray(manifest.layers))) ||
      (!isIndex && !isImage)
    ) {
      throw new Error(`Invalid or unsupported OCI manifest for ${digest}`);
    }
    return isIndex ? manifest.manifests.map((child) => child.digest) : [];
  }

  while (pending.length) {
    const batch = [...new Set(pending.splice(0, 6))].filter((digest) => !manifests.has(digest));
    const results = await Promise.all(
      batch.map(async (digest) => [digest, await inspectManifest(digest)]),
    );
    for (const [digest, children] of results) {
      manifests.set(digest, children);
      pending.push(...children);
    }
    if (batch.length) {
      console.log(`Inspected ${manifests.size} manifests; ${pending.length} references queued.`);
    }
  }
  const actions = planOci(images, prs, manifests, now, retentionDays);
  for (const version of actions) {
    apply(
      `Delete ${image}@${version.digest} (${version.tags.join(', ') || 'untagged child'})`,
      'gh',
      ['api', '--method', 'DELETE', `${packageApi}/${version.id}`],
    );
  }
  console.log(
    `\n${actions.length} OCI versions ${dryRun === 'true' ? 'planned for deletion' : 'deleted'}.`,
  );
}
