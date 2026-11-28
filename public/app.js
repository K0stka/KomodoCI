'use strict';

const byId = (id) => document.getElementById(id);
const editor = byId('editor');
const form = byId('rule-form');
const fields = form.elements;
const deleteDialog = byId('delete-dialog');
const refresh = byId('refresh');
const addRule = byId('add-rule');

const eventLabels = { push: 'Push', tag: 'Tag', release: 'Release', merge: 'Merge' };
const actionLabels = {
  DeployStack: 'Deploy stack',
  RunProcedure: 'Run procedure',
  RunAction: 'Run action',
  RunBuild: 'Run build',
};
const refHints = {
  push: 'Match a branch name, for example main or feature/*.',
  tag: 'Match a tag name, for example v*.',
  release: 'Triggers when a GitHub release is published.',
  merge: 'Match the pull request’s base branch, for example main.',
};
const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

let editingId = null;
let deletingId = null;
let targetRequest;
let stateLoaded = false;
let working = false;

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content != null) node.textContent = content;
  return node;
}

function message(id, content, error = false) {
  const node = byId(id);
  node.textContent = content;
  node.hidden = !content;
  node.classList.toggle('error', error);
}

async function request(path, { method = 'GET', body, signal } = {}) {
  const headers = { Accept: 'application/json' };
  if (method !== 'GET') headers['X-KomodoCI'] = '1';
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
    cache: 'no-store',
  });
  if (response.status === 204) return;
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `Request failed (HTTP ${response.status}).`);
  if (!data && method === 'GET') throw new Error('The server returned an invalid response.');
  return data;
}

function setStatus(id, enabled, yes, no) {
  const node = byId(id);
  node.textContent = enabled ? yes : no;
  node.className = enabled ? 'connected' : 'muted';
}

function ruleBody(rule) {
  const { name, repo, event, ref, action, target, enabled } = rule;
  return { name, repo, event, ref: ref ?? '', action, target, enabled };
}

function rulePath(id) {
  return `/api/rules/${encodeURIComponent(id)}`;
}

function actionButton(label, title, onClick, className = '') {
  const button = element('button', className, label);
  button.type = 'button';
  button.setAttribute('aria-label', title);
  button.addEventListener('click', onClick);
  return button;
}

function badge(label, tone) {
  return element('span', `badge ${tone}`, label);
}

function renderRules(rules) {
  const list = byId('rule-list');
  const enabled = rules.filter((rule) => rule.enabled).length;
  byId('rule-summary').textContent = `${rules.length} total · ${enabled} enabled`;
  list.replaceChildren();

  if (!rules.length) {
    list.append(element('p', 'empty', 'No mappings yet. Create a mapping to connect a GitHub event to a Komodo action.'));
    return;
  }

  for (const rule of rules) {
    const row = element('article', 'rule-row');
    const identity = element('div', 'rule-identity');
    identity.append(element('h3', '', rule.name), element('p', 'mono', rule.repo));

    const trigger = element('div', 'rule-trigger');
    trigger.append(
      element('span', 'cell-label', 'Trigger'),
      element('span', '', eventLabels[rule.event] ?? rule.event),
    );
    if (rule.ref && rule.event !== 'release') trigger.append(element('code', '', rule.ref));

    const destination = element('div', 'rule-destination');
    destination.append(
      element('span', 'cell-label', 'Komodo action'),
      element('span', '', actionLabels[rule.action] ?? rule.action),
      element('code', '', rule.target),
    );

    const controls = element('div', 'rule-controls');
    const toggle = rule.enabled ? 'Disable' : 'Enable';
    controls.append(
      actionButton(toggle, `${toggle} ${rule.name}`, () => {
        void mutate(rulePath(rule.id), {
          method: 'PUT',
          body: { ...ruleBody(rule), enabled: !rule.enabled },
        }, rule.enabled ? 'Mapping disabled.' : 'Mapping enabled.');
      }),
      actionButton('Edit', `Edit ${rule.name}`, () => openEditor(rule)),
      actionButton('Delete', `Delete ${rule.name}`, () => {
        deletingId = rule.id;
        byId('delete-description').textContent = `“${rule.name}” will stop responding to new events.`;
        message('delete-error', '');
        deleteDialog.showModal();
      }, 'text-danger'),
    );

    row.append(identity, trigger, destination, badge(rule.enabled ? 'Enabled' : 'Disabled',
      rule.enabled ? 'positive' : 'neutral'), controls);
    list.append(row);
  }
}

