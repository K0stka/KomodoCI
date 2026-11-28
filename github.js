import { createPrivateKey, sign } from 'node:crypto';
import { validRepo } from './events.js';

const origin = 'https://api.github.com';
const cacheTime = 60_000;

export function githubCatalog({ appId, privateKey, installations, fetcher = fetch }) {
  if (!appId || !privateKey || !installations?.size) return null;
  if (!/^[1-9]\d*$/.test(appId)) throw new Error('GITHUB_APP_ID must be a numeric GitHub App ID.');
  let key;
  try {
    key = createPrivateKey(Buffer.from(privateKey, 'base64'));
    if (key.asymmetricKeyType !== 'rsa') throw new Error();
  } catch {
    throw new Error('GITHUB_APP_PRIVATE_KEY_BASE64 must be a base64-encoded RSA private key.');
  }

  const tokens = new Map();
  const refCache = new Map();
  let inventory;

  function jwt() {
    const now = Math.floor(Date.now() / 1000);
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const message = encode({ alg: 'RS256', typ: 'JWT' }) + '.' +
      encode({ iat: now - 60, exp: now + 540, iss: appId });
    return message + '.' + sign('RSA-SHA256', Buffer.from(message), key).toString('base64url');
  }

  async function request(path, token, body) {
    const response = await fetcher(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'User-Agent': 'KomodoCI',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error('GitHub API returned HTTP ' + response.status);
    return { data: await response.json(), more: /rel="next"/.test(response.headers.get('link') || '') };
  }

  async function tokenFor(id) {
    const cached = tokens.get(id);
    if (cached?.expires > Date.now() + 60_000) return cached.token;
    const { data } = await request(`/app/installations/${id}/access_tokens`, jwt(), {
      permissions: { contents: 'read', metadata: 'read' },
    });
    if (typeof data?.token !== 'string') throw new Error('Invalid GitHub installation token response.');
    tokens.set(id, { token: data.token, expires: Date.parse(data.expires_at) });
    return data.token;
  }

  async function pages(path, token, select = data => data) {
    const items = [];
    for (let page = 1; ; page++) {
      const { data, more } = await request(`${path}?per_page=100&page=${page}`, token);
      const rows = select(data);
      if (!Array.isArray(rows)) throw new Error('Invalid GitHub list response.');
      items.push(...rows);
      if (!more) return items;
    }
  }

  async function loadRepositories() {
    const results = await Promise.allSettled([...installations].map(async id => {
      const repos = await pages('/installation/repositories', await tokenFor(id), data => data.repositories);
      return repos.filter(repo => typeof repo.full_name === 'string' && validRepo.test(repo.full_name))
        .map(repo => ({
          name: repo.full_name,
          defaultBranch: typeof repo.default_branch === 'string' ? repo.default_branch : null,
          id,
        }));
    }));
    if (results.every(result => result.status === 'rejected')) throw new Error('GitHub repository discovery failed.');
    return new Map(results.filter(result => result.status === 'fulfilled').flatMap(result =>
      result.value.map(repo => [repo.name.toLowerCase(), repo])));
  }

  async function repositories() {
    if (!inventory || inventory.expires <= Date.now()) {
      const current = { value: loadRepositories(), expires: Date.now() + cacheTime };
      inventory = current;
      try {
        await current.value;
      } catch (error) {
        if (inventory === current) inventory = undefined;
        throw error;
      }
    }
    return inventory.value;
  }

  return {
    async repositories() {
      return [...(await repositories()).values()].map(({ name, defaultBranch }) => ({ name, defaultBranch }));
    },
    async refs(repo, kind) {
      const entry = (await repositories()).get(repo);
      if (!entry) return [];
      const cacheKey = repo + ':' + kind;
      const cached = refCache.get(cacheKey);
      if (cached?.expires > Date.now()) return cached.names;
      const path = entry.name.split('/').map(encodeURIComponent).join('/');
      const items = await pages(`/repos/${path}/${kind}`, await tokenFor(entry.id));
      const names = items.map(item => item.name).filter(name => typeof name === 'string');
      refCache.set(cacheKey, { names, expires: Date.now() + cacheTime });
      return names;
    },
  };
}
