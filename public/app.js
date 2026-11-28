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
  release: 'Match the published release’s tag, for example v*.',
  merge: 'Match the pull request’s base branch, for example main.',
};
const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

let editingId = null;
let deletingId = null;
const pickers = Object.fromEntries(['repo', 'ref', 'target'].map((key) => [key, byId(key + '-options')]));
const steps = [...form.querySelectorAll('.wizard-step')];
const progress = [...editor.querySelectorAll('.steps li')];
const lookups = {};
const manual = 'manual';
const validRepo = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i;
let step = 0;
let editorOpener;
let existingRule;
let reviewedRule;
const manuallyChosen = new Set();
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

function ruleBody(rule) {
  const { repo, event, ref, action, target, targetLabel, enabled } = rule;
  return { repo, event, ref: ref ?? '', action, target, targetLabel, enabled };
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

function renderRules(rules, runs) {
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
    const identity = element('header', 'rule-identity');
    identity.append(element('h2', '', rule.repo), badge(rule.enabled ? 'Enabled' : 'Disabled',
      rule.enabled ? 'positive' : 'neutral'));
    const flow = element('div', 'rule-flow');
    const trigger = element('div', 'flow-node trigger');
    trigger.append(element('span', 'cell-label', 'GitHub trigger'),
      element('strong', '', eventLabels[rule.event] ?? rule.event));
    if (rule.ref) trigger.append(element('code', '', rule.ref));
    const destination = element('div', 'flow-node destination');
    destination.append(element('span', 'cell-label', 'Komodo action'),
      element('strong', '', actionLabels[rule.action] ?? rule.action),
      element('span', 'target-name', rule.targetLabel || rule.target));
    flow.append(trigger, destination);

    const footer = element('footer', 'rule-footer');
    const latest = runs.find(run => run.ruleId === rule.id);
    if (latest) {
      const result = element('div', 'last-run');
      result.append(element('span', '', 'Last run'), runBadge(latest.status));
      footer.append(result);
    }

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

    footer.append(controls);
    row.append(identity, flow, footer);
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
    const destination = [actionLabels[run.action] ?? run.action, run.targetLabel || run.target].filter(Boolean);
    body.append(
      element('h2', '', destination.join(' · ') || 'GitHub event'),
      element('p', 'mono', context.join(' · ')),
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
  for (const id of ['save-rule', 'confirm-delete', 'back-editor', 'cancel-editor', 'cancel-delete']) {
    byId(id).disabled = value;
  }
}

async function loadState() {
  const state = await request('/api/state');
  renderRules(state.rules, state.runs);
  renderRuns(state.runs);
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
    }
    message('notice', error.message, true);
  } finally {
    setWorking(false);
  }
}

