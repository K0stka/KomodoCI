import { setTimeout as delay } from 'node:timers/promises';

export const operations = new Map([
  ['DeployStack', { field: 'stack', list: 'ListStacks' }],
  ['RunProcedure', { field: 'procedure', list: 'ListProcedures' }],
  ['RunScript', { field: 'server', list: 'ListServers' }],
  ['RunAction', { field: 'action', list: 'ListActions' }],
  ['RunBuild', { field: 'build', list: 'ListBuilds' }],
]);

function uncertain(message) {
  return Object.assign(new Error(message), { uncertain: true });
}

export function komodoClient({ url, key, secret, scriptAction }) {
  const configured = Boolean(url && key && secret);
  if (url && !['http:', 'https:'].includes(new URL(url).protocol)) {
    throw new Error('KOMODO_URL must use HTTP or HTTPS.');
  }

  async function request(section, type, params) {
    if (!configured) throw new Error('Komodo credentials are missing.');
    let response;
    try {
      response = await fetch(url.replace(/\/+$/, '') + '/' + section, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': key,
          'X-Api-Secret': secret,
        },
        body: JSON.stringify({ type, params }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      const message = 'Could not reach Komodo or its response timed out. Check Komodo for the result.';
      throw section === 'execute' ? uncertain(message) : new Error(message);
    }
    if (!response.ok) throw new Error(`Komodo returned HTTP ${response.status}.`);
    try {
      return await response.json();
    } catch {
      const message = 'Komodo returned an invalid response.';
      throw section === 'execute' ? uncertain(message) : new Error(message);
    }
  }

  return {
    configured,
    async targets(action) {
      const resources = await request('read', operations.get(action).list, {});
      if (!Array.isArray(resources)) throw new Error('Komodo returned an invalid resource list.');
      return resources
        .filter(resource => typeof resource?.name === 'string')
        .map(resource => ({
          id: resource.id?.$oid ?? resource.id ?? resource.name,
          name: resource.name,
          server: resource.info?.server_name || undefined,
        }));
    },
    async execute(run, saveUpdateId) {
      let updateId = run.updateId;
      let update;
      if (!updateId) {
        if (run.action === 'RunScript') {
          if (!scriptAction) throw new Error('The Komodo script runner is disabled.');
          update = await request('execute', 'RunAction', { action: scriptAction, args: JSON.parse(run.scriptConfig) });
        } else {
          update = await request('execute', run.action, { [operations.get(run.action).field]: run.target });
        }
        updateId = update?._id?.$oid ?? update?._id;
        if (typeof updateId === 'string' && updateId) saveUpdateId(updateId);
        else if (update?.status !== 'Complete') throw uncertain('Komodo did not return an update ID.');
        if (update?.status === 'Complete') return update;
      }

      const deadline = Date.now() + 60 * 60_000;
      while (Date.now() < deadline) {
        try {
          update = await request('read', 'GetUpdate', { id: updateId });
          if (update?.status === 'Complete') return update;
        } catch {
          // Reading is safe to retry. The execution request is sent only once.
        }
        await delay(5000);
      }
      throw uncertain('Timed out waiting for the Komodo update. Check Komodo for the result.');
    },
  };
}
