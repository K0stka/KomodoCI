import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { events, githubEvent, mappingName, repoToken, validRepo } from './events.js';
import { komodoClient, operations } from './komodo.js';
import { githubCatalog } from './github.js';
import { openStore } from './store.js';

const env = process.env;
const basicUser = env.DASHBOARD_USERNAME;
const basicPassword = env.DASHBOARD_PASSWORD;
const installationIds = env.GITHUB_APP_INSTALLATION_IDS?.split(',').map(id => id.trim()).filter(Boolean);
if (installationIds?.some(id => !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) {
  throw new Error('GITHUB_APP_INSTALLATION_IDS must contain comma-separated GitHub installation IDs.');
}
const trustedInstallations = installationIds && new Set(installationIds.map(Number));
const catalog = githubCatalog({
  appId: env.GITHUB_APP_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY_BASE64, installations: trustedInstallations,
});
const refKind = event => event === 'push' || event === 'merge' ? 'branches' : 'tags';
if (Boolean(basicUser) !== Boolean(basicPassword) || basicUser?.includes(':')) {
  throw new Error('Set both dashboard credentials and use a username without a colon.');
}
const scriptAction = (basicUser || env.TRUST_PRIVATE_DASHBOARD_NETWORK === 'true')
  ? env.KOMODO_SCRIPT_ACTION?.trim()
  : undefined;
const komodo = komodoClient({ url: env.KOMODO_URL, key: env.KOMODO_API_KEY, secret: env.KOMODO_API_SECRET, scriptAction });
const komodoWebUrl = env.KOMODO_WEB_URL || env.KOMODO_URL;
const komodoWebOrigin = komodoWebUrl ? new URL(komodoWebUrl) : null;
if (komodoWebOrigin && !['http:', 'https:'].includes(komodoWebOrigin.protocol)) {
  throw new Error('KOMODO_WEB_URL must use HTTP or HTTPS.');
}
const komodoUpdateUrl = id => id && komodoWebOrigin
  ? new URL('/updates/' + encodeURIComponent(id), komodoWebOrigin.origin).href
  : null;
const dbPath = env.DB_PATH || 'data/komodoci.sqlite';
await mkdir(dirname(dbPath), { recursive: true });
const store = openStore(dbPath);
store.recover();

const staticFiles = new Map([
  ['/', ['public/index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['public/app.js', 'text/javascript; charset=utf-8']],
  ['/icons.svg', ['public/icons.svg', 'image/svg+xml']],
  ['/favicon.png', ['public/favicon.png', 'image/png']],
  ['/fonts/geist.woff2', ['public/fonts/geist.woff2', 'font/woff2']],
  ['/fonts/geist-mono.woff2', ['public/fonts/geist-mono.woff2', 'font/woff2']],
  ['/style.css', ['public/style.css', 'text/css; charset=utf-8']],
  ['/assets/icon.svg', ['assets/icon.svg', 'image/svg+xml']],
]);
const digest = value => createHash('sha256').update(value).digest();
const equal = (actual, expected) => typeof actual === 'string' && timingSafeEqual(digest(actual), digest(expected));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readBody(request, limit) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'Expected application/json.');
  }
  if (Number(request.headers['content-length']) > limit) throw new HttpError(413, 'Request body is too large.');
  const chunks = [];
  let size = 0;
  // Keep the socket open long enough to send the HTTP error for oversized data.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request body is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJson(body) {
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, 'Invalid JSON.');
  }
}