async function mutate(path, options, success, close, errorId = 'notice') {
  if (working) return;
  setWorking(true);
  message(errorId, '');
  try {
    await request(path, options);
    close?.();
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

function selection(key) {
  const value = pickers[key].value;
  return value === manual ? fields[key].value.trim() : value.slice(1);
}

function syncManual(key, focus = false) {
  const show = pickers[key].value === manual;
  byId(key + '-manual').hidden = !show;
  if (show && focus) fields[key].focus();
}

function fillPicker(key, placeholder, manualLabel, options, preferred, fallback = '') {
  const picker = pickers[key];
  picker.replaceChildren(new Option(placeholder, ''),
    ...options.map(({ value, label }) => new Option(label, ':' + value)),
    new Option(manualLabel, manual));
  picker.value = preferred;
  if (picker.selectedIndex < 0) picker.value = fallback;
  syncManual(key);
}

async function lookup(key, path, apply, failed) {
  lookups[key]?.abort();
  const controller = new AbortController();
  lookups[key] = controller;
  try {
    const data = await request(path, { signal: controller.signal });
    if (!controller.signal.aborted) apply(data);
  } catch {
    if (!controller.signal.aborted) failed();
  }
}

function loadRepositories() {
  const manualLabel = 'Enter repository manually';
  const update = (items, hint, initial = false) => {
    const picker = pickers.repo;
    const preferred = picker.value;
    const options = items.map(({ name, defaultBranch }) => ({
      value: name,
      label: name,
      defaultBranch,
    })).sort((a, b) => a.label.localeCompare(b.label));
    const selected = options.find(({ value }) => value.toLowerCase() === selection('repo').toLowerCase());
    fillPicker('repo', 'Choose a repository…', manualLabel, options,
      selected && !manuallyChosen.has('repo') ? ':' + selected.value : preferred,
      items.length || initial ? '' : manual);
    const defaultBranches = new Map(options.map(({ value, defaultBranch }) => [':' + value, defaultBranch]));
    for (const option of picker.options) {
      const branch = defaultBranches.get(option.value);
      if (branch) option.dataset.defaultBranch = branch;
    }
    message('repo-hint', hint);
    void loadRefs();
  };
  update([], 'Looking up repositories…', true);
  return lookup('repo', '/api/repositories', ({ repositories, source }) => {
    update(repositories, repositories.length
      ? (source === 'observed' ? 'Showing repositories seen in GitHub events.' : '')
      : 'No repositories found. Enter a repository manually.');
  }, () => update([], 'Repository lookup unavailable. Enter a repository manually.'));
}

function refKind() {
  return { push: 'Branch', merge: 'Base branch', tag: 'Tag', release: 'Release tag' }[fields.event.value];
}

function loadRefs() {
  lookups.ref?.abort();
  const kind = refKind();
  byId('ref-label').textContent = kind;
  byId('event-hint').textContent = refHints[fields.event.value];
  const repo = selection('repo');
  const defaultBranch = pickers.repo.selectedOptions[0]?.dataset.defaultBranch;
  const update = (refs, hint) => {
    const preferred = pickers.ref.value;
    const options = [...new Set(refs)].map((ref) => ({
      value: ref,
      label: ref === defaultBranch ? ref + ' (default)' : ref,
    }));
    const current = options.find(({ value }) => value === selection('ref'));
    const restore = preferred === manual && !manuallyChosen.has('ref') && current;
    fillPicker('ref', 'Any ' + kind.toLowerCase(), 'Use a custom pattern', options,
      restore ? ':' + current.value : preferred, fields.ref.value ? manual : '');
    message('ref-hint', hint);
  };
  if (!validRepo.test(repo)) {
    update([], '');
    return;
  }

  // Keep a previously selected ref while refreshing the list.
  const current = pickers.ref.value.startsWith(':') ? [selection('ref')] : [];
  update(current, 'Looking up refs…');
  const query = new URLSearchParams({ repo: repo.toLowerCase(), event: fields.event.value });
  return lookup('ref', '/api/refs?' + query, ({ refs, source }) => {
    update([...refs, ...current], refs.length
      ? (source === 'observed' ? 'Showing refs seen in GitHub events.' : '')
      : 'No refs found. Use any ref or enter a custom pattern.');
  }, () => update(current, 'Ref lookup unavailable. Use any ref or enter a custom pattern.'));
}

function loadTargets() {
  const picker = pickers.target;
  const update = (targets, hint, initial = false) => {
    const value = selection('target');
    const selected = targets.find(({ id }) => id === value);
    const options = targets.map(({ id, name, server }) => ({
      value: id,
      label: server ? name + ' · ' + server : name,
    }));
    fillPicker('target', 'Choose a target…', 'Enter target manually', options,
      selected && !manuallyChosen.has('target') ? ':' + selected.id : picker.value,
      targets.length || initial ? '' : manual);
    message('target-hint', hint);
  };
  update([], 'Looking up targets…', true);
  const query = new URLSearchParams({ action: fields.action.value });
  return lookup('target', '/api/targets?' + query, ({ targets }) => {
    update(targets, targets.length ? '' : 'No targets available. Grant komodoci Execute on the target in Komodo.');
  }, () => update([], 'Target lookup unavailable. Enter a target name or ID manually.'));
}

function targetLabel() {
  if (pickers.target.value !== manual) return pickers.target.selectedOptions[0]?.textContent;
  if (existingRule?.action === fields.action.value && existingRule.target === selection('target')) {
    return existingRule.targetLabel;
  }
}

function showStep(index) {
  step = index;
  steps.forEach((section, position) => { section.hidden = position !== index; });
  progress.forEach((item, position) => {
    item.classList.toggle('complete', position < index);
    if (position === index) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
  });
  byId('back-editor').hidden = index === 0;
  byId('save-rule').textContent = index === 2 ? 'Save mapping' : 'Continue';
  message('form-error', '');
  steps[index].querySelector('h2').focus();
  window.scrollTo(0, 0);
}

function openEditor(rule) {
  editorOpener = document.activeElement;
  editingId = rule?.id ?? null;
  existingRule = rule;
  reviewedRule = null;
  manuallyChosen.clear();
  form.reset();
  fields.repo.value = rule?.repo ?? '';
  fields.ref.value = rule?.ref ?? '';
  fields.target.value = rule?.target ?? '';
  fields.event.value = rule?.event ?? 'push';
  fields.action.value = rule?.action ?? 'DeployStack';
  fields.enabled.checked = rule?.enabled ?? true;
  for (const key of Object.keys(pickers)) {
    fillPicker(key, '', '', [], fields[key].value ? manual : '');
  }
  byId('editor-title').textContent = rule ? 'Edit mapping' : 'New mapping';
  byId('dashboard').hidden = true;
  byId('dashboard-nav').hidden = true;
  refresh.hidden = true;
  editor.hidden = false;
  showStep(0);
  void loadRepositories();
}

function closeEditor() {
  for (const controller of Object.values(lookups)) controller.abort();
  editor.hidden = true;
  byId('dashboard').hidden = false;
  byId('dashboard-nav').hidden = false;
  refresh.hidden = false;
  editorOpener?.focus();
}

function validate(field, content) {
  message('form-error', content, true);
  (pickers[field].value === manual ? fields[field] : pickers[field]).focus();
}

function review(id, entries) {
  byId(id).replaceChildren(...entries.flatMap(([label, value]) => [
    element('dt', '', label),
    element('dd', '', value),
  ]));
}

function showDashboardSection() {
  const active = location.hash === '#activity' ? 'activity' : 'mappings';
  for (const id of ['mappings', 'activity']) byId(id).hidden = id !== active;
  for (const link of byId('dashboard-nav').querySelectorAll('a')) {
    if (link.hash === '#' + active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

window.addEventListener('hashchange', showDashboardSection);
showDashboardSection();
refresh.addEventListener('click', refreshState);
addRule.addEventListener('click', () => openEditor());
byId('cancel-editor').addEventListener('click', closeEditor);
byId('back-editor').addEventListener('click', () => showStep(step - 1));
byId('cancel-delete').addEventListener('click', () => deleteDialog.close());
deleteDialog.addEventListener('cancel', (event) => {
  if (working) event.preventDefault();
});

function resetRef() {
  fields.ref.value = '';
  manuallyChosen.add('ref');
  pickers.ref.value = '';
  void loadRefs();
}

fields.event.addEventListener('change', resetRef);
fields.repo.addEventListener('change', resetRef);
pickers.repo.addEventListener('change', () => {
  manuallyChosen.add('repo');
  syncManual('repo', true);
  resetRef();
});
pickers.ref.addEventListener('change', () => {
  manuallyChosen.add('ref');
  syncManual('ref', true);
});
fields.action.addEventListener('change', () => {
  fields.target.value = '';
  pickers.target.value = '';
  manuallyChosen.delete('target');
  void loadTargets();
});
pickers.target.addEventListener('change', () => {
  manuallyChosen.add('target');
  syncManual('target', true);
});

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (working) return;
  const repo = selection('repo');
  const ref = selection('ref');
  const target = selection('target');
  if (step === 0) {
    if (!validRepo.test(repo)) return validate('repo', 'Choose a repository or enter owner/repository.');
    if (pickers.ref.value === manual && !ref) return validate('ref', 'Enter a pattern or choose any ref.');
    showStep(1);
    if (!lookups.target || lookups.target.signal.aborted) void loadTargets();
    return;
  }
  if (step === 1) {
    if (!target) return validate('target', 'Choose a target or enter a name or ID.');
    reviewedRule = {
      repo, event: fields.event.value, ref, action: fields.action.value, target,
      targetLabel: targetLabel() || '',
    };
    review('review-trigger', [
      ['Repository', repo],
      ['Event', eventLabels[fields.event.value]],
      [refKind(), ref || 'Any ' + refKind().toLowerCase()],
    ]);
    review('review-destination', [
      ['Action', actionLabels[fields.action.value]],
      ['Target', reviewedRule.targetLabel || target],
    ]);
    showStep(2);
    return;
  }

  const body = { ...reviewedRule, enabled: fields.enabled.checked };
  const isEdit = editingId !== null;
  void mutate(isEdit ? rulePath(editingId) : '/api/rules', {
    method: isEdit ? 'PUT' : 'POST',
    body,
  }, isEdit ? 'Mapping updated.' : 'Mapping created.', closeEditor, 'form-error');
});

byId('delete-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void mutate(rulePath(deletingId), { method: 'DELETE' }, 'Mapping deleted.', () => deleteDialog.close(), 'delete-error');
});

void refreshState();
