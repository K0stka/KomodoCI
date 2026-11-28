import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { test } from 'node:test';
import { githubCatalog } from '../github.js';

test('GitHub discovery uses trusted installations and follows repository pagination', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const calls = [];
  const catalog = githubCatalog({
    appId: '900',
    privateKey: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"),
    installations: new Set([42]),
    fetcher: async (url, options) => {
      const { pathname, searchParams } = new URL(url);
      calls.push(pathname);
      const { Authorization } = options.headers;
      if (pathname === '/app/installations/42/access_tokens') {
        const [header, claims, signature] = Authorization.slice(7).split('.');
        assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).iss, '900');
        assert.equal(verify('RSA-SHA256', Buffer.from(header + '.' + claims), publicKey,
          Buffer.from(signature, 'base64url')), true);
        assert.deepEqual(JSON.parse(options.body).permissions, { contents: 'read', metadata: 'read' });
        return Response.json({ token: 'short-lived', expires_at: new Date(Date.now() + 600_000).toISOString() });
      }
      assert.equal(Authorization, 'Bearer short-lived');
      if (pathname === '/installation/repositories' && searchParams.get('page') === '1') {
        return Response.json({ repositories: [{ full_name: 'Org/One', default_branch: 'main' }] },
          { headers: { Link: '<https://api.github.com/installation/repositories?page=2>; rel="next"' } });
      }
      if (pathname === '/installation/repositories') {
        return Response.json({ repositories: [{ full_name: 'Org/Two', default_branch: 'develop' }] });
      }
      assert.equal(pathname, '/repos/Org/Two/branches');
      return Response.json([{ name: 'develop' }, { name: 'release/next' }]);
    },
  });
  assert.deepEqual(await catalog.repositories(), [
    { name: 'Org/One', defaultBranch: 'main' }, { name: 'Org/Two', defaultBranch: 'develop' },
  ]);
  assert.deepEqual(await catalog.refs('org/two', 'branches'), ['develop', 'release/next']);
  assert.deepEqual(await catalog.refs('other/private', 'branches'), []);
  assert.deepEqual(calls, ['/app/installations/42/access_tokens', '/installation/repositories',
    '/installation/repositories', '/repos/Org/Two/branches']);
});