function ruleFrom(body, create) {
  const field = (key, max, optional = false) => {
    const value = typeof body?.[key] === 'string' ? body[key].trim() : '';
    if ((!optional && !value) || value.length > max) throw new HttpError(400, `Invalid rule field: ${key}.`);
    return value;
  };
  const repo = field('repo', 200);
  const event = field('event', 20);
  const ref = field('ref', 200, true);
  const action = field('action', 30);
  const script = action === 'RunScript';
  const target = field('target', 200, script);
  const targetLabel = field('targetLabel', 200, true);
  if (!validRepo.test(repo)) throw new HttpError(400, 'Enter a repository as owner/repository.');
  const validEnabled = typeof body.enabled === 'boolean' || (!create && body.enabled === undefined);
  if (!events.has(event) || !operations.has(action) || !validEnabled) {
    throw new HttpError(400, 'Invalid event, Komodo action, or enabled setting.');
  }
  const rule = { repo, event, ref, action, target, targetLabel, enabled: body.enabled };
  if (script) {
    if (!scriptAction) throw new HttpError(403, 'Script actions require a Komodo runner and a protected dashboard.');
    const { server, directory, code } = body.scriptConfig ?? {};
    if (typeof server !== 'string' || !server.trim() || server.length > 200 ||
        typeof directory !== 'string' || !directory.startsWith('/') || directory.length > 1000 ||
        typeof code !== 'string' || !code.trim() ||
        [server, directory, code].some(value => value.includes(String.fromCharCode(0)))) {
      throw new HttpError(400, 'Choose a server, enter an absolute directory, and provide a shell script.');
    }
    if (Buffer.byteLength(directory) + Buffer.byteLength(code) > 2400) {
      throw new HttpError(400, 'The directory and inline script must fit in 2,400 bytes. For longer scripts, call a script file.');
    }
    rule.scriptConfig = { server: server.trim(), directory, code };
    rule.target = server.trim();
    rule.targetLabel = directory;
  }
  return { ...rule, name: mappingName(rule) };
}

let processing = false;
async function processQueue() {
  if (processing) return;
  processing = true;
  try {
    for (let run = store.claim(); run; run = store.claim()) {
      try {
        const update = await komodo.execute(run, id => store.recordUpdate(run.id, id));
        const success = update.success === true;
        store.finish(run.id, success ? 'succeeded' : 'failed',
          success ? 'Komodo completed the action.' : 'Komodo reported a failed update. See Komodo for logs.');
      } catch (error) {
        store.finish(run.id, error.uncertain ? 'unknown' : 'failed', error.message);
      }
    }
  } catch {
    console.error('Could not process the KomodoCI queue.');
  } finally {
    processing = false;
  }
}

async function receive(request, response, source) {
  const github = source === 'github';
  const secret = github ? env.GITHUB_WEBHOOK_SECRET : env.ACTIONS_SECRET;
  if (!secret) throw new HttpError(404, 'This event source is disabled.');
  const headers = request.headers;
  const delivery = headers[github ? 'x-github-delivery' : 'x-actions-delivery'];
  const type = headers['x-github-event'];
  if (typeof delivery !== 'string' || !/^[a-z0-9:_-]{1,160}$/i.test(delivery) || typeof type !== 'string') {
    throw new HttpError(400, 'Missing or invalid delivery headers.');
  }
  const body = await readBody(request, 25 * 1024 * 1024);
  if (github) {
    const expected = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
    if (!equal(headers['x-hub-signature-256'], expected)) throw new HttpError(401, 'Invalid webhook signature.');
  }
  const payload = parseJson(body);
  if (!github) {
    const repo = payload?.repository?.full_name;
    if (typeof repo !== 'string' || repo.length > 200 || !validRepo.test(repo) ||
        !equal(headers.authorization, 'Bearer ' + repoToken(secret, repo))) {
      throw new HttpError(401, 'Invalid repository token.');
    }
  }
  const event = githubEvent(type, payload);
  if (!event) return json(response, 200, { ignored: true });
  if (github && trustedInstallations && !trustedInstallations.has(payload?.installation?.id)) {
    return json(response, 200, { ignored: true });
  }
  const repository = payload.repository;
  if (github && Number.isSafeInteger(repository.id) && repository.id > 0) {
    const defaultBranch = typeof repository.default_branch === 'string' && repository.default_branch.length <= 1024
      ? repository.default_branch : null;
    store.observeRepository(repository.full_name, defaultBranch, refKind(event.event), event.ref);
  }
  const result = store.enqueue(`${source}:${event.repo}:${delivery}`, event);
  json(response, 202, result);
  if (result.queued) void processQueue();
}

