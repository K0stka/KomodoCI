import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { githubEvent, matchesRef, repoToken } from '../events.js';
import { openStore } from '../store.js';

test('only the newest pending push per flow and branch is kept', () => {
  const store = openStore(':memory:');
  const push = { repo: 'Owner/Repo', event: 'push' };
  const rule = { ...push, name: 'Push deploy', ref: '', action: 'DeployStack', target: 'stack-id', targetLabel: '', enabled: true };
  store.saveRule(rule);
  store.enqueue('first', { ...push, ref: 'main' });
  const running = store.claim();
  store.recordUpdate(running.id, 'komodo-update-id');
  store.recover();
  store.enqueue('other-branch', { ...push, ref: 'develop' });
  store.enqueue('second', { ...push, ref: 'main' });
  store.enqueue('third', { ...push, ref: 'main' });
  assert.deepEqual(store.enqueue('second', { ...push, ref: 'main' }), { duplicate: true, queued: 0 });
  assert.deepEqual(store.runs().map(run => [run.ref, run.updateId]), [
    ['main', null], ['develop', null], ['main', 'komodo-update-id'],
  ]);
});

test('GitHub event and filter semantics', () => {
  const repository = { full_name: 'Owner/Repo' };
  const release = { repository, action: 'published', release: { tag_name: 'v1.0' } };
  const pr = { repository, action: 'closed', pull_request: { merged: true, base: { ref: 'main' } } };
  assert.deepEqual(githubEvent('release', release), { repo: 'owner/repo', event: 'release', ref: 'v1.0' });
  assert.deepEqual(githubEvent('pull_request', pr), { repo: 'owner/repo', event: 'merge', ref: 'main' });
  assert.equal(githubEvent('pull_request', { ...pr, pull_request: { merged: false } }), null);
  assert.equal(githubEvent('push', { repository, ref: 'refs/tags/v1', deleted: true }), null);
  assert.equal(githubEvent('push', { repository, ref: 'refs/tags/v1', deleted: false }).event, 'tag');
  assert.equal(matchesRef('feature/*', 'feature/a/b'), true);
  assert.equal(matchesRef('v?.0', 'v10.0'), false);
  assert.equal(matchesRef('v?.0', 'v1.0'), true);
  assert.equal(matchesRef('v1.0', 'v1x0'), false);
});

