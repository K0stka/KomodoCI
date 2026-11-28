import { createHmac } from 'node:crypto';

export const validRepo = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i;
export const events = new Set(['push', 'tag', 'release', 'merge']);

export function mappingName({ repo, event, ref }) {
  const label = event[0].toUpperCase() + event.slice(1);
  return [repo, label, ref].filter(Boolean).join(' · ');
}

export function repoToken(secret, repo) {
  return createHmac('sha256', secret).update(repo.toLowerCase()).digest('hex');
}

export function githubEvent(type, payload) {
  const repo = payload?.repository?.full_name;
  if (typeof repo !== 'string' || repo.length > 200 || !validRepo.test(repo)) return null;
  const result = (event, ref) =>
    typeof ref === 'string' && ref && ref.length <= 1024 ? { repo: repo.toLowerCase(), event, ref } : null;

  if (type === 'push' && payload.deleted === false && typeof payload.ref === 'string') {
    if (payload.ref.startsWith('refs/heads/')) return result('push', payload.ref.slice(11));
    if (payload.ref.startsWith('refs/tags/')) return result('tag', payload.ref.slice(10));
  }
  if (type === 'release' && payload.action === 'published') {
    return result('release', payload.release?.tag_name);
  }
  if (type === 'pull_request' && payload.action === 'closed' && payload.pull_request?.merged === true) {
    return result('merge', payload.pull_request.base?.ref);
  }
  return null;
}

export function matchesRef(pattern, ref) {
  if (!pattern) return true;
  const characters = Array.from(ref);
  // Treat everything except * and ? literally. Match across branch-name slashes.
  // Dynamic programming keeps runtime bounded even for patterns with many wildcards.
  let previous = Array(characters.length + 1).fill(false);
  previous[0] = true;
  for (const character of pattern) {
    const next = [character === '*' && previous[0]];
    for (let index = 1; index <= characters.length; index++) {
      next[index] = character === '*'
        ? previous[index] || next[index - 1]
        : (character === '?' || character === characters[index - 1]) && previous[index - 1];
    }
    previous = next;
  }
  return previous[characters.length];
}