function formatDate(value) {
  if (!value) return 'Unknown time';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Unknown time' : dateFormat.format(date);
}

function runBadge(status) {
  const label = status || 'unknown';
  const normalized = label.toLowerCase();
  let tone = 'neutral';
  if (['ok', 'success', 'succeeded', 'completed'].includes(normalized)) tone = 'positive';
  if (['error', 'failed', 'failure'].includes(normalized)) tone = 'negative';
  return badge(label.replaceAll('_', ' '), tone);
}

function renderRuns(runs) {
  const list = byId('run-list');
  list.replaceChildren();
  if (!runs.length) {
    list.append(element('p', 'empty', 'Activity will appear here after events are processed.'));
    return;
  }

  const recent = [...runs].sort((first, second) =>
    (Date.parse(second.createdAt) || 0) - (Date.parse(first.createdAt) || 0));
  for (const run of recent) {
    const row = element('article', 'run-row');
    const body = element('div', 'run-body');
    const context = [run.repo, eventLabels[run.event] ?? run.event, run.ref].filter(Boolean);
    const destination = [actionLabels[run.action] ?? run.action, run.target].filter(Boolean);
    body.append(
      element('h3', '', run.name || 'GitHub event'),
      element('p', 'mono', context.join(' · ')),
      element('p', '', destination.join(' · ')),
    );
    if (run.detail) body.append(element('p', 'run-detail', run.detail));

    const meta = element('div', 'run-meta');
    meta.append(runBadge(run.status), element('span', 'run-time', formatDate(run.createdAt)));
    row.append(body, meta);
    list.append(row);
  }
}

function setWorking(value) {
  working = value;
  refresh.disabled = value;
  addRule.disabled = value || !stateLoaded;
  for (const button of byId('rule-list').querySelectorAll('button')) button.disabled = value;
  for (const id of ['save-rule', 'confirm-delete', 'close-editor', 'cancel-editor', 'cancel-delete']) {
    byId(id).disabled = value;
  }
}

async function loadState() {
  const state = await request('/api/state');
  renderRules(state.rules);
  renderRuns(state.runs);
  setStatus('komodo-status', state.komodoConfigured, 'Configured', 'Not configured');
  setStatus('webhooks-status', state.webhooksEnabled, 'Enabled', 'Disabled');
  setStatus('actions-status', state.actionsEnabled, 'Enabled', 'Disabled');
  stateLoaded = true;
}

async function refreshState() {
  if (working) return;
  setWorking(true);
  message('notice', '');
  try {
    await loadState();
  } catch (error) {
    if (!stateLoaded) {
      byId('rule-summary').textContent = 'Mappings unavailable';
      byId('run-list').replaceChildren(element('p', 'empty', 'Activity unavailable.'));
      for (const id of ['komodo-status', 'webhooks-status', 'actions-status']) {
        setStatus(id, false, '', 'Unavailable');
      }
    }
    message('notice', error.message, true);
  } finally {
    setWorking(false);
  }
}

async function mutate(path, options, success, dialog, errorId = 'notice') {
  if (working) return;
  setWorking(true);
  message(errorId, '');
  try {
    await request(path, options);
    dialog?.close();
    try {
      await loadState();
      message('notice', success);
    } catch (error) {
      // The write succeeded. Clear stale controls until a refresh can reconcile them.
      stateLoaded = false;
      byId('rule-list').replaceChildren();
      byId('rule-summary').textContent = 'Refresh to reload mappings.';
      message('notice', `${success} Could not refresh the dashboard: ${error.message}`, true);
    }
  } catch (error) {
    message(errorId, error.message, true);
  } finally {
    setWorking(false);
  }
}