test('dashboard, Komodo discovery, both delivery paths and persistence', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'komodoci-'));
  const calls = [];
  const komodo = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { type, params } = JSON.parse(body);
    calls.push({ path: req.url, type, params, key: req.headers['x-api-key'] });
    res.setHeader('Content-Type', 'application/json');
    if (type === 'ListStacks') return res.end(JSON.stringify([{ id: 'stack-id', name: 'production' }]));
    if (type === 'GetUpdate') return res.end(JSON.stringify({ status: 'Complete', success: true }));
    res.end(JSON.stringify({ status: 'InProgress', _id: { $oid: 'update-id' } }));
  }).listen(0, '127.0.0.1');
  await once(komodo, 'listening');

  let child;
  let base;
  const auth = { Authorization: 'Basic ' + Buffer.from('admin:password').toString('base64') };
  const headers = { ...auth, 'Content-Type': 'application/json', 'X-KomodoCI': '1' };
  const webhookSecret = 'test-webhook';
  const actionsSecret = 'test-actions';
  async function start() {
    child = spawn(process.execPath, ['server.js'], {
      env: {
        PATH: process.env.PATH, DB_PATH: join(directory, 'test.sqlite'), HOST: '127.0.0.1', PORT: '0',
        DASHBOARD_USERNAME: 'admin', DASHBOARD_PASSWORD: 'password',
        KOMODO_URL: `http://127.0.0.1:${komodo.address().port}`,
        KOMODO_WEB_URL: 'https://komodo.example.com',
        KOMODO_API_KEY: 'mock-key', KOMODO_API_SECRET: 'mock-secret',
        GITHUB_WEBHOOK_SECRET: webhookSecret, GITHUB_APP_INSTALLATION_IDS: '42', ACTIONS_SECRET: actionsSecret,
      },
    });
    const reader = createInterface({ input: child.stdout });
    const [line] = await once(reader, 'line');
    base = 'http://127.0.0.1:' + line.match(/port (\d+)$/)[1];
    reader.close();
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  t.after(async () => {
    await stop();
    komodo.close();
    await rm(directory, { recursive: true, force: true });
  });

  const request = (path, options) => fetch(base + path, options);
  const state = async () => (await request('/api/state', { headers: auth })).json();
  await start();
  assert.equal((await request('/')).status, 401);
  assert.match(await (await request('/', { headers: auth })).text(), /id="flows-title"/);
  for (const file of ['/app.js', '/style.css']) assert.equal((await request(file, { headers: auth })).status, 200);
  const targets = await request('/api/targets?action=DeployStack', { headers: auth });
  assert.deepEqual(await targets.json(), { targets: [{ id: 'stack-id', name: 'production' }] });
  const rule = {
    repo: 'Owner/Repo', event: 'push', ref: 'main',
    action: 'DeployStack', target: 'stack-id', enabled: true,
  };
  assert.equal((await request('/api/rules', { method: 'POST', headers: auth })).status, 403);
  const created = await request('/api/rules', { method: 'POST', body: JSON.stringify(rule), headers });
  assert.equal(created.status, 201);
  const { id, name } = await created.json();
  assert.equal(name, 'Owner/Repo · Push · main');

  const event = {
    repository: { id: 1234, full_name: rule.repo, default_branch: 'default' },
    ref: 'refs/heads/main', deleted: false,
  };
  const body = JSON.stringify({ ...event, installation: { id: 42 } });
  const signed = {
    'Content-Type': 'application/json', 'X-GitHub-Event': 'push', 'X-GitHub-Delivery': 'github-1',
    'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', webhookSecret).update(body).digest('hex'),
  };
  const webhook = (override = {}) => request('/hooks/github', { method: 'POST', body, headers: { ...signed, ...override } });
  assert.equal((await webhook({ 'X-Hub-Signature-256': 'invalid' })).status, 401);
  for (const installation of [undefined, { id: 43 }]) {
    const body = JSON.stringify({ ...event, installation });
    const response = await request('/hooks/github', {
      method: 'POST', body, headers: {
        ...signed, 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', webhookSecret).update(body).digest('hex'),
      },
    });
    assert.deepEqual(await response.json(), { ignored: true });
  }
  assert.deepEqual(await (await webhook()).json(), { duplicate: false, queued: 1 });
  assert.deepEqual(await (await webhook()).json(), { duplicate: true, queued: 0 });
  assert.deepEqual(await (await request('/api/repositories', { headers: auth })).json(), {
    repositories: [{ name: 'Owner/Repo', defaultBranch: 'default' }], source: 'observed',
  });
  assert.deepEqual(await (await request('/api/refs?repo=owner%2Frepo&event=merge', { headers: auth })).json(), {
    refs: ['default', 'main'], source: 'observed',
  });

  const workflow = repo => request('/hooks/actions', {
    method: 'POST', body, headers: {
      'Content-Type': 'application/json', 'X-GitHub-Event': 'push', 'X-Actions-Delivery': '1',
      Authorization: 'Bearer ' + repoToken(actionsSecret, repo),
    },
  });
  assert.equal((await workflow('owner/other')).status, 401);
  assert.deepEqual(await (await workflow(rule.repo)).json(), { duplicate: false, queued: 1 });

  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await state()).runs.every(run => run.status === 'succeeded')) break;
    await delay(30);
  }
  assert.deepEqual((await state()).runs.map(run => run.status), ['succeeded', 'succeeded']);
  assert.ok((await state()).runs.every(run => Number.isInteger(run.durationMs) && run.durationMs >= 0));
  assert.ok((await state()).runs.every(run => run.updateUrl === 'https://komodo.example.com/updates/update-id'));
  assert.deepEqual((await state()).runs.map(run => run.name), [name, name]);
  assert.deepEqual((await state()).runs.map(run => run.repo), [rule.repo, rule.repo]);
  assert.deepEqual(calls.filter(call => call.path === '/execute'), Array.from({ length: 2 }, () => ({
    path: '/execute', type: 'DeployStack', params: { stack: 'stack-id' }, key: 'mock-key',
  })));
  assert.equal(calls.filter(call => call.type === 'GetUpdate').length, 2);

  await stop();
  await start();
  assert.equal((await state()).rules[0].repo, 'Owner/Repo');
  assert.deepEqual(await (await webhook()).json(), { duplicate: true, queued: 0 });
  const rulePath = '/api/rules/' + id;
  const disabled = await request(rulePath, { method: 'PUT', headers, body: JSON.stringify({ ...rule, enabled: false }) });
  assert.equal((await disabled.json()).enabled, false);
  const edited = await request(rulePath, { method: 'PUT', headers, body: JSON.stringify({ ...rule, ref: 'develop', enabled: undefined }) });
  const updated = await edited.json();
  assert.equal(updated.ref, 'develop');
  assert.equal(updated.enabled, false);
  assert.deepEqual(await (await webhook({ 'X-GitHub-Delivery': 'github-2' })).json(), { duplicate: false, queued: 0 });
  assert.equal((await request(rulePath, { method: 'DELETE', headers })).status, 204);
  assert.deepEqual((await state()).rules, []);
});
