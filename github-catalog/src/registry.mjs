// A nomination is not an approval. Only locally reviewed records may enter the worker.
const repoUrl = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9_.-]{1,100})\/?$/;
const reservedOwners = new Set(['apps', 'collections', 'enterprise', 'events', 'features', 'marketplace',
  'new', 'notifications', 'orgs', 'search', 'security', 'settings', 'sponsors', 'topics', 'trending']);
const policies = new Set(['approved', 'metadata-only']);

export function parseRepositoryUrl(value) {
  if (typeof value !== 'string' || value.length > 160) return null;
  const path = repoUrl.exec(value);
  // JS's $ also matches before a terminal newline. Require a full match.
  if (!path || path[0] !== value) return null;
  const [, owner, repo] = path;
  if (owner.includes('--') || reservedOwners.has(owner.toLowerCase()) ||
      repo === '.' || repo === '..' || /\.git$/i.test(repo)) return null;
  return { owner, repo, key: `${owner.toLowerCase()}/${repo.toLowerCase()}`, repoUrl: `https://github.com/${owner}/${repo}` };
}

export function repositoryId(id) {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0 ? String(id) : null;
  return typeof id === 'string' && /^[1-9][0-9]{0,15}$/.test(id) &&
    Number.isSafeInteger(Number(id)) && String(Number(id)) === id ? id : null;
}

export function nomination(value, source) {
  if (source !== 'submission' && source !== 'github-topic' && source !== 'seed-review') return null;
  const parsed = parseRepositoryUrl(value);
  return parsed && { ...parsed, state: 'pending', source };
}

// Fixed, review-only search paths: never auto-add results, even verified topic hits.
export function discoveryPath(topic, page = 1) {
  if (!['world-of-warcraft', 'wow-addon'].includes(topic) || !Number.isInteger(page) || page < 1 || page > 5) {
    throw new Error('Invalid discovery query');
  }
  const query = new URLSearchParams({ q: `topic:${topic} fork:false archived:false`, sort: 'updated', per_page: '30', page: String(page) });
  return `/search/repositories?${query}`;
}

export function discoveryNominations(document) {
  if (!Array.isArray(document?.items) || document.items.length > 30) throw new Error('Invalid discovery page');
  const found = new Map();
  for (const item of document.items) {
    if (item?.fork !== false || item.private !== false || item.archived !== false) continue;
    const id = repositoryId(item.id);
    const candidate = nomination(item.html_url, 'github-topic');
    if (!id || !candidate || item.full_name?.toLowerCase?.() !== candidate.key || found.has(id)) continue;
    found.set(id, { id, ...candidate });
  }
  return [...found.values()];
}

function text(v, max, required = true) {
  return typeof v === 'string' && Buffer.byteLength(v) <= max && !/[\x00-\x1f\x7f]/.test(v) &&
    (!required || v.trim().length > 0);
}

// Verification takes the curated review and a fresh REST repository object for that exact path.
// Renames, transfers, privacy/fork changes and unresolved rights require local review, not redirects.
export function verifyReview(review, repository) {
  const path = parseRepositoryUrl(review?.repoUrl);
  const id = repositoryId(review?.id);
  const reported = parseRepositoryUrl(repository?.html_url);
  if (!path || !id || review.state !== 'reviewed' || !policies.has(review.policy) ||
      !text(review.title, 100) || !text(review.author, 100) || !text(review.provenance, 512) ||
      !text(review.distribution, 512) || !text(review.description ?? '', 512, false) ||
      !reported || reported.repoUrl !== path.repoUrl || repository.full_name !== `${path.owner}/${path.repo}` ||
      repositoryId(repository.id) !== id || repository.private !== false || repository.fork !== false ||
      (review.policy === 'approved' && (repository.archived !== false || review.directAuthorAssets !== true))) {
    throw new Error('Repository review or identity needs verification');
  }
  const license = review.license;
  if (license !== null && !text(license, 64) ||
      (review.policy === 'approved' && (license === null || license === 'NOASSERTION') && review.explicitPermission !== true)) {
    throw new Error('Release-link rights need verification');
  }
  return {
    id, repoId: id, owner: reported.owner, repo: reported.repo, title: review.title,
    description: review.description ?? '', author: review.author, license, policy: review.policy,
    repoUrl: reported.repoUrl, provenance: review.provenance, distribution: review.distribution,
  };
}

export function approvedIndex(projects) {
  if (!Array.isArray(projects) || projects.length > 256) throw new Error('Registry exceeds limit');
  const indexed = new Map();
  const paths = new Set();
  for (const row of projects) {
    const path = parseRepositoryUrl(row?.repoUrl);
    const id = repositoryId(row?.id);
    if (!path || !id || row.repoId !== id || !policies.has(row.policy) ||
        path.owner !== row.owner || path.repo !== row.repo || indexed.has(id) || paths.has(path.key)) {
      throw new Error('Conflicting or unreviewed repository identity');
    }
    indexed.set(id, row);
    paths.add(path.key);
  }
  return indexed;
}