const server = createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  try {
    const { pathname, searchParams } = new URL(request.url, 'http://localhost');
    const method = request.method;
    if (method === 'GET' && pathname === '/healthz') return json(response, 200, { ok: true });
    if (method === 'POST' && pathname === '/hooks/github') return await receive(request, response, 'github');
    if (method === 'POST' && pathname === '/hooks/actions') return await receive(request, response, 'actions');

    if (basicUser && !equal(request.headers.authorization,
      'Basic ' + Buffer.from(basicUser + ':' + basicPassword).toString('base64'))) {
      response.setHeader('WWW-Authenticate', 'Basic realm="KomodoCI", charset="UTF-8"');
      throw new HttpError(401, 'Dashboard credentials required.');
    }

    const asset = staticFiles.get(pathname);
    if (method === 'GET' && asset) {
      const [file, type] = asset;
      const body = await readFile(new URL(file, import.meta.url));
      response.writeHead(200, { 'Content-Type': type });
      return response.end(body);
    }
    if (method === 'GET' && pathname === '/api/state') {
      return json(response, 200, {
        rules: store.rules().map(({ lastRunUpdateId, scriptConfig, ...rule }) => ({
          ...rule, ...(scriptAction ? { scriptConfig } : {}), lastRunUrl: komodoUpdateUrl(lastRunUpdateId),
        })),
        runs: store.runs().map(({ updateId, ...run }) => ({ ...run, updateUrl: komodoUpdateUrl(updateId) })),
        komodoConfigured: komodo.configured, scriptActionsEnabled: Boolean(scriptAction),
        webhooksEnabled: Boolean(env.GITHUB_WEBHOOK_SECRET), actionsEnabled: Boolean(env.ACTIONS_SECRET),
      });
    }
    if (method === 'GET' && pathname === '/api/targets') {
      const action = searchParams.get('action');
      if (!operations.has(action)) throw new HttpError(400, 'Invalid Komodo action.');
      if (action === 'RunScript' && !scriptAction) throw new HttpError(403, 'Script actions are disabled.');
      try {
        return json(response, 200, { targets: await komodo.targets(action) });
      } catch (error) {
        throw new HttpError(502, error.message);
      }
    }
    if (method === 'GET' && pathname === '/api/repositories') {
      if (catalog) {
        try {
          const repositories = await catalog.repositories();
          return json(response, 200, { repositories, source: 'github' });
        } catch {
          // Previously verified webhooks provide a fallback during API outages.
        }
      }
      return json(response, 200, { repositories: store.repositories(), source: 'observed' });
    }
    if (method === 'GET' && pathname === '/api/refs') {
      const repo = searchParams.get('repo')?.toLowerCase();
      const event = searchParams.get('event');
      if (!repo || repo.length > 200 || !validRepo.test(repo) || !events.has(event)) {
        throw new HttpError(400, 'Select a repository and event.');
      }
      const kind = refKind(event);
      if (catalog) {
        try {
          return json(response, 200, { refs: await catalog.refs(repo, kind), source: 'github' });
        } catch {
          // Previously verified webhooks provide a fallback during API outages.
        }
      }
      return json(response, 200, { refs: store.refs(repo, kind), source: 'observed' });
    }

    const id = Number(/^\/api\/rules\/([1-9]\d*)$/.exec(pathname)?.[1]);
    const create = method === 'POST' && pathname === '/api/rules';
    if (create || (Number.isSafeInteger(id) && ['PUT', 'DELETE'].includes(method))) {
      if (request.headers['x-komodoci'] !== '1') throw new HttpError(403, 'Missing dashboard request header.');
      if (method === 'DELETE') {
        if (!store.deleteRule(id)) throw new HttpError(404, 'Rule not found.');
        response.writeHead(204);
        return response.end();
      }
      const rule = ruleFrom(parseJson(await readBody(request, 96 * 1024)), create);
      const saved = store.saveRule(rule, create ? undefined : id);
      if (saved === null) throw new HttpError(404, 'Rule not found.');
      return json(response, create ? 201 : 200, { ...rule, ...saved });
    }
    throw new HttpError(404, 'Route not found.');
  } catch (error) {
    if (error instanceof HttpError) {
      if (error.status === 413) response.setHeader('Connection', 'close');
      return json(response, error.status, { error: error.message });
    }
    console.error('KomodoCI request failed.');
    return json(response, 500, { error: 'Internal server error.' });
  }
});

server.listen(Number(env.PORT || 8080), env.HOST || '0.0.0.0', () => {
  console.log(`KomodoCI listening on port ${server.address().port}`);
  void processQueue();
});
