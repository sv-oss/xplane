const DAY = 24 * 60 * 60 * 1000;
const VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-pr\.([1-9]\d*)\.[1-9]\d*\.[1-9]\d*$/;

export function prNumber(version) {
  return VERSION.exec(version)?.[1] ?? null;
}

function age(timestamp, now) {
  const date = Date.parse(timestamp);
  if (!Number.isFinite(date)) throw new Error(`Invalid retention timestamp: ${timestamp}`);
  return (now - date) / DAY;
}

function closedAge(prs, number, now) {
  const pr = prs.get(number);
  if (pr?.state === 'open') return null;
  if (pr?.state !== 'closed') throw new Error(`Missing or invalid state for PR #${number}`);
  return age(pr.closed_at, now);
}

export function planNpm(packages, prs, now, retentionDays = null) {
  const actions = [];
  for (const metadata of packages) {
    for (const [tag, version] of Object.entries(metadata['dist-tags'])) {
      const number = prNumber(version);
      if (
        number &&
        tag === `pr-${number}` &&
        (retentionDays === 0 || closedAge(prs, number, now) >= (retentionDays ?? 7))
      ) {
        actions.push({ package: metadata.name, tag });
      }
    }
  }
  return actions;
}

function reachable(roots, manifests) {
  const result = new Set();
  const pending = [...roots];
  while (pending.length) {
    const digest = pending.pop();
    if (result.has(digest)) continue;
    result.add(digest);
    const children = manifests.get(digest);
    if (!children) throw new Error(`Missing manifest inventory for ${digest}`);
    pending.push(...children);
  }
  return result;
}

export function expiredOciDigests(images, prs, now, retentionDays = null) {
  const groups = new Map();
  for (const image of images) {
    const versions = image.tags.filter((tag) => tag.startsWith('v') && prNumber(tag.slice(1)));
    const number = versions.length
      ? prNumber(versions[0].slice(1))
      : retentionDays === 0
        ? /^pr-([1-9]\d*)$/.exec(image.tags[0])?.[1]
        : null;
    if (!number) continue;
    if (
      !image.tags.every(
        (tag) =>
          tag === `pr-${number}` || (tag.startsWith('v') && prNumber(tag.slice(1)) === number),
      )
    ) {
      continue;
    }
    if (!groups.has(number)) groups.set(number, []);
    groups.get(number).push(image);
  }

  const expired = new Set();
  for (const [number, builds] of groups) {
    if (retentionDays === 0) {
      for (const image of builds) expired.add(image.digest);
      continue;
    }
    const closed = closedAge(prs, number, now);
    builds.sort((a, b) => age(a.createdAt, now) - age(b.createdAt, now) || b.id - a.id);
    for (const [index, image] of builds.entries()) {
      const old = age(image.createdAt, now);
      if (
        closed === null
          ? index >= 3 && old >= (retentionDays ?? 7) && !image.tags.includes(`pr-${number}`)
          : closed >= (retentionDays ?? 30) && old >= (retentionDays ?? 30)
      ) {
        expired.add(image.digest);
      }
    }
  }
  return expired;
}

export function planOci(images, prs, manifests, now, retentionDays = null) {
  const expired = expiredOciDigests(images, prs, now, retentionDays);
  if (!expired.size) return [];
  const owned = reachable(expired, manifests);
  const roots = images
    .filter(
      (image) => !expired.has(image.digest) && (!owned.has(image.digest) || image.tags.length > 0),
    )
    .map((image) => image.digest);
  const protectedDigests = reachable(roots, manifests);
  const candidates = new Map(
    images
      .filter((image) => owned.has(image.digest) && !protectedDigests.has(image.digest))
      .map((image) => [image.digest, image]),
  );

  // Delete every parent before its children, so a failed deletion cannot strand a live index.
  const parents = new Map([...candidates.keys()].map((digest) => [digest, 0]));
  for (const digest of candidates.keys()) {
    for (const child of manifests.get(digest)) {
      if (parents.has(child)) parents.set(child, parents.get(child) + 1);
    }
  }
  const pending = [...candidates.keys()].filter((digest) => parents.get(digest) === 0);
  const actions = [];
  while (pending.length) {
    const digest = pending.shift();
    actions.push(candidates.get(digest));
    for (const child of manifests.get(digest)) {
      if (!parents.has(child)) continue;
      parents.set(child, parents.get(child) - 1);
      if (parents.get(child) === 0) pending.push(child);
    }
  }
  if (actions.length !== candidates.size) throw new Error('Cyclic OCI manifest references');
  return actions;
}