function updateRef() {
  byId('ref-field').hidden = fields.event.value === 'release';
  byId('event-hint').textContent = refHints[fields.event.value];
}

async function loadTargets() {
  targetRequest?.abort();
  const controller = new AbortController();
  targetRequest = controller;
  const targetOptions = byId('target-options');
  const optionsField = byId('target-options-field');
  optionsField.hidden = true;
  targetOptions.replaceChildren(new Option('Choose a target…', ''));
  message('target-hint', 'Looking up targets…');

  try {
    const query = new URLSearchParams({ action: fields.action.value });
    const { targets } = await request(`/api/targets?${query}`, { signal: controller.signal });
    if (controller.signal.aborted) return;
    for (const { id, name } of targets) {
      const value = id || name;
      if (value) targetOptions.add(new Option(name || value, value));
    }
    optionsField.hidden = targetOptions.options.length === 1;
    targetOptions.value = fields.target.value;
    if (targetOptions.selectedIndex < 0) targetOptions.selectedIndex = 0;
    message('target-hint', optionsField.hidden
      ? 'No targets found. Enter a target name or ID manually.'
      : 'Select a discovered target or enter a name or ID manually.');
  } catch {
    if (!controller.signal.aborted) {
      message('target-hint', 'Target lookup unavailable. Enter a target name or ID manually.');
    }
  }
}

function openEditor(rule) {
  editingId = rule?.id ?? null;
  form.reset();
  if (rule) {
    const { enabled, ...values } = ruleBody(rule);
    for (const [name, value] of Object.entries(values)) fields[name].value = value;
    fields.enabled.checked = enabled;
  }
  byId('editor-title').textContent = rule ? 'Edit mapping' : 'New mapping';
  message('form-error', '');
  updateRef();
  editor.showModal();
  void loadTargets();
}

refresh.addEventListener('click', refreshState);
addRule.addEventListener('click', () => openEditor());
fields.event.addEventListener('change', updateRef);
fields.action.addEventListener('change', loadTargets);
byId('target-options').addEventListener('change', (event) => {
  if (event.target.value) fields.target.value = event.target.value;
});
fields.target.addEventListener('input', () => {
  const select = byId('target-options');
  select.value = fields.target.value;
  if (select.selectedIndex < 0) select.selectedIndex = 0;
});
byId('close-editor').addEventListener('click', () => editor.close());
byId('cancel-editor').addEventListener('click', () => editor.close());
byId('cancel-delete').addEventListener('click', () => deleteDialog.close());
editor.addEventListener('close', () => {
  if (!editor.open) targetRequest?.abort();
});

for (const dialog of [editor, deleteDialog]) {
  dialog.addEventListener('cancel', (event) => {
    if (working) event.preventDefault();
  });
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const body = Object.fromEntries(new FormData(form));
  for (const key of ['name', 'repo', 'target', 'ref']) body[key] = body[key].trim();
  body.enabled = fields.enabled.checked;
  if (body.event === 'release') body.ref = '';
  if (!body.name || !body.repo || !body.target) {
    message('form-error', 'Enter a mapping name, repository, and target.', true);
    return;
  }

  const isEdit = editingId !== null;
  void mutate(isEdit ? rulePath(editingId) : '/api/rules', {
    method: isEdit ? 'PUT' : 'POST',
    body,
  }, isEdit ? 'Mapping updated.' : 'Mapping created.', editor, 'form-error');
});

byId('delete-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void mutate(rulePath(deletingId), { method: 'DELETE' }, 'Mapping deleted.', deleteDialog, 'delete-error');
});

void refreshState();
